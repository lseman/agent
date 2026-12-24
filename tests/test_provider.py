import asyncio
import json
from types import SimpleNamespace

import httpx2
import pytest

from logician.provider import Provider


class Stream(httpx2.AsyncByteStream):
    def __init__(self, parts):
        self.parts = parts
        self.closed = False

    async def __aiter__(self):
        for part in self.parts:
            if isinstance(part, Exception):
                raise part
            yield part

    async def aclose(self):
        self.closed = True


def event(delta=None, finish=None, **extra):
    chunk = {"choices": [{"index": 0, "delta": delta or {}, "finish_reason": finish}], **extra}
    return f"data: {json.dumps(chunk)}\n\n".encode()


@pytest.fixture
async def adapter():
    providers = []

    async def create(handler, **settings):
        provider = Provider(SimpleNamespace(base_url="http://local/v1/", api_key="secret", model="test", **settings))
        headers = dict(provider.client.headers)
        await provider.client.aclose()
        provider.client = httpx2.AsyncClient(transport=httpx2.MockTransport(handler), headers=headers)
        providers.append(provider)
        return provider

    yield create
    for provider in providers:
        await provider.close()


def response(stream):
    return httpx2.Response(200, headers={"content-type": "text/event-stream"}, stream=stream)


async def test_sse_handles_multiline_events_crlf_unicode_and_usage(adapter):
    text = (
        ': heartbeat\r\nevent: message\r\ndata: {"choices": [\r\n'
        'data: {"delta": {"content": "héllo"}, "finish_reason": "stop"}]}\r\n\r\n'
        'data: {"choices": [], "usage": {"prompt_tokens": 12, "completion_tokens": 3}}\r\n\r\n'
        'data: [DONE]\r\n\r\n'
    ).encode()
    stream = Stream([text[index:index + 1] for index in range(len(text))])
    requests, events = [], []

    def handler(request):
        requests.append(request)
        return response(stream)

    provider = await adapter(handler)
    result = await provider.complete([{"role": "user", "content": "hi"}], [],
                                     lambda kind, **data: events.append((kind, data)))
    assert result["content"] == "héllo"
    assert stream.closed
    assert events[-1] == ("usage", {"prompt_tokens": 12, "completion_tokens": 3})
    assert requests[0].url.path == "/v1/chat/completions"
    assert requests[0].headers["authorization"] == "Bearer secret"
    assert "tools" not in json.loads(requests[0].content)


async def test_interleaved_tool_fragments_are_assembled_by_index(adapter):
    parts = [event({"tool_calls": [{"index": 1, "id": "second", "function": {
        "name": "mcp__math__add", "arguments": '{"a":',
    }}]}), event({"tool_calls": [{"index": 0, "id": "first", "function": {
        "name": "bash", "arguments": '{"command":"true"}',
    }}, {"index": 1, "function": {"arguments": '2,"b":3}'}}]}),
        event(finish="tool_calls"), b"data: [DONE]\n\n"]
    provider = await adapter(lambda request: response(Stream(parts)))
    message = await provider.complete([], [], lambda *args, **kwargs: None)
    assert [call["id"] for call in message["tool_calls"]] == ["first", "second"]
    assert json.loads(message["tool_calls"][1]["function"]["arguments"]) == {"a": 2, "b": 3}


@pytest.mark.parametrize("field", ["reasoning_content", "reasoning"])
async def test_reasoning_and_answer_are_separate_streams_and_message_fields(adapter, field):
    parts = [event({field: "First "}), event({field: "check."}),
             event({"content": "The answer."}, "stop"), b"data: [DONE]\n\n"]
    provider = await adapter(lambda request: response(Stream(parts)))
    events = []
    message = await provider.complete([], [], lambda kind, **data: events.append((kind, data)))
    assert message["content"] == "The answer."
    assert message["reasoning_content"] == "First check."
    assert [data["text"] for kind, data in events if kind == "reasoning"] == ["First ", "check."]
    assert [data["text"] for kind, data in events if kind == "text"] == ["The answer."]


@pytest.mark.parametrize("parts,match", [
    ([event({"content": "partial"}, "stop")], "before.*DONE"),
    ([b"data: not-json\n\n"], "Malformed"),
    ([b'data: {"error": {"message": "model unavailable"}}\n\n'], "model unavailable"),
    ([event(finish="tool_calls"), b"data: [DONE]\n\n"], "returned no tools"),
    ([event({"tool_calls": [{"index": -1}]}), b"data: [DONE]\n\n"], "nonnegative"),
])
async def test_invalid_streams_are_rejected_and_closed(adapter, parts, match):
    stream = Stream(parts)
    provider = await adapter(lambda request: response(stream))
    with pytest.raises(RuntimeError, match=match):
        await provider.complete([], [], lambda *args, **kwargs: None)
    assert stream.closed


async def test_http_errors_report_response_body(adapter):
    provider = await adapter(lambda request: httpx2.Response(401, content=b'{"error":"invalid key"}'))
    with pytest.raises(RuntimeError, match="HTTP 401.*invalid key"):
        await provider.complete([], [], lambda *args, **kwargs: None)


async def test_transient_http_failure_retries_before_output(adapter):
    attempts = []

    def handler(request):
        attempts.append(request)
        if len(attempts) == 1:
            return httpx2.Response(503, content=b"busy")
        return response(Stream([event({"content": "ready"}, "stop"), b"data: [DONE]\n\n"]))

    provider = await adapter(handler)
    message = await provider.complete([], [], lambda *args, **kwargs: None)
    assert message["content"] == "ready"
    assert len(attempts) == 2


async def test_broken_stream_is_not_retried(adapter):
    attempts = []
    stream = Stream([event({"content": "partial"}), httpx2.ReadError("connection lost")])

    def handler(request):
        attempts.append(request)
        return response(stream)

    provider = await adapter(handler)
    with pytest.raises(httpx2.ReadError):
        await provider.complete([], [], lambda *args, **kwargs: None)
    assert len(attempts) == 1
    assert stream.closed


async def test_interrupt_closes_stream(adapter):
    entered = asyncio.Event()

    class WaitingStream(Stream):
        async def __aiter__(self):
            entered.set()
            await asyncio.Event().wait()
            yield b""

    stream = WaitingStream([])
    provider = await adapter(lambda request: response(stream))
    task = asyncio.create_task(provider.complete([], [], lambda *args, **kwargs: None))
    await asyncio.wait_for(entered.wait(), 2)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert stream.closed


async def test_context_limit_cache_and_generation_speed_use_server_measurements(adapter):
    def handler(request):
        if request.url.path == "/props":
            return httpx2.Response(200, json={"default_generation_settings": {"n_ctx": 4096}})
        return response(Stream([
            event({"content": "ok"}, "stop", usage={
                "prompt_tokens": 100, "completion_tokens": 20,
                "prompt_tokens_details": {"cached_tokens": 70},
            }, timings={"predicted_per_second": 42.5}), b"data: [DONE]\n\n",
        ]))
    provider = await adapter(handler)
    await provider.initialize()
    await provider.complete([], [], lambda *args, **kwargs: None)
    assert provider.metrics == {"context_limit": 4096, "context_tokens": 120,
                                "cached_tokens": 70, "tokens_per_second": 42.5}


async def test_model_metadata_fallback_uses_served_context_not_training_limit(adapter):
    def handler(request):
        if request.url.path == "/props":
            return httpx2.Response(404)
        return httpx2.Response(200, json={"data": [{
            "id": "test", "meta": {"n_ctx": 2048, "n_ctx_train": 999999},
        }]})
    provider = await adapter(handler)
    await provider.initialize()
    assert provider.context_limit == 2048


async def test_missing_cache_counters_remain_unknown_and_do_not_reuse_old_measurements(adapter):
    reports = [{"prompt_tokens_details": {"cached_tokens": 70}},
               {"prompt_tokens_details": {"cached_tokens": 0}}, {}, None]

    def handler(request):
        details = reports.pop(0)
        usage = {"prompt_tokens": 100, "completion_tokens": 20, **details} if details is not None else None
        return response(Stream([event({"content": "ok"}, "stop", usage=usage),
                                b"data: [DONE]\n\n"]))

    provider = await adapter(handler)
    for expected in (70, 0, None, None):
        await provider.complete([], [], lambda *args, **kwargs: None)
        assert provider.metrics["cached_tokens"] == expected


async def test_request_reserves_generation_tokens(adapter):
    requests = []

    def handler(request):
        requests.append(json.loads(request.content))
        return response(Stream([event({"content": "ok"}, "stop"), b"data: [DONE]\n\n"]))

    provider = await adapter(handler)
    provider.context_limit = 4096
    await provider.complete([{"role": "user", "content": "hi"}], [], lambda *args, **kwargs: None)
    assert requests[0]["max_tokens"] == 820


async def test_tool_schemas_are_budgeted_before_any_http_request(adapter):
    requests = []

    def handler(request):
        requests.append(request)
        return httpx2.Response(500)

    provider = await adapter(handler)
    provider.context_limit = 4096
    tools = [{"type": "function", "function": {"name": "large", "description": "x" * 14000}}]
    with pytest.raises(ValueError, match="prompt budget"):
        await provider.complete([{"role": "user", "content": "hi"}], tools,
                                lambda *args, **kwargs: None)
    assert not requests


async def test_legroom_compresses_direct_request_without_mutating_history_or_tools(adapter):
    from copy import deepcopy

    legroom = pytest.importorskip("legroom")
    rows = [{"id": index, "policy": "Never deploy without approval. " * 20} for index in range(40)]
    messages = [
        {"role": "system", "content": "Preserve the deployment policy."},
        {"role": "assistant", "content": None, "tool_calls": [
            {"id": "read_1", "type": "function", "function": {"name": "bash", "arguments": '{}'}}]},
        {"role": "tool", "tool_call_id": "read_1", "content": json.dumps(rows)},
        {"role": "assistant", "content": "I have the records."},
        {"role": "user", "content": "Continue reviewing."},
        {"role": "assistant", "content": "Review complete."},
        {"role": "user", "content": "What policy applies to the records?"},
    ]
    tools = [{"type": "function", "function": {"name": "bash", "parameters": {"type": "object"}}}]
    original, original_tools = deepcopy(messages), deepcopy(tools)
    requests = []

    def handler(request):
        assert request.url == "http://local/v1/chat/completions"
        requests.append(json.loads(request.content))
        return response(Stream([event({"content": "Approval is required."}, "stop"), b"data: [DONE]\n\n"]))

    provider = await adapter(handler, legroom=True)
    reply = await provider.complete(messages, tools, lambda *args, **kwargs: None)
    assert reply["content"] == "Approval is required."
    outgoing = requests[0]["messages"]
    assert provider.metrics["legroom"]["tokens_saved"] > 0
    expected = legroom.compress(deepcopy(original), model=provider.model, config=provider._legroom[1])
    assert outgoing == expected.messages
    if hasattr(legroom, "expand_records"):
        assert json.loads(legroom.expand_records(outgoing[2]["content"])) == rows
    assert outgoing[0] == messages[0] and outgoing[-1] == messages[-1]
    assert outgoing[1] == messages[1]
    assert requests[0]["tools"] == tools == original_tools
    assert messages == original
    assert not provider._legroom[1].ccr_enabled
    assert not provider._legroom[1].read_lifecycle_enabled


async def test_legroom_runs_once_before_http_retries_and_does_not_block_event_loop(adapter):
    import threading

    attempts, compressions = [], []
    loop_thread = threading.get_ident()

    def handler(request):
        attempts.append(request)
        if len(attempts) == 1:
            return httpx2.Response(503, content=b"busy")
        return response(Stream([event({"content": "ok"}, "stop"), b"data: [DONE]\n\n"]))

    def compress(messages, *, model, config):
        compressions.append(threading.get_ident())
        assert model == "test"
        return SimpleNamespace(messages=messages, tokens_before=10, tokens_after=10,
                               tokens_saved=0, warnings=[])

    provider = await adapter(handler)
    provider._legroom = compress, None
    await provider.complete([{"role": "user", "content": "hello"}], [], lambda *args, **kwargs: None)
    assert len(attempts) == 2
    assert len(compressions) == 1 and compressions[0] != loop_thread


async def test_legroom_failure_preserves_history_and_sends_no_request(adapter):
    attempts = []
    provider = await adapter(lambda request: attempts.append(request))

    def fail(messages, **kwargs):
        messages[0]["content"] = "corrupted"
        raise RuntimeError("compression failed")

    provider._legroom = fail, None
    messages = [{"role": "user", "content": "original"}]
    with pytest.raises(RuntimeError, match="compression failed"):
        await provider.complete(messages, [], lambda *args, **kwargs: None)
    assert not attempts
    assert messages == [{"role": "user", "content": "original"}]


def test_legroom_is_optional_and_missing_dependency_has_actionable_error(monkeypatch):
    import builtins

    original_import = builtins.__import__

    def without_legroom(name, *args, **kwargs):
        if name == "legroom":
            raise ImportError("not installed")
        return original_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", without_legroom)
    with pytest.raises(ValueError, match=r"logician\[legroom\].*--no-legroom"):
        Provider(SimpleNamespace(base_url="http://local/v1", api_key="", model="test", legroom=True))


async def test_disabled_legroom_does_not_import_optional_dependency(adapter, monkeypatch):
    import builtins

    original_import = builtins.__import__

    def without_legroom(name, *args, **kwargs):
        if name == "legroom":
            pytest.fail("disabled integration must not import Legroom")
        return original_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", without_legroom)
    provider = await adapter(lambda request: response(Stream([
        event({"content": "ok"}, "stop"), b"data: [DONE]\n\n",
    ])), legroom=False)
    reply = await provider.complete([{"role": "user", "content": "hello"}], [], lambda *args, **kwargs: None)
    assert reply["content"] == "ok"
    assert "legroom" not in provider.metrics


@pytest.mark.parametrize("interactive", [True, False])
async def test_partial_usage_does_not_discard_reply(adapter, interactive):
    from logician.ui import Display

    def handler(request):
        return response(Stream([event({"content": "ok"}, "stop", usage={"prompt_tokens": 18}),
                                b"data: [DONE]\n\n"]))

    provider = await adapter(handler)
    display = Display(interactive=interactive)
    try:
        message = await provider.complete([], [], display.emit)
        assert message["content"] == "ok"
        assert provider.metrics.get("context_tokens") is None
        if interactive:
            assert display.token_counts() == ("18", "?")
    finally:
        display.close()


@pytest.mark.parametrize("slots", [1, 2, 4, None, 0, -1, True, "2"])
async def test_adaptive_capacity_preserves_explicit_context(adapter, slots):
    def handler(request):
        assert request.url.path == "/props"
        return httpx2.Response(200, json={"total_slots": slots, "default_generation_settings": {"n_ctx": 8192}})

    provider = await adapter(handler, subagents=True, context_window=4096)
    await provider.initialize()
    assert provider.context_limit == 4096
    assert provider.total_slots == (slots if type(slots) is int and slots > 0 else None)


@pytest.mark.parametrize("enabled,mode", [(False, "auto"), (True, "fixed")])
async def test_disabled_scheduling_skips_capacity_probe(adapter, enabled, mode):
    def unexpected(request):
        pytest.fail(f"Unexpected discovery request: {request.url}")

    provider = await adapter(unexpected, context_window=4096, subagents=enabled, subagent_scheduling=mode)
    await provider.initialize()
    assert provider.total_slots is None


@pytest.mark.parametrize("slots,expected", [(1, 1), (2, 2), (None, 3)])
async def test_parent_and_children_share_stream_capacity(adapter, slots, expected):
    entered = asyncio.Event()
    release = asyncio.Event()
    active = peak = probes = 0

    class BlockingStream(httpx2.AsyncByteStream):
        async def __aiter__(self):
            nonlocal active, peak
            active += 1
            peak = max(peak, active)
            if active == expected:
                entered.set()
            try:
                await release.wait()
                yield event({"content": "ok"}, "stop")
                yield b"data: [DONE]\n\n"
            finally:
                active -= 1

    def handler(request):
        nonlocal probes
        if request.url.path == "/props":
            probes += 1
            return httpx2.Response(200, json={"total_slots": slots})
        return response(BlockingStream())

    parent = await adapter(handler, subagents=True, context_window=4096)
    await parent.initialize()
    children = [await adapter(handler) for _ in range(2)]
    for child in children:
        child.inherit_capacity(parent)
        assert child.context_limit == 4096
    tasks = [asyncio.create_task(p.complete([], [], lambda *a, **kw: None)) for p in [parent, *children]]
    try:
        await asyncio.wait_for(entered.wait(), 2)
        assert peak == expected
        if slots == 1:
            tasks[1].cancel()  # queued
            tasks[0].cancel()  # streaming
    finally:
        release.set()
        results = await asyncio.wait_for(asyncio.gather(*tasks, return_exceptions=True), 2)
    assert results[-1]["content"] == "ok"
    assert probes == 1
    if slots == 1:
        assert all(isinstance(result, asyncio.CancelledError) for result in results[:2])
    else:
        assert all(result["content"] == "ok" for result in results)


async def test_child_can_use_only_slot_during_parent_retry_backoff(adapter, monkeypatch):
    attempts = 0

    def handler(request):
        nonlocal attempts
        if request.url.path == "/props":
            return httpx2.Response(200, json={"total_slots": 1})
        attempts += 1
        if attempts == 1:
            return httpx2.Response(503)
        return response(Stream([event({"content": "ok"}, "stop"), b"data: [DONE]\n\n"]))

    parent = await adapter(handler, subagents=True, context_window=4096)
    await parent.initialize()
    child = await adapter(handler)
    child.inherit_capacity(parent)

    async def backoff(emit, attempt, waited, delay, reason):
        result = await asyncio.wait_for(child.complete([], [], emit), 2)
        assert result["content"] == "ok"
        return waited + delay

    monkeypatch.setattr(parent, "_retry", backoff)
    await parent.complete([], [], lambda *a, **kw: None)
    assert attempts == 3
