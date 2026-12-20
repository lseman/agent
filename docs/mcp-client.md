# Native MCP client

Logician implements its MCP client directly in
[`mcp_protocol.py`](../src/logician/mcp_protocol.py). It uses Python's standard
library for JSON-RPC and subprocess I/O, and `httpx2` for HTTP. The MCP SDK is a
**development-only** dependency used to run an independent interoperability test
server. Production installations do not need it.

## Supported protocol surface

- Initialization, the initialized notification, server capabilities, and version
  negotiation. Supported revisions: 2025-11-25, 2025-06-18, 2025-03-26, and
  2024-11-05 (stdio only).
- Newline-delimited JSON-RPC 2.0 over stdio, with request IDs, concurrent request
  correlation, server ping replies, and graceful subprocess shutdown followed by
  process-group termination when needed.
- Streamable HTTP, including JSON responses and incremental UTF-8 SSE parsing.
  Negotiated protocol and session headers accompany subsequent requests. HTTP
  sessions are terminated with best-effort DELETE on exit.
- SSE resumption with GET and Last-Event-ID when the server provides a cursor.
  Reconnection honors SSE retry delays within the overall request deadline. The
  original POST is never replayed. A disconnected stream without a cursor fails
  explicitly rather than repeating a potentially side-effecting tool call.
- Paginated tools/list and tools/call, JSON-RPC errors, bounded messages and
  events (32 MiB), request deadlines, and best-effort cancellation notifications.
  Initialization itself is never cancelled with an MCP cancellation notification.
- Existing Logician result handling: text, structured results, images, embedded
  text/image resources, unsupported-content notices, and the 64 KiB output limit.

A 404 on an established HTTP session fails the current request without replaying
it. The next explicit request initializes a fresh session first. Late stdio
responses after cancellation are ignored. One server's startup failure does not
prevent other configured servers from connecting.

## Scope

This is a tools client, not an implementation of every optional MCP feature.
It advertises no optional client capabilities. Server ping requests receive a
response; requests for unsupported client methods receive JSON-RPC -32601.
Notifications are accepted without initiating additional actions.

There is no legacy HTTP+SSE transport, standalone background GET subscription,
resource browser, prompt catalog, sampling, roots, elicitation, task-augmented
calls, or interactive OAuth. HTTP authentication continues to use configured
headers, including environment variable references. Tool list changes are picked
up on the next CLI connection.

Configuration, server selection, environment expansion, tool names, and result
formatting live in [`mcp.py`](../src/logician/mcp.py). The model still uses
`logician mcp tools` and `logician mcp call` through its shell.

## Verification

Run `uv sync --extra dev`, then `uv run --extra dev pytest -q`.

`test_mcp_protocol.py` uses an independent stdlib wire peer and HTTP mock streams
for lifecycle, parsing, limits, cancellation, request correlation, pagination,
session expiry, and resumption behavior. The existing MCP and CLI integration
suites use the official SDK's server over real stdio and HTTP connections,
including tool errors, image results, subprocess cleanup, and interrupted calls.

Protocol references:
[transports](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports),
[lifecycle](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle),
[tools](https://modelcontextprotocol.io/specification/2025-11-25/server/tools),
[cancellation](https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/cancellation).
