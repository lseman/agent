"""Small real MCP server used by transport and agent integration tests."""

import asyncio
import base64
import io
import os
import sys
from pathlib import Path

from mcp.server import MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from mcp.types import CallToolResult, ImageContent, TextContent
from pydantic import BaseModel

server = MCPServer("Logician fixture", log_level="ERROR")


class Sum(BaseModel):
    sum: int
    cwd: str
    env: str | None
    pid: int


@server.tool()
def add(a: int, b: int) -> Sum:
    """Add two integers and report execution context."""
    return Sum(sum=a + b, cwd=str(Path.cwd()), env=os.getenv("LOGICIAN_MCP_TEST"), pid=os.getpid())


@server.tool()
def fail() -> str:
    """Return a deliberate tool error."""
    raise ToolError("intentional tool failure")


@server.tool()
async def slow(seconds: float) -> str:
    """Wait for a requested duration."""
    await asyncio.sleep(seconds)
    return "finished"


@server.tool()
def large() -> str:
    """Return a large result."""
    return "x" * 100_000


@server.tool()
def screenshot() -> CallToolResult:
    """Return a small test image and its caption."""
    from PIL import Image

    output = io.BytesIO()
    Image.new("RGB", (16, 12), "red").save(output, format="PNG")
    return CallToolResult(content=[
        TextContent(type="text", text="A test screenshot"),
        ImageContent(type="image", data=base64.b64encode(output.getvalue()).decode(), mime_type="image/png"),
    ])


if __name__ == "__main__":
    if len(sys.argv) > 1:
        server.run(transport="streamable-http", host="127.0.0.1", port=int(sys.argv[1]))
    else:
        server.run()
