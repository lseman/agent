---
title: API Reference
description: Public API for the Logician agent.
---

# API Reference

Programmatic access to Logician's agent capabilities.

## Entry points

### TUI (interactive)

The `logician` CLI launches the terminal client. From a source checkout,
run `bun start`; it reads its config from `.logician.json`
(searched upward from `cwd`), falling back to `~/.logician/settings.json`
(see [Config Schema](/reference/config)):

```sh
bun packages/logician/src/cli/index.ts
```

### Memory MCP server

`memoriam` ships its own stdio MCP server (`ecosystem/memoriam`,
`memoriam.mcp.server`) that exposes memory search, capture, and consolidation
to any MCP client, independent of the TUI or headless bridge. The database
path defaults to `~/.logician/memories.db` and can be overridden with the
`MEMORIAM_DB_PATH` environment variable.

```sh
ecosystem/memoriam/.venv/bin/python -m memoriam.mcp.server
```

See [ecosystem/memoriam/README.md](https://github.com/lseman/memoriam) for the
full tool list and MCP client configuration.

### Headless (programmatic)

`createAgent` from `@logician/logician` constructs the same harness used by
the terminal and headless CLI. It returns `RuntimeClient`; a headless adapter
only needs its `ExecutionClient` subset.

```typescript
import { createAgent } from '@logician/logician'

const agent = createAgent({
  baseUrl: 'http://127.0.0.1:8080',
  model: 'local',
  cwd: process.cwd(),
  permissions: { mode: 'acceptEdits' },
  interactive: false,
})
const unsubscribe = agent.events.subscribe(({ event }) => {
  if (event.type === 'token') process.stdout.write(event.token)
})
const unsubscribeErrors = agent.events.onError(error => console.error(error))
try {
  await agent.sendMessage('fix the auth bug')
} finally {
  try { await agent.stop() }
  finally { unsubscribe(); unsubscribeErrors() }
}
```

Provider implementations can be supplied through
`createAgent(options, { backend })` as `RuntimeDependencies`. The runtime consumes
`LLMBackend`; it does not require an OpenAI implementation or provider setters.
`reset()` is asynchronous: await it before replacing history or submitting work.

Subscribe before startup. `init()` is optional: first submission joins the same
initialization. Call `stop()` in `finally`. The [embedding guide](../guides/embedding.md)
describes lifecycle ordering and cancellation. `AgentRuntime` remains exported
for existing callers; its extra implementation operations are not required by clients.

For unattended use, set `interactive: false`. A tool that requires approval is
denied with a notice rather than waiting for a UI that cannot respond; a question
is dismissed. Explicit permission rules and modes still control permitted work.
This option does not grant extra authority.

Additional tool schemas can be deferred by setting `deferred: true` on a `Tool`.
MCP tools defer by default; `deferred: false` explicitly opts a tool into eager
visibility. All targets remain registered for execution and permission checks.
Use `search_tools({ query: "github issues", limit: 5 })` to discover them.

## Event stream

```typescript
type ProtocolCallback = (notification: AgentProtocolNotification) => void
type ErrorCallback = (err: Error) => void
```

`RuntimeEvent` is a discriminated union keyed on `type`, exported from
`@logician/logician/engine/events`; `AgentProtocolNotification` is exported from
`@logician/logician/engine/protocol`. Subscribe through `agent.events` to receive an
ordered envelope containing `protocolVersion`, `sequence`, `timestamp`,
optional `correlation`, and `event`. Correlation identifies the session, run,
turn, and tool call when available and is preserved during replay. Event
families include:

```typescript
type RuntimeEventType =
  | 'turn_start' | 'turn_end'
  | 'token' | 'thinking_token'
  | 'message_update' | 'agent_iteration_start'
  | 'tool_call_start' | 'tool_call_update' | 'tool_call_id_update'
  | 'tool_execution_start' | 'tool_execution_update' | 'tool_execution_end'
  | 'phase' | 'runtime_status' | 'context_update' | 'compaction'
  | 'queue_update' | 'repair_nudge'
  | 'question_request' | 'permission_request'
  | 'agent_retry_start' | 'agent_retry_end' | 'agent_error' | 'diagnostic'
  | 'model_select' | 'todos' | 'steered' | 'notice' | 'memory_update'
  | 'subagent_chunk' | 'subagent_lifecycle'
```

Each variant has its own payload shape (see
`packages/logician/src/engine/contracts/events.ts` for the full interfaces).
Most core events pass through `mapAgentEvent()`; bridge-owned features also
emit UI-facing events such as `todos`, `steered`, `notice`, and
`memory_update`. The [headless JSONL stream](/tutorials/headless) is a separate,
smaller versioned contract.

The event bus retains a bounded history for reconnecting or late clients:

```typescript
agent.events.subscribe(handleNotification, {
  replay: { afterId: lastSeenSequence },
  onReplayGap: gap => resynchronizeFromSnapshot(gap),
})

const recent = agent.events.snapshot({ types: ['notice', 'agent_error'] })
const cursor = agent.events.latestSequence
```

Replay cursors are protocol sequence numbers. History is bounded; clients do not
clear the shared event journal. `onReplayGap` reports the exact missing sequence range when
a reconnect cursor predates retained history. Configure retention with
`eventStream: { historyCapacity: 2_000 }` in `AgentBridgeOptions`.

## Configuration

`createAgent` takes an `AgentBridgeOptions` object directly (as shown
above); the TUI CLI instead reads `.logician.json` (or the global
`~/.logician/settings.json` fallback) and maps it onto the same options via
`LogicianTuiConfig`. See [Config Schema](/reference/config) for the full
on-disk shape, including `permissionMode`, MCP, memory, and safeguard
options.
