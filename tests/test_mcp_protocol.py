"""Wire-level tests independent of the MCP SDK, plus the SDK interoperability suite."""

import asyncio
import json
import os
import sys
from pathlib import Path

import httpx2
import pytest

from logician.mcp import MCP
from logician.mcp_protocol import (
    Client,
    HTTPTransport,
    ProtocolError,
    RPCError,
    SessionExpired,
    StdioTransport,
    decode_message,
    sse_events,
)

FIXTURE = Path(__file__).parent / "fixtures" / "native_mcp_server.py"


def stdio(tmp_path, mode="normal", timeout=1):
    return Client(StdioTransport(sys.executable, [str(FIXTURE), mode, str(tmp_path / "wire.jsonl")],
                                 cwd=tmp_path, env=os.environ.copy(), stderr=asyncio.subprocess.DEVNULL),
                  timeout=timeout)


def trace(tmp_path):
    return [json.loads(line) for line in (tmp_path / "wire.jsonl").read_text().splitlines()]


def response(message, result, **kwargs):
    return httpx2.Response(200, json={"jsonrpc": "2.0", "id": message["id"], "result": result}, **kwargs)


def initialized(message, version="2025-11-25", session="session-123"):
    return response(message, {"protocolVersion": version, "capabilities": {"tools": {}},
                              "serverInfo": {"name": "wire-http", "version": "1"}},
                    headers={"MCP-Session-Id": session})


class Chunks(httpx2.AsyncByteStream):
    def __init__(self, *chunks):
        self.chunks = chunks
        self.closed = False

    async def __aiter__(self):
        for chunk in self.chunks:
            if isinstance(chunk, Exception):
                raise chunk
            yield chunk

    async def aclose(self):
        self.closed = True


async def test_stdio_lifecycle_and_out_of_order_responses(tmp_path):
    async with stdio(tmp_path) as client:
        held = asyncio.create_task(client.call_tool("hold", {}))
        await asyncio.sleep(.03)
        released = await client.call_tool("release", {})
        assert released["content"][0]["text"] == "release"
        assert (await held)["content"][0]["text"] == "held"
        with pytest.raises(RPCError, match="bad arguments") as error:
            await client.call_tool("rpc-error", {})
        assert error.value.code == -32602
        assert error.value.data == {"field": "a"}
        pid = client.transport.process.pid
    messages = trace(tmp_path)
    assert [m.get("method") for m in messages[:2]] == ["initialize", "notifications/initialized"]
    assert messages[0]["params"]["capabilities"] == {}
    with pytest.raises(ProcessLookupError):
        os.kill(pid, 0)


async def test_stdio_answers_ping_and_rejects_unadvertised_capabilities(tmp_path):
    async with stdio(tmp_path, "callbacks") as client:
        assert await client.list_tools() == {"tools": []}
    replies = {message["id"]: message for message in trace(tmp_path) if "method" not in message}
    assert replies["ping"]["result"] == {}
    assert replies["unsupported"]["error"]["code"] == -32601


async def test_stdio_timeout_and_cancellation_ignore_late_replies(tmp_path):
    async with stdio(tmp_path, timeout=.2) as client:
        with pytest.raises(TimeoutError):
            await client.call_tool("pending", {})
        task = asyncio.create_task(client.call_tool("pending", {}))
        await asyncio.sleep(.03)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert (await client.call_tool("echo", {}))["content"][0]["text"] == "echo"
    cancelled = [m for m in trace(tmp_path) if m.get("method") == "notifications/cancelled"]
    assert len(cancelled) == 2
    assert len({m["params"]["requestId"] for m in cancelled}) == 2


@pytest.mark.parametrize("mode,match", [("version", "Unsupported"), ("malformed", "Invalid"),
                                       ("exit", "closed stdout")])
async def test_stdio_reports_protocol_failures_and_reaps_process(tmp_path, mode, match):
    client = stdio(tmp_path, mode)
    with pytest.raises(ProtocolError, match=match):
        async with client:
            await client.list_tools()
    assert client.transport.process.returncode is not None


async def test_stdio_message_size_limit(tmp_path, monkeypatch):
    monkeypatch.setattr("logician.mcp_protocol.MESSAGE_LIMIT", 1024)
    async with stdio(tmp_path, "oversized") as client:
        with pytest.raises((ProtocolError, ValueError)):
            await client.list_tools()


@pytest.mark.parametrize("mode,match", [("duplicate", "Duplicate MCP tool"),
                                       ("pagination", "repeated tools/list pagination cursor")])
async def test_invalid_discovery_pages_are_rejected(tmp_path, mode, match):
    config = tmp_path / "mcp.json"
    config.write_text(json.dumps({"mcpServers": {"duplicate": {
        "command": sys.executable, "args": [str(FIXTURE), mode, str(tmp_path / "wire.jsonl")],
    }}}))
    async with MCP(config, tmp_path, tmp_path, lambda *args, **kwargs: None) as mcp:
        assert mcp.statuses["duplicate"]["state"] == "failed"
        assert match in mcp.statuses["duplicate"]["error"]


@pytest.mark.parametrize("payload", [b"[]", b"null", b"{}", b'{"jsonrpc":"1.0","id":1,"result":{}}',
                                    b'{"jsonrpc":"2.0","id":true,"result":{}}',
                                    b'{"jsonrpc":"2.0","id":1,"result":{},"error":{}}',
                                    b'{"jsonrpc":"2.0","id":1,"method":"ping","params":[]}',
                                    b'{"jsonrpc":"2.0","id":1,"result":{"a":NaN}}',
                                    '{"jsonrpc":"2.0","id":1,"result":{}}'.encode("utf-16")])
def test_invalid_wire_messages_are_rejected(payload):
    with pytest.raises(ProtocolError):
        decode_message(payload)


@pytest.mark.parametrize("ending", ["\n", "\r\n", "\r"])
async def test_sse_decodes_chunk_boundaries_unicode_and_multiline_data(ending):
    payload = ('\ufeff: heartbeat' + ending + 'id: cursor-1' + ending + 'retry: 12' + ending
               + 'data: {"text":' + ending + 'data: "café"}' + ending * 2).encode()
    stream = Chunks(*(payload[i:i + 1] for i in range(len(payload))))
    events = [event async for event in sse_events(httpx2.Response(200, stream=stream))]
    assert len(events) == 1
    assert json.loads(events[0].data) == {"text": "café"}
    assert events[0].id == "cursor-1"
    assert events[0].retry == 12


async def test_sse_rejects_oversize_and_truncated_utf8(monkeypatch):
    monkeypatch.setattr("logician.mcp_protocol.MESSAGE_LIMIT", 64)
    for chunks, match in [([b"data: " + b"x" * 65], "exceeds"), ([b"data: \xc3"], "UTF-8")]:
        with pytest.raises(ProtocolError, match=match):
            _ = [event async for event in sse_events(httpx2.Response(200, stream=Chunks(*chunks)))]


async def test_http_headers_pagination_and_session_termination():
    requests = []

    async def handler(request):
        requests.append(request)
        if request.method == "DELETE":
            return httpx2.Response(405)
        message = json.loads(request.content)
        if message.get("method") == "initialize":
            return initialized(message, version="2025-06-18")
        assert request.headers["MCP-Session-Id"] == "session-123"
        assert request.headers["MCP-Protocol-Version"] == "2025-06-18"
        assert request.headers["Authorization"] == "Bearer test"
        assert "application/json" in request.headers["Accept"]
        assert "text/event-stream" in request.headers["Accept"]
        if "id" not in message:
            return httpx2.Response(202)
        assert message["method"] == "tools/list"
        if message["params"].get("cursor"):
            assert message["params"]["cursor"] == "page-2"
            return response(message, {"tools": []})
        return response(message, {"tools": [], "nextCursor": "page-2"})

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(handler)) as http:
        transport = HTTPTransport("https://mcp.test/", headers={"Authorization": "Bearer test"}, client=http)
        async with Client(transport) as client:
            page = await client.list_tools()
            assert await client.list_tools(page["nextCursor"]) == {"tools": []}
        assert requests[-1].method == "DELETE"
        assert requests[-1].headers["MCP-Session-Id"] == "session-123"
        assert not http.is_closed


async def test_http_sse_handles_server_requests_and_resumes_without_replaying_post():
    posts = []
    streams = []

    async def handler(request):
        if request.method == "DELETE":
            return httpx2.Response(200)
        if request.method == "GET":
            assert request.headers["Last-Event-ID"] == "cursor-1"
            message = {"jsonrpc": "2.0", "id": posts[-1]["id"], "result": {"content": [{"type": "text", "text": "done"}]}}
            stream = Chunks(b"data: " + json.dumps(message).encode() + b"\n\n")
            streams.append(stream)
            return httpx2.Response(200, headers={"Content-Type": "text/event-stream"}, stream=stream)
        message = json.loads(request.content)
        if message.get("method") == "initialize":
            return initialized(message)
        if "method" not in message:
            assert message["id"] == "peer-ping" and message["result"] == {}
            return httpx2.Response(202)
        if "id" not in message:
            return httpx2.Response(202)
        posts.append(message)
        stream = Chunks(b'id: cursor-1\nretry: 0\ndata:\n\n',
                        b'data: {"jsonrpc":"2.0","id":"peer-ping","method":"ping"}\n\n',
                        httpx2.ReadError("disconnected"))
        streams.append(stream)
        return httpx2.Response(200, headers={"Content-Type": "text/event-stream"}, stream=stream)

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(handler)) as http,
        Client(HTTPTransport("https://mcp.test/", client=http)) as client,
    ):
        result = await client.call_tool("write-once", {})
        assert result["content"][0]["text"] == "done"
    assert len(posts) == 1
    assert all(stream.closed for stream in streams)


async def test_expired_http_session_reinitializes_before_next_call_without_replay():
    calls, initializations = [], []

    async def handler(request):
        if request.method == "DELETE":
            return httpx2.Response(200)
        message = json.loads(request.content)
        if message.get("method") == "initialize":
            assert "MCP-Session-Id" not in request.headers
            initializations.append(message)
            return initialized(message, session=f"session-{len(initializations)}")
        if "id" not in message:
            return httpx2.Response(202)
        calls.append(message)
        if len(calls) == 1:
            return httpx2.Response(404)
        assert request.headers["MCP-Session-Id"] == "session-2"
        return response(message, {"content": []})

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(handler)) as http,
        Client(HTTPTransport("https://mcp.test/", client=http)) as client,
    ):
        with pytest.raises(SessionExpired, match="not retried"):
            await client.call_tool("write-once", {})
        assert len(calls) == 1
        assert await client.call_tool("explicit-next-call", {}) == {"content": []}
    assert len(calls) == 2 and len(initializations) == 2


@pytest.mark.parametrize("result", [{"tools": None}, {"tools": [{"name": "x"}]},
                                    {"tools": [], "nextCursor": 12}])
async def test_malformed_http_tools_are_reported(result):
    async def handler(request):
        message = json.loads(request.content) if request.content else {}
        if message.get("method") == "initialize":
            return initialized(message)
        if request.method == "DELETE" or "id" not in message:
            return httpx2.Response(202)
        return response(message, result)

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(handler)) as http,
        Client(HTTPTransport("https://mcp.test/", client=http)) as client,
    ):
        with pytest.raises(ProtocolError):
            await client.list_tools()


async def test_http_timeout_sends_cancellation_and_connection_remains_usable():
    messages = []

    async def handler(request):
        if request.method == "DELETE":
            return httpx2.Response(200)
        message = json.loads(request.content)
        messages.append(message)
        if message.get("method") == "initialize":
            return initialized(message)
        if "id" not in message:
            return httpx2.Response(202)
        if message["params"]["name"] == "pending":
            await asyncio.Event().wait()
        return response(message, {"content": []})

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(handler)) as http,
        Client(HTTPTransport("https://mcp.test/", client=http), timeout=.05) as client,
    ):
        with pytest.raises(TimeoutError):
            await client.call_tool("pending", {})
        assert await client.call_tool("next", {}) == {"content": []}
    pending = next(m for m in messages if m.get("method") == "tools/call")
    cancellation = next(m for m in messages if m.get("method") == "notifications/cancelled")
    assert cancellation["params"]["requestId"] == pending["id"]
    assert len([m for m in messages if m.get("method") == "tools/call"]) == 2


@pytest.mark.parametrize("bad_response,match", [
    ({"jsonrpc": "2.0", "id": 999, "result": {}}, "ID"),
    ({"jsonrpc": "2.0", "id": 1, "error": {"code": "wrong", "message": "bad"}}, "error"),
    ({"jsonrpc": "2.0", "id": 1, "result": []}, "object"),
])
async def test_invalid_http_responses_are_rejected_without_retry(bad_response, match):
    messages = []

    async def handler(request):
        messages.append(json.loads(request.content))
        return httpx2.Response(200, json=bad_response)

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(handler)) as http:
        with pytest.raises(ProtocolError, match=match):
            async with Client(HTTPTransport("https://mcp.test/", client=http)):
                pass
    assert len(messages) == 1


async def test_http_size_and_content_type_limits(monkeypatch):
    monkeypatch.setattr("logician.mcp_protocol.MESSAGE_LIMIT", 1024)
    for headers, body, match in [({"Content-Type": "application/json"}, b"x" * 2000, "exceeds"),
                                 ({"Content-Type": "text/html"}, b"<html>", "Expected MCP")]:
        async def handler(request, headers=headers, body=body):
            return httpx2.Response(200, headers=headers, content=body)

        async with httpx2.AsyncClient(transport=httpx2.MockTransport(handler)) as http:
            with pytest.raises(ProtocolError, match=match):
                async with Client(HTTPTransport("https://mcp.test/", client=http)):
                    pass


@pytest.mark.parametrize("bad_result", [
    {"content": [{"type": "text"}]}, {"content": [{"type": "text", "text": None}]},
    {"content": [{"type": "image", "data": 12, "mimeType": "image/png"}]},
    {"content": [{"type": "resource", "resource": "bad"}]},
    {"content": [], "isError": "false"}, {"content": [], "structuredContent": []},
])
async def test_malformed_tool_results_are_rejected(bad_result):
    async def handler(request):
        if request.method == "DELETE":
            return httpx2.Response(200)
        message = json.loads(request.content)
        if message.get("method") == "initialize":
            return initialized(message)
        if "id" not in message:
            return httpx2.Response(202)
        return response(message, bad_result)

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(handler)) as http,
        Client(HTTPTransport("https://mcp.test/", client=http)) as client,
    ):
        with pytest.raises(ProtocolError):
            await client.call_tool("broken", {})


async def test_native_results_preserve_embedded_resources_and_images(tmp_path):
    import base64
    import io

    from PIL import Image

    from logician.mcp import Server

    picture = io.BytesIO()
    Image.new("RGB", (4, 3), "red").save(picture, format="PNG")
    contents = [
        {"type": "text", "text": "caption"},
        {"type": "resource", "resource": {"uri": "file:///report", "text": "embedded text"}},
        {"type": "resource", "resource": {"uri": "file:///image", "mimeType": "image/png",
                                          "blob": base64.b64encode(picture.getvalue()).decode()}},
        {"type": "audio", "data": "AA==", "mimeType": "audio/wav"},
    ]

    async def handler(request):
        if request.method == "DELETE":
            return httpx2.Response(200)
        message = json.loads(request.content)
        if message.get("method") == "initialize":
            return initialized(message)
        if "id" not in message:
            return httpx2.Response(202)
        return response(message, {"content": contents, "structuredContent": {"ok": True}})

    async with (
        httpx2.AsyncClient(transport=httpx2.MockTransport(handler)) as http,
        Client(HTTPTransport("https://mcp.test/", client=http)) as client,
    ):
        integration = MCP(None, tmp_path, tmp_path, lambda *args, **kwargs: None)
        integration.routes["mcp__remote__picture"] = (client, "picture", Server("remote", {}))
        result = await integration.execute("mcp__remote__picture", {})
    assert not result["is_error"]
    assert "caption\nembedded text\n[audio content is not supported]" == result["output"]
    assert result["structured_content"] == {"ok": True}
    assert len(result["images"]) == 1
    assert result["images"][0]["width"] == 4
    assert result["images"][0]["height"] == 3


async def test_stdio_shutdown_handles_retired_process_group(tmp_path, monkeypatch):
    client = stdio(tmp_path)
    async with client:
        process = client.transport.process
        process.stdin.close()
        await asyncio.wait_for(process.wait(), 2)

        def retired_group(pid, sig):
            assert pid == process.pid
            raise PermissionError("group already retired")

        monkeypatch.setattr(os, "killpg", retired_group)
    assert client.transport.reader.done()
