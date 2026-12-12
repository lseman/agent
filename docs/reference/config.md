---
title: Config Schema
description: Full configuration schema with all options.
---

# Config Schema

Configuration uses the same validated keys in user
`~/.logician/settings.json` and trusted project `.logician.json` files. Unknown
keys produce diagnostics rather than silently changing runtime behavior.

The current flat runtime keys include:

```json
{
  "baseUrl": "http://127.0.0.1:8080",
  "model": "model-id",
  "memoriam": {
    "mode": "sdk",
    "python": "/path/to/memoriam/.venv/bin/python",
    "args": ["-m", "memoriam.integration.sdk_worker"],
    "failOpen": true,
    "timeoutMs": 30000,
    "config": { "db_path": "~/.logician/memories.db" }
  },
  "reasoner": "none",
  "reasonerConfig": {},
  "thinkingLevel": "off",
  "inferenceMode": "none"
}
```

`reasoner` defaults to `none`. A selected reasoner runs before the ordinary tool-capable agent loop and its `reasonerConfig` values override that reasoner's registry defaults.

`thinkingLevel` defaults to `off`. `inferenceMode` defaults to `none`, labeled **Provider** in the UI, which omits Logician's sampling presets and lets the provider use its defaults.

`memoriam` wires the standalone [memoriam](https://github.com/lseman/memoriam) memory engine in as an out-of-process JSON-lines SDK worker (same pattern as `legroom`). Omit it or set `"mode": "off"` to run without persistent memory. `failOpen` (default `true`) keeps the agent turn alive if the worker is unreachable; `config.db_path` is the SQLite database path.

## Common settings

```json
{
  "baseUrl": "string",
  "model": "string",
  "maxTokens": "positive number",
  "temperature": "number from 0 to 2",
  "permissionMode": "plan|ask|acceptEdits|acceptAll",
  "permissions": { "allow": ["string"], "deny": ["string"] },
  "inferenceMode": "auto|none|thinking-general|thinking-coding|instruct-general|instruct-reasoning|instruct-coding|deterministic|creative|analytical",
  "thinkingLevel": "off|minimal|low|medium|high|xhigh",
  "executionProfile": "autonomous|minimal",
  "toolExecution": "parallel|sequential",
  "maxParallelTools": 8,
  "compaction": {
    "enabled": "boolean",
    "reserveTokens": "positive number",
    "keepRecentTokens": "positive number"
  },
	"legroom": {
		"mode": "off|sdk",
		"python": "python3",
		"args": ["-m", "legroom.sdk_worker"],
		"failOpen": "boolean (default true)",
		"timeoutMs": "positive number (default 30000)",
		"config": {}
	},
  "maxParallelAgents": "positive number",
  "mcpServers": {
    "name": { "command": "string", "args": ["string"], "enabled": true }
  },
  "allowedPaths": ["absolute path"],
  "allowAllPaths": "boolean",
  "lsp": { "enabled": "boolean", "timeoutMs": "positive number" },
  "truncation": {},
  "plugins": {}
}
```

## MCP protocol selection

Each `mcpServers` entry accepts `protocol: "auto" | "modern" | "legacy"`.
The default, `auto`, probes with the read-only `server/discover` request before
invoking tools. It uses the 2026-07-28 metadata-based protocol when available,
or initializes a legacy server when its response identifies legacy behavior.
Recognized modern protocol/capability/header errors are surfaced; they do not
trigger a legacy handshake. Failed tool calls are never replayed by negotiation.

```json
{
  "mcpServers": {
    "remote": {
      "url": "https://example.org/mcp",
      "protocol": "auto",
      "headers": { "Authorization": "Bearer ${MCP_TOKEN}" }
    },
    "known-legacy": {
      "command": "legacy-mcp-server",
      "protocol": "legacy",
      "timeout": 30
    }
  }
}
```

`modern` requires the implemented 2026-07-28 protocol. `legacy` skips discovery
and negotiates a handshake version. Supported handshake versions are
2025-11-25, 2025-06-18, 2025-03-26, and (stdio only) 2024-11-05. Legacy
HTTP+SSE endpoints are not supported; HTTP uses the Streamable HTTP binding.
A silent stdio discovery probe waits at most 500 ms before legacy fallback;
select `legacy` for a known old server to avoid that probe. Server setup is
bounded to four concurrent connections with deterministic tool-name allocation.

Modern HTTP requests include matching body metadata and protocol/method/name
headers. Tool schema `x-mcp-header` annotations mirror exact property values,
including nested properties, with the standard Base64 sentinel encoding when
needed. Invalid annotations exclude that tool; unrelated valid tools remain
available. Configured authentication headers are preserved, while protocol-owned
headers come from the actual request. `timeout` is the per-request deadline in
seconds (default 30); cancellation reaches pending HTTP and stdio requests.

The client advertises no optional client capabilities. It does not implement
sampling, elicitation, subscriptions, Tasks, or MCP Apps. Input-required results
are surfaced as unsupported input/continuation rather than being treated as
successful completed operations or automatically approved. This transport support
is not a claim of full protocol or extension conformance.

## Environment variable overrides

Environment overrides exist for selected deployment-sensitive settings:

| Config path | Environment variable |
|---|---|
| `baseUrl` | `LOGICIAN_LLM_URL` |
| `model` | `LOGICIAN_MODEL` |
| `systemPrompt` | `LOGICIAN_SYSTEM_PROMPT` |
| `contextWindowTokens` | `LOGICIAN_CONTEXT_WINDOW` |
| `hooks` | `LOGICIAN_HOOKS` |

Logician reads `~/.logician/.env` before resolving MCP servers. It is intended for secrets referenced as `${VARIABLE}` in MCP `headers` or `env` maps.

`LOGICIAN_API_KEY` is a separate process-only credential for the CLI coding
provider. It supplies the bearer header without adding a persisted configuration
key or provenance value. Programmatic hosts can use `streamOptions.headers`.

### Tool concurrency

`maxParallelTools` limits active calls within a parallel tool stage (default 8).
It must be a positive safe integer. `toolExecution: "sequential"` always runs
one call at a time, and tools marked sequential remain ordering barriers even
when the surrounding calls can overlap. Raise the limit for a measured I/O-heavy
workload; lower it when tool setup or local processing delays interactive input.
Results retain the model's tool-call order regardless of completion order.
