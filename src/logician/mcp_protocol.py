"""Native MCP tools client: JSON-RPC 2.0 over stdio and Streamable HTTP.

No MCP SDK types or transports are used here. Only tools and ping are supported;
we advertise no optional client capabilities (sampling, roots, elicitation, tasks).
"""

import asyncio
import codecs
import json
import os
import re
import signal
from contextlib import suppress
from dataclasses import dataclass

import httpx2

VERSIONS = ("2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05")
MESSAGE_LIMIT = 32 * 1024 * 1024


class ProtocolError(ValueError):
    """An invalid, unsupported, or interrupted MCP exchange."""


class RPCError(ProtocolError):
    def __init__(self, code, message, data=None):
        self.code, self.data = code, data
        super().__init__(f"MCP error {code}: {message}")


class SessionExpired(ProtocolError):
    """The HTTP session expired; the failed operation must not be replayed."""


def decode_message(data):
    if len(data) > MESSAGE_LIMIT:
        raise ProtocolError("MCP message exceeds 32 MiB")
    try:
        if isinstance(data, (bytes, bytearray)):
            data = data.decode("utf-8")
        message = json.loads(data, parse_constant=_invalid_constant)
    except (ValueError, UnicodeError, RecursionError) as error:
        raise ProtocolError("Invalid MCP JSON message") from error
    if not isinstance(message, dict) or message.get("jsonrpc") != "2.0":
        raise ProtocolError("Expected a JSON-RPC 2.0 object")
    if "id" in message and type(message["id"]) not in (int, str):
        raise ProtocolError("MCP request IDs must be strings or integers")
    if "method" in message:
        if not isinstance(message["method"], str) or set(message) & {"result", "error"}:
            raise ProtocolError("Invalid MCP request or notification")
        if "params" in message and not isinstance(message["params"], dict):
            raise ProtocolError("MCP params must be an object")
    elif "id" not in message or ("result" in message) == ("error" in message):
        raise ProtocolError("Invalid MCP response")
    return message


def _invalid_constant(value):
    raise ValueError(f"Invalid JSON constant: {value}")


def encode_message(message):
    data = json.dumps(message, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()
    if len(data) > MESSAGE_LIMIT:
        raise ProtocolError("MCP message exceeds 32 MiB")
    return data


def server_reply(message):
    """Answer ping; refuse capabilities we did not advertise. Ignore notifications."""
    if "method" not in message or "id" not in message:
        return None
    reply = {"jsonrpc": "2.0", "id": message["id"]}
    if message["method"] == "ping":
        reply["result"] = {}
    else:
        reply["error"] = {"code": -32601, "message": "Client method not supported"}
    return reply


class StdioTransport:
    def __init__(self, command, args, *, cwd, env, stderr):
        self.command, self.args = command, args
        self.cwd, self.env, self.stderr = cwd, env, stderr
        self.process = self.reader = None
        self.pending = {}
        self.write_lock = asyncio.Lock()
        self.failure = None

    async def __aenter__(self):
        self.process = await asyncio.create_subprocess_exec(
            self.command, *self.args, cwd=self.cwd, env=self.env, stderr=self.stderr,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            start_new_session=True, limit=MESSAGE_LIMIT + 1,
        )
        self.reader = asyncio.create_task(self._read(), name="mcp-stdio-reader")
        return self

    async def send(self, message):
        data = encode_message(message) + b"\n"
        async with self.write_lock:
            if self.failure:
                raise self.failure
            self.process.stdin.write(data)
            await self.process.stdin.drain()

    async def request(self, message):
        future = asyncio.get_running_loop().create_future()
        self.pending[message["id"]] = future
        try:
            await self.send(message)
            return await future
        finally:
            self.pending.pop(message["id"], None)
            # A concurrent reader failure may have completed it while send failed.
            if future.done() and not future.cancelled():
                future.exception()
            future.cancel()

    async def _read(self):
        try:
            while True:
                try:
                    line = await self.process.stdout.readline()
                except ValueError as error:
                    raise ProtocolError("MCP stdio frame exceeds 32 MiB") from error
                if not line:
                    raise ProtocolError("MCP server closed stdout before completing requests")
                message = decode_message(line.rstrip(b"\r\n"))
                if "method" in message:
                    if reply := server_reply(message):
                        await self.send(reply)
                elif (future := self.pending.get(message["id"])) is not None and not future.done():
                    future.set_result(message)
                # Unknown/late response IDs are ignored, including cancelled calls.
        except asyncio.CancelledError:
            raise
        except Exception as error:  # noqa: BLE001 -- Wake pending requests on reader failure.
            self.failure = error
            for future in self.pending.values():
                if not future.done():
                    future.set_exception(error)

    def _signal_group(self, sig):
        try:
            os.killpg(self.process.pid, sig)
        except ProcessLookupError:
            pass
        except PermissionError:
            # A reaped server no longer owns its group ID. Cleanup of any
            # remaining descendants is best effort, but a live server must stop.
            if self.process.returncode is None:
                raise

    async def __aexit__(self, *_exc):
        if self.process is None:
            return
        self.failure = ProtocolError("MCP connection is closed")
        self.process.stdin.close()
        # Give cooperative servers EOF, then terminate the entire process group.
        with suppress(TimeoutError):
            async with asyncio.timeout(.2):
                await self.process.wait()
        self._signal_group(signal.SIGTERM)
        with suppress(TimeoutError):
            async with asyncio.timeout(1):
                await self.process.wait()
        self._signal_group(signal.SIGKILL)
        await self.process.wait()
        self.reader.cancel()
        with suppress(asyncio.CancelledError):
            await self.reader
        for future in self.pending.values():
            if not future.done():
                future.set_exception(self.failure)


@dataclass
class SSEEvent:
    data: str | None
    id: str | None
    retry: int | None
    event: str


async def sse_events(response):
    """Bounded incremental SSE parsing, including split UTF-8, CRLF, CR, and BOM."""
    decoder = codecs.getincrementaldecoder("utf-8-sig")()
    buffer = ""
    data, event_id, retry, event = [], None, None, "message"
    size = 0
    async for chunk in response.aiter_bytes():
        try:
            buffer += decoder.decode(chunk)
        except UnicodeError as error:
            raise ProtocolError("MCP event stream is not UTF-8") from error
        while match := re.search(r"\r\n|\r|\n", buffer):
            if match[0] == "\r" and match.end() == len(buffer):
                break  # It may be the first half of CRLF across chunks.
            line, buffer = buffer[:match.start()], buffer[match.end():]
            size += len(line.encode())
            if size > MESSAGE_LIMIT:
                raise ProtocolError("MCP stream event exceeds 32 MiB")
            if not line:
                yield SSEEvent("\n".join(data) if data else None, event_id, retry, event)
                data, event_id, retry, event, size = [], None, None, "message", 0
            elif not line.startswith(":"):
                field, _, value = line.partition(":")
                value = value.removeprefix(" ")
                if field == "data":
                    data.append(value)
                elif field == "id" and "\x00" not in value:
                    event_id = value
                elif field == "event":
                    event = value or "message"
                elif field == "retry" and value.isascii() and value.isdecimal():
                    # Long delays exceed the request deadline; bound integer parsing.
                    retry = int(value) if len(value) <= 9 else 1_000_000_000
        if size + len(buffer.encode()) > MESSAGE_LIMIT:
            raise ProtocolError("MCP stream event exceeds 32 MiB")
    try:
        decoder.decode(b"", final=True)
    except UnicodeError as error:
        raise ProtocolError("MCP event stream ended inside a UTF-8 character") from error
    if buffer == "\r":  # A final bare CR terminates the blank dispatch line.
        yield SSEEvent("\n".join(data) if data else None, event_id, retry, event)
    # SSE dispatch requires a blank line; do not accept incomplete final records.


class HTTPTransport:
    def __init__(self, url, *, headers=None, timeout=60, client=None):
        self.url, self.headers, self.timeout = url, headers or {}, timeout
        self.client = client
        self.owns_client = client is None
        self.session_id = self.protocol_version = None

    async def __aenter__(self):
        if self.owns_client:
            self.client = httpx2.AsyncClient(timeout=httpx2.Timeout(30, read=self.timeout))
        return self

    def _headers(self):
        headers = httpx2.Headers(self.headers)
        headers["Accept"] = "application/json, text/event-stream"
        headers["Content-Type"] = "application/json"
        if self.session_id:
            headers["MCP-Session-Id"] = self.session_id
        else:
            headers.pop("MCP-Session-Id", None)
        if self.protocol_version:
            headers["MCP-Protocol-Version"] = self.protocol_version
        else:
            headers.pop("MCP-Protocol-Version", None)
        return headers

    def _check_status(self, response):
        if response.status_code == 404 and self.session_id:
            self.session_id = self.protocol_version = None
            raise SessionExpired("MCP session expired; operation was not retried")
        response.raise_for_status()

    async def send(self, message):
        async with self.client.stream("POST", self.url, headers=self._headers(),
                                      content=encode_message(message)) as response:
            self._check_status(response)
            if response.status_code != 202:
                raise ProtocolError("MCP server must acknowledge notifications/responses with HTTP 202")

    async def request(self, message):
        method, cursor, delay = "POST", None, 1
        while True:
            headers = self._headers()
            if method == "GET":
                headers["Accept"] = "text/event-stream"
                headers["Last-Event-ID"] = cursor
            content = encode_message(message) if method == "POST" else None
            try:
                async with self.client.stream(method, self.url, headers=headers,
                                              content=content) as response:
                    self._check_status(response)
                    if message["method"] == "initialize" and method == "POST":
                        session_id = response.headers.get("MCP-Session-Id")
                        if session_id is not None:
                            if not session_id or any(not 0x21 <= ord(c) <= 0x7e for c in session_id):
                                raise ProtocolError("Invalid MCP session ID")
                            self.session_id = session_id
                    content_type = response.headers.get("Content-Type", "").split(";", 1)[0].strip().lower()
                    if content_type == "application/json" and method == "POST":
                        body = bytearray()
                        async for chunk in response.aiter_bytes():
                            body.extend(chunk)
                            if len(body) > MESSAGE_LIMIT:
                                raise ProtocolError("MCP response exceeds 32 MiB")
                        return decode_message(body)
                    if content_type != "text/event-stream":
                        raise ProtocolError("Expected MCP application/json or text/event-stream response")
                    async for event in sse_events(response):
                        if event.id is not None:
                            cursor = event.id or None
                        if event.retry is not None:
                            delay = event.retry / 1000
                        if not event.data or event.event != "message":
                            continue
                        incoming = decode_message(event.data.encode())
                        if "method" in incoming:
                            if reply := server_reply(incoming):
                                await self.send(reply)
                        elif incoming["id"] == message["id"]:
                            return incoming
            except httpx2.TransportError:
                if not cursor:
                    raise
            if not cursor:
                raise ProtocolError("MCP stream closed without a response or a resumption cursor")
            # Resume only by GET; never replay a POST which might have run a tool.
            method = "GET"
            await asyncio.sleep(delay)

    async def __aexit__(self, *_exc):
        try:
            if self.session_id:
                with suppress(httpx2.HTTPError, TimeoutError):
                    async with asyncio.timeout(1):
                        async with self.client.stream("DELETE", self.url, headers=self._headers()):
                            pass  # Session termination is optional; 405 is permitted.
        finally:
            if self.owns_client and self.client:
                await self.client.aclose()


class Client:
    def __init__(self, transport, *, timeout=60):
        self.transport, self.timeout = transport, timeout
        self.next_id = 0
        self.capabilities = {}
        self.initialized = False
        self.init_lock = asyncio.Lock()

    async def __aenter__(self):
        await self.transport.__aenter__()
        try:
            await self._initialize()
        except BaseException:
            await self.transport.__aexit__(None, None, None)
            raise
        return self

    async def __aexit__(self, *exc):
        self.initialized = False
        await self.transport.__aexit__(*exc)

    async def _initialize(self):
        async with self.init_lock:
            if self.initialized:
                return
            result = await self._request("initialize", {
                "protocolVersion": VERSIONS[0], "capabilities": {},
                "clientInfo": {"name": "logician", "version": "0.1.0"},
            })
            version = result.get("protocolVersion")
            if version not in VERSIONS:
                raise ProtocolError(f"Unsupported MCP protocol version: {version}")
            if isinstance(self.transport, HTTPTransport) and version == "2024-11-05":
                raise ProtocolError("Legacy HTTP+SSE is not supported; use Streamable HTTP")
            capabilities = result.get("capabilities")
            info = result.get("serverInfo")
            if (not isinstance(capabilities, dict) or not isinstance(info, dict)
                    or not isinstance(info.get("name"), str) or not isinstance(info.get("version"), str)):
                raise ProtocolError("Invalid MCP initialization result")
            if "tools" in capabilities and not isinstance(capabilities["tools"], dict):
                raise ProtocolError("Invalid MCP tools capability")
            self.capabilities = capabilities
            self.transport.protocol_version = version
            async with asyncio.timeout(self.timeout):
                await self.transport.send({"jsonrpc": "2.0", "method": "notifications/initialized"})
            self.initialized = True

    async def _request(self, method, params=None):
        self.next_id += 1
        request_id = self.next_id
        message = {"jsonrpc": "2.0", "id": request_id, "method": method}
        if params is not None:
            message["params"] = params
        try:
            async with asyncio.timeout(self.timeout):
                response = await self.transport.request(message)
        except (asyncio.CancelledError, TimeoutError):
            if method != "initialize":
                # Cancellation is best effort and must never replace the original exception.
                with suppress(Exception):
                    async with asyncio.timeout(.5):
                        await self.transport.send({
                            "jsonrpc": "2.0", "method": "notifications/cancelled",
                            "params": {"requestId": request_id, "reason": "Request cancelled or timed out"},
                        })
            raise
        except SessionExpired:
            self.initialized = False
            raise  # Reinitialize before the next explicit request; do not replay this one.
        if "method" in response or type(response["id"]) is not int or response["id"] != request_id:
            raise ProtocolError("MCP response ID does not match the request")
        if "error" in response:
            error = response["error"]
            if (not isinstance(error, dict) or type(error.get("code")) is not int
                    or not isinstance(error.get("message"), str)):
                raise ProtocolError("Invalid MCP error response")
            raise RPCError(error["code"], error["message"], error.get("data"))
        if not isinstance(response["result"], dict):
            raise ProtocolError("MCP result must be an object")
        return response["result"]

    async def list_tools(self, cursor=None):
        await self._initialize()
        if "tools" not in self.capabilities:
            return {"tools": []}
        result = await self._request("tools/list", {"cursor": cursor} if cursor is not None else {})
        tools = result.get("tools")
        if not isinstance(tools, list):
            raise ProtocolError("tools/list must return a tools array")
        for tool in tools:
            if (not isinstance(tool, dict) or not isinstance(tool.get("name"), str)
                    or not tool["name"] or not isinstance(tool.get("inputSchema"), dict)
                    or ("description" in tool and not isinstance(tool["description"], str))):
                raise ProtocolError("Invalid MCP tool definition")
        if "nextCursor" in result and not isinstance(result["nextCursor"], str):
            raise ProtocolError("MCP nextCursor must be a string")
        return result

    async def call_tool(self, name, arguments):
        await self._initialize()
        if "tools" not in self.capabilities:
            raise ProtocolError("MCP server does not advertise tools")
        result = await self._request("tools/call", {"name": name, "arguments": arguments})
        if (not isinstance(result.get("content"), list)
                or type(result.get("isError", False)) is not bool
                or ("structuredContent" in result and not isinstance(result["structuredContent"], dict))):
            raise ProtocolError("Invalid MCP tool result")
        for block in result["content"]:
            if not isinstance(block, dict) or not isinstance(block.get("type"), str):
                raise ProtocolError("Invalid MCP content block")
            kind = block["type"]
            if kind == "resource":
                if not isinstance(block.get("resource"), dict):
                    raise ProtocolError("Invalid MCP embedded resource")
                source = block["resource"]
                fields = ("text", "blob", "mimeType")
            else:
                source = block
                fields = {"text": ("text",), "image": ("data", "mimeType")}.get(kind, ())
            if any(field in source and not isinstance(source[field], str) for field in fields):
                raise ProtocolError("Invalid MCP content field")
            if kind in {"text", "image"} and any(field not in source for field in fields):
                raise ProtocolError("Missing MCP content field")
        return result
