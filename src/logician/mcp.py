"""MCP transport and result handling for shell commands."""

import asyncio
import hashlib
import json
import math
import os
import re
from contextlib import AsyncExitStack
from dataclasses import dataclass
from pathlib import Path

from .images import MAX_BATCH_IMAGES, ImageStore

RESULT_LIMIT = 64 * 1024


@dataclass(frozen=True)
class Server:
    name: str
    options: dict

    @property
    def timeout(self):
        return self.options.get("timeout", 60)


def load_servers(path: Path | None) -> list[Server]:
    if path is None:
        return []
    return parse_servers(json.loads(path.read_text()))


def parse_servers(data):
    if isinstance(data, dict) and "mcp_servers" in data:
        data = {"mcpServers": data["mcp_servers"]}
    if not isinstance(data, dict) or set(data) != {"mcpServers"}:
        raise ValueError("MCP configuration must contain an mcpServers object")
    if not isinstance(data["mcpServers"], dict):
        raise ValueError("mcpServers must be an object")  # noqa: TRY004 -- Invalid configuration value.
    servers = []
    for name, options in data["mcpServers"].items():
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,32}", name) or not isinstance(options, dict):
            raise ValueError(f"Invalid MCP server entry: {name}")
        allowed = {"command", "args", "env", "cwd", "url", "headers", "transport",
                   "disabled", "timeout", "connectTimeout"}
        if set(options) - allowed:
            raise ValueError(f"Unknown configuration field for MCP server {name}")
        if not isinstance(options.get("disabled", False), bool):
            raise ValueError(f"{name}: disabled must be a boolean")  # noqa: TRY004
        if options.get("disabled"):
            servers.append(Server(name, options))
            continue
        if ("command" in options) == ("url" in options):
            raise ValueError(f"{name}: provide exactly one of command or url")
        for field in ("command", "url", "cwd"):
            if field in options and (not isinstance(options[field], str) or not options[field]):
                raise ValueError(f"{name}: {field} must be a nonempty string")
        args = options.get("args", [])
        if not isinstance(args, list) or any(not isinstance(arg, str) for arg in args):
            raise ValueError(f"{name}: args must be a list of strings")
        for field in ("env", "headers"):
            value = options.get(field, {})
            if not isinstance(value, dict) or any(not isinstance(v, str) for v in value.values()):
                raise ValueError(f"{name}: {field} must be an object of strings")
        expected = {"stdio"} if "command" in options else {"http", "streamable-http"}
        if options.get("transport", next(iter(expected))) not in expected:
            raise ValueError(f"{name}: transport must match command (stdio) or url (http)")
        if "url" in options and not options["url"].startswith(("http://", "https://")):
            raise ValueError(f"{name}: url must use http or https")
        if "url" in options and set(options) & {"args", "env", "cwd"}:
            raise ValueError(f"{name}: args, env and cwd apply only to stdio servers")
        if "command" in options and "headers" in options:
            raise ValueError(f"{name}: headers apply only to HTTP servers")
        for field in ("timeout", "connectTimeout"):
            value = options.get(field, 10)
            if isinstance(value, bool) or not isinstance(value, (int, float)) or not (
                math.isfinite(value) and value > 0
            ):
                raise ValueError(f"{name}: {field} must be a positive number")
        servers.append(Server(name, options))
    return servers


def tool_name(server, tool):
    name = f"mcp__{server}__{tool}"
    if len(name) <= 64 and re.fullmatch(r"[A-Za-z0-9_-]+", name):
        return name
    digest = hashlib.sha256(name.encode()).hexdigest()[:10]
    short = re.sub(r"[^A-Za-z0-9_-]", "_", name)[:53]
    return f"{short}_{digest}"


def expand(value):
    def substitute(match):
        name = match.group(1)
        if name not in os.environ:
            raise ValueError(f"Environment variable {name} is not set")
        return os.environ[name]
    return re.sub(r"\$\{([A-Za-z_][A-Za-z0-9_]*)\}", substitute, value)


def error_summary(error):
    if isinstance(error, BaseExceptionGroup):
        return "; ".join(error_summary(child) for child in error.exceptions)
    return f"{type(error).__name__}: {error}".rstrip(": ")


class MCP:
    def __init__(self, path, workspace, state_dir, emit, *, server=None):
        self.path, self.workspace, self.state_dir, self.emit = path, workspace, state_dir, emit
        self.server = server
        self.tools = []
        self.routes = {}
        self.statuses = {}
        self._stack = AsyncExitStack()

    async def __aenter__(self):
        try:
            for server in load_servers(self.path):
                if self.server is not None and server.name != self.server:
                    continue
                if server.options.get("disabled"):
                    self.statuses[server.name] = {"state": "disabled", "tools": []}
                    self.emit("mcp_status", server=server.name, **self.statuses[server.name])
                    continue
                resources = await self._stack.enter_async_context(AsyncExitStack())
                try:
                    async with asyncio.timeout(server.options.get("connectTimeout", 10)):
                        client = await self._connect(server, resources)
                        tools = await self._discover(client, server.name)
                    for tool in tools:
                        name = tool["function"]["name"]
                        self.routes[name] = (client, tool.pop("original_name"), server)
                    self.tools.extend(tools)
                    self.statuses[server.name] = {
                        "state": "connected", "tools": [tool["function"]["name"] for tool in tools],
                    }
                except Exception as error:  # noqa: BLE001 -- One failed server must not disable others.
                    await resources.aclose()
                    self.statuses[server.name] = {
                        "state": "failed", "tools": [], "error": error_summary(error),
                    }
                self.emit("mcp_status", server=server.name, **self.statuses[server.name])
            return self
        except BaseException:
            await self._stack.aclose()
            raise

    async def __aexit__(self, *_exc):
        await self._stack.aclose()

    async def _connect(self, server, resources):
        # Import the SDK only when at least one server is configured.
        from mcp import Client
        from mcp.client.stdio import StdioServerParameters, stdio_client
        from mcp.client.streamable_http import streamable_http_client

        options = server.options
        if "command" in options:
            logs = self.state_dir / "mcp-logs"
            logs.mkdir(parents=True, exist_ok=True, mode=0o700)
            log = resources.enter_context((logs / f"{server.name}.log").open("a"))
            cwd = Path(expand(options.get("cwd", str(self.workspace)))).expanduser()
            if not cwd.is_absolute():
                cwd = self.workspace / cwd
            parameters = StdioServerParameters(
                command=expand(options["command"]), args=[expand(arg) for arg in options.get("args", [])],
                env={**os.environ, **{k: expand(v) for k, v in options.get("env", {}).items()}}, cwd=cwd,
            )
            transport = stdio_client(parameters, errlog=log)
        else:
            import httpx2

            http = await resources.enter_async_context(httpx2.AsyncClient(
                headers={key: expand(value) for key, value in options.get("headers", {}).items()},
                timeout=httpx2.Timeout(30, read=server.timeout),
            ))
            transport = streamable_http_client(expand(options["url"]), http_client=http,
                                               max_sse_event_size=32 * 1024 * 1024)
        return await resources.enter_async_context(Client(transport, read_timeout_seconds=server.timeout))

    async def _discover(self, client, server):
        tools, names, cursors = [], set(), set()
        cursor = None
        while True:
            page = await client.list_tools(cursor=cursor)
            for tool in page.tools:
                name = tool_name(server, tool.name)
                if name in names or name in self.routes:
                    raise ValueError(f"Duplicate MCP tool: {name}")
                names.add(name)
                tools.append({
                    "type": "function", "original_name": tool.name,
                    "function": {
                        "name": name, "description": f"[{server}] {tool.description or tool.name}",
                        "parameters": tool.input_schema,
                    },
                })
            cursor = page.next_cursor
            if not cursor:
                return tools
            if cursor in cursors:
                raise ValueError(f"{server}: repeated tools/list pagination cursor")
            cursors.add(cursor)

    async def execute(self, name, arguments):
        if not isinstance(arguments, dict):
            raise ValueError("MCP tool arguments must be an object")  # noqa: TRY004
        if name not in self.routes:
            raise ValueError(f"Unknown tool: {name}")
        client, original, server = self.routes[name]
        try:
            async with asyncio.timeout(server.timeout):
                result = await client.call_tool(original, arguments)
        except Exception as error:  # noqa: BLE001 -- Report remote failures as tool results.
            return {"error": f"MCP server {server.name}: {error_summary(error)}"}
        text, images, image_errors = [], [], []
        store = ImageStore(self.state_dir)
        for block in result.content:
            if block.type == "text":
                text.append(block.text)
            elif block.type == "image" or (
                block.type == "resource" and getattr(block.resource, "blob", None)
                and (getattr(block.resource, "mime_type", None) or "").startswith("image/")
            ):
                if len(images) >= MAX_BATCH_IMAGES:
                    text.append("[Additional image omitted: four-image result limit]")
                    continue
                try:
                    source = block if block.type == "image" else block.resource
                    encoded = source.data if block.type == "image" else source.blob
                    images.append(store.add_base64(encoded, source.mime_type,
                                                   name=f"{server.name}/{original} image {len(images) + 1}"))
                except (ValueError, OSError) as error:
                    image_errors.append(str(error))
                    text.append("[Image could not be attached: " + str(error) + "]")
            elif block.type == "resource" and getattr(block.resource, "text", None) is not None:
                text.append(block.resource.text)
            else:
                text.append(f"[{block.type} content is not supported]")
        structured = result.structured_content
        output = "\n".join(text) or (json.dumps(structured, ensure_ascii=False) if structured else "")
        data = {"server": server.name, "tool": original, "output": output,
                "is_error": result.is_error or bool(image_errors), "structured_content": structured,
                "truncated": False}
        if images:
            data["images"] = images
        if len(json.dumps(data, ensure_ascii=False).encode()) > RESULT_LIMIT:
            data.update(output=output.encode()[:RESULT_LIMIT].decode(errors="ignore"),
                        structured_content=None, truncated=True)
        return data
