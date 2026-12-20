"""Recovery stays observable, bounded, cancellable, and outside the tool loop."""

import asyncio
from datetime import UTC, datetime, timedelta
from email.utils import format_datetime

import httpx2
import pytest
from test_provider import Stream, event, response
from test_provider import adapter as transport_fixture

from logician.provider import retry_delay

adapter = transport_fixture


async def test_failed_connection_reports_retry_then_recovers(adapter):
    requests, observed = [], []

    def handler(request):
        requests.append(request)
        if len(requests) == 1:
            raise httpx2.ConnectError("offline", request=request)
        return response(Stream([event({"content": "recovered"}, "stop"), b"data: [DONE]\n\n"]))

    provider = await adapter(handler)
    result = await provider.complete([], [], lambda kind, **data: observed.append((kind, data)))
    assert result["content"] == "recovered"
    states = [data for kind, data in observed if kind == "connection"]
    assert [item["state"] for item in states] == ["connecting", "retrying", "connecting", "waiting"]
    assert states[1]["attempt"] == 2 and states[1]["delay_seconds"] == 0.5
    assert len(requests) == 2


async def test_retry_after_is_honored_and_rejected_response_closed(adapter):
    rejected = Stream([b"busy"])
    requests, observed = [], []

    def handler(request):
        requests.append(request)
        if len(requests) == 1:
            return httpx2.Response(429, headers={"retry-after": "0"}, stream=rejected)
        assert rejected.closed
        return response(Stream([event({"content": "ready"}, "stop"), b"data: [DONE]\n\n"]))

    provider = await adapter(handler)
    await provider.complete([], [], lambda kind, **data: observed.append((kind, data)))
    retry = next(data for kind, data in observed if data.get("state") == "retrying")
    assert retry["delay_seconds"] == 0
    assert retry["reason"] == "Model HTTP 429"
    assert len(requests) == 2


async def test_retry_budget_stops_without_shortening_server_requested_wait(adapter):
    rejected, requests = Stream([b"busy"]), []

    def handler(request):
        requests.append(request)
        return httpx2.Response(503, headers={"retry-after": "60"}, stream=rejected)

    provider = await adapter(handler)
    provider.retry_budget_s = 1
    with pytest.raises(RuntimeError, match="Retry wait budget.*exhausted"):
        await provider.complete([], [], lambda *args, **kwargs: None)
    assert len(requests) == 1 and rejected.closed


async def test_zero_retries_and_auth_errors_stop_immediately(adapter):
    requests = []

    def handler(request):
        requests.append(request)
        raise httpx2.ConnectError("offline")

    provider = await adapter(handler)
    provider.request_max_retries = 0
    with pytest.raises(httpx2.ConnectError, match="Check base_url"):
        await provider.complete([], [], lambda *args, **kwargs: None)
    assert len(requests) == 1
    requests.clear()

    def unauthorized(request):
        requests.append(request)
        return httpx2.Response(401, json={"error": "invalid key"})

    other = await adapter(unauthorized)
    with pytest.raises(RuntimeError, match="Check your API key"):
        await other.complete([], [], lambda *args, **kwargs: None)
    assert len(requests) == 1


async def test_transient_http_exhausts_attempt_limit_and_closes_every_response(adapter):
    streams = []

    def handler(request):
        stream = Stream([b"busy"])
        streams.append(stream)
        return httpx2.Response(503, headers={"retry-after": "0"}, stream=stream)

    provider = await adapter(handler)
    with pytest.raises(RuntimeError, match="HTTP 503.*Check the model server"):
        await provider.complete([], [], lambda *args, **kwargs: None)
    assert len(streams) == 3 and all(stream.closed for stream in streams)


async def test_header_read_timeout_is_actionable_and_not_retried(adapter):
    requests = []

    def handler(request):
        requests.append(request)
        raise httpx2.ReadTimeout("headers stalled")

    provider = await adapter(handler)
    with pytest.raises(httpx2.TimeoutException, match="response headers.*not retried"):
        await provider.complete([], [], lambda *args, **kwargs: None)
    assert len(requests) == 1


async def test_cancel_during_retry_wait_is_immediate_and_closes_response(adapter):
    waiting, requests, rejected = asyncio.Event(), [], Stream([b"busy"])

    def handler(request):
        requests.append(request)
        return httpx2.Response(503, headers={"retry-after": "30"}, stream=rejected)

    def emit(kind, **data):
        if data.get("state") == "retrying":
            waiting.set()

    provider = await adapter(handler)
    task = asyncio.create_task(provider.complete([], [], emit))
    await asyncio.wait_for(waiting.wait(), 1)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(task, 0.5)
    assert rejected.closed and len(requests) == 1


@pytest.mark.parametrize("heartbeat", [False, True])
async def test_stalled_stream_times_out_even_with_heartbeats_without_replay(adapter, heartbeat):
    class Stalled(Stream):
        async def __aiter__(self):
            # Even a complete-looking tool call must never execute without a finished response.
            yield event({"tool_calls": [{"index": 0, "id": "one", "function": {
                "name": "bash", "arguments": '{"command":"dangerous-to-repeat"}',
            }}]})
            while True:
                await asyncio.sleep(0.005)
                if heartbeat:
                    yield b": keepalive\n\n"

    stream, requests = Stalled([]), []

    def handler(request):
        requests.append(request)
        return response(stream)

    provider = await adapter(handler)
    provider.stream_idle_timeout_s = 0.04
    with pytest.raises(httpx2.ReadTimeout, match="not retried"):
        await asyncio.wait_for(provider.complete([], [], lambda *args, **kwargs: None), 1)
    assert stream.closed and len(requests) == 1


async def test_cancel_while_connecting_does_not_retry(adapter):
    entered, requests = asyncio.Event(), []

    async def handler(request):
        requests.append(request)
        entered.set()
        await asyncio.Event().wait()

    provider = await adapter(handler)
    task = asyncio.create_task(provider.complete([], [], lambda *args, **kwargs: None))
    await asyncio.wait_for(entered.wait(), 1)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(task, 0.5)
    assert len(requests) == 1


def test_retry_after_dates_and_invalid_values():
    future = format_datetime(datetime.now(UTC) + timedelta(seconds=30), usegmt=True)
    assert 28 <= retry_delay(future, 0.5) <= 30
    assert retry_delay("Thu, 01 Jan 1970 00:00:00 GMT", 0.5) == 0
    for value in (None, "broken", "NaN", "inf"):
        assert retry_delay(value, 0.5) == 0.5


@pytest.mark.parametrize("data", [
    {"request_max_retries": True}, {"request_max_retries": -1}, {"request_max_retries": 21},
    {"retry_budget_s": -1}, {"retry_budget_s": float("inf")}, {"retry_budget_s": True},
    {"stream_idle_timeout_s": 0}, {"stream_idle_timeout_s": float("nan")},
])
def test_invalid_recovery_settings_are_rejected(data):
    from logician.config import validate

    with pytest.raises(ValueError):
        validate(data)


def test_recovery_settings_load_from_config(tmp_path):
    from logician.cli import parser
    from logician.config import Config, Settings

    path = tmp_path / "settings.json"
    Settings(path).update({"request_max_retries": 4, "retry_budget_s": 10.5, "stream_idle_timeout_s": 45})
    config = Config.load(parser().parse_args(["--workspace", str(tmp_path), "--config", str(path)]))
    assert (config.request_max_retries, config.retry_budget_s, config.stream_idle_timeout_s) == (4, 10.5, 45)


async def test_disconnect_after_executed_tool_never_replays_it(adapter, tmp_path):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from logician.agent import Agent
    from logician.config import Config
    from logician.session import Session

    requests = []

    def handler(request):
        requests.append(request)
        if len(requests) == 1:
            return response(Stream([event({"tool_calls": [{"index": 0, "id": "one", "function": {
                "name": "bash", "arguments": '{"command":"side-effect"}',
            }}]}, "tool_calls"), b"data: [DONE]\n\n"]))
        return response(Stream([event({"content": "partial answer"}), httpx2.ReadError("connection lost")]))

    provider = await adapter(handler)
    config = Config("test", "http://local/v1", "local", tmp_path, tmp_path / "state", checkpoints=False)
    session = Session(config.state_dir, tmp_path)
    shell = SimpleNamespace(execute=AsyncMock(return_value={"exit_code": 0, "output": "done"}),
                            close=AsyncMock())
    agent = Agent(config, session, provider, shell, lambda *args, **kwargs: None)
    try:
        with pytest.raises(httpx2.ReadError):
            await agent.run("Do this once")
        assert shell.execute.await_count == 1 and len(requests) == 2
        assert len([m for m in session.messages if m["role"] == "tool"]) == 1
        assert not any(m.get("content") == "partial answer" for m in session.messages)
    finally:
        session.close()
