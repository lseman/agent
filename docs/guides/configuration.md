---
title: Configuration
description: .logician.json, environment variables, and runtime settings.
---

# Configuration

Logician resolves configuration once at startup from user settings, trusted
project settings, and environment overrides. The resolved snapshot is passed to
the runtime; the harness and subagents do not reread files independently.

An explicit `systemPrompt` replaces the automatically built base prompt, including
its loaded instruction-file text. Omit it to use the standard coding prompt and
instruction discovery. Runtime skill, plugin, and session context may still be
appended; this option does not disable those integrations.

## Live configuration writes

Interactive `cfg://` writes require approval or an existing session grant.
Concurrent writes are processed in order, so each approval shows the value
committed by the preceding cfg write. Interruption cancels queued or uncommitted
changes; a late answer cannot apply them or grant approval for future writes.
The TUI closes the cancelled question by ID, preserving any newer prompt.
Saving a value still reports underlying project/environment precedence, even
after an earlier cfg session override.

Cfg reads use the running session’s values for live settings, including changes
made through the UI or `/auto`. Approval prompts use those same current values.
Settings that require a restart still show resolved file/environment values;
save warnings retain the underlying project/environment provenance.

Compaction toggles update both the live core policy and session-level automatic
compaction. The selected value survives rebuilding the conversation session
within the same runtime, including changes made before that session is created.
Startup compaction options are copied into runtime-owned state.

## Prompt discovery precedence

Prompt names use last-wins precedence. Global defaults load before project
ancestors, and nearer project directories override parents. At each level,
`.logician/prompts` overrides the plain `prompts` directory. When the global
prompt directory also appears as a project ancestor, it is listed once at its
local precedence position. Skill and rule directory ordering is independent.
Project prompt discovery still requires project trust.

Prompt and skill templates can include `$ARGUMENTS`. Each placeholder receives
the trimmed invocation arguments literally, preserving dollar sequences such as
`$&` and `$$`. Expansion leaves the stored template unchanged for later calls.

## Auto and guard preferences

Minimal mode disables embedded guard policies without erasing individual guard
preferences. Switching back to Auto makes those preferences relevant again.

In Auto, the Guards setting determines duplicate-call and failure-loop behavior:

| Guards setting | Duplicate-call guard | Failure-loop guard |
| --- | --- | --- |
| Auto | Individual preference; enabled by default | Individual preference; disabled by default |
| On | Enabled regardless of individual preference | Enabled regardless of individual preference |
| Off | Disabled | Disabled |

Runtime settings patches may use `guardMode` or the legacy `guardsEnabled`
boolean. If both are supplied, `on/true` and `off/false` are accepted; conflicting
values are rejected before any part of the patch is applied. Auto requires the
legacy flag to be omitted or undefined.

The individual settings describe saved preferences, not an assurance that the
policy is active in Minimal mode. Auto and guard settings apply to subsequent
submitted turns; they do not alter the policy of a turn already running.

Steering-interruption changes update the runtime-owned configuration as well as
an existing session. They can be set before the first session is created and
remain in the configuration used to construct replacement sessions.

## Question cancellation

The `ask` tool forwards its execution signal to the question handler. Cancelling
a turn or reaching a tool deadline withdraws the question and closes its matching
TUI popup. Legacy handlers that ignore the signal no longer keep the tool call
waiting; a late answer cannot become a successful tool response.

## Permission cancellation

Tool approval callbacks receive an optional abort signal. Cancelling a turn
withdraws pending approvals, closes the matching TUI popup, and prevents late
answers from installing a session grant. Core tool preparation also releases
legacy callbacks that ignore cancellation. Overlapping requests with the same
tool-call ID are denied rather than replacing an active approval.

## Todo policy

Todo results carry an explicit success or failure status. Successful views and
summaries containing failure-related task labels or notes do not trigger Auto
recovery merely because of that wording.

Rejected todo operations produce tool errors and do not reset progress-reminder
budgets. Auto inference recovery uses explicit tool outcome flags when supplied,
including explicit success, and falls back to legacy failure text only when
status is omitted. Cache hits retain this distinction. Outcome metadata remains
internal to conversation state and is not sent as an extra provider field.

Task reminder budgets reset for each prompt. During a tool loop, 12 successful
mutations without a task touch can schedule a progress reminder; another nudge
requires 12 fresh mutations, with at most two per prompt. Completion reminders
wait for material task progress before repeating and are capped at three per
prompt. Annotation-only edits do not count as task progress for that repetition.

The todo tool accepts task `details` and append-only `note` fields with `start`,
`done`, `block`, `unblock`, or `update`. The `update` operation changes annotations
without changing status; empty details clears context. Each field is limited to
4,000 characters, with up to 100 nonempty notes per task. Task views show notes.
Invalid annotations reject the entire operation without changing task state.

Each runtime owns its default todo state. Its tool, progress notifications, and
read-only policy ledger use the same live store. Selecting a different conversation
or resetting clears that runtime's tasks; selecting the same conversation preserves
them. These task lists are ephemeral and are not restored when returning to an
older conversation. Explicitly supplied custom tools retain their caller's state
ownership.

`"todoEnabled": false` omits the todo tool and its eager requirement. CLI settings
default to disabled. With `"todoEnabled": true`, todo policy can request an initial
phased plan and inject bounded reminders for unfinished work. Questions use the
current request when deciding whether to request a todo. Successful read-only
results do not advance the mutation reminder counter.

Todo policy composes with existing startup hooks and post-tool diagnostics.
Completion reminders enter steering so the current run can continue; an explicit
stop decision from an earlier hook is preserved.

## RTK command proxying

`"rtkProxyEnabled": true` asks the installed `rtk` executable to rewrite
supported bash commands before execution. Unsupported commands, a missing
executable, and rewrite failures use the original command. Changing this setting
through runtime settings also updates an existing agent session; the next
submitted turn uses the new value. The active turn keeps its starting snapshot.

## Configuration file

Put user-wide settings in `~/.logician/settings.json` and trusted project
overrides in `.logician.json`:

```json
{
  "baseUrl": "http://127.0.0.1:8080",
  "model": "auto",
  "maxTokens": 8192,
  "temperature": 0.7,
  "permissionMode": "ask",
  "permissions": {
    "allow": ["read", "grep"],
    "deny": []
  },
  "inferenceMode": "none",
  "thinkingLevel": "off",
  "verifiedStopEnabled": true,
  "compaction": {
    "enabled": true,
    "reserveTokens": 16384,
    "keepRecentTokens": 20000
  },
  "maxParallelAgents": 4,
  "mcpServers": {
    "docs": {
      "command": "docs-mcp",
      "args": []
    }
  },
  "plugins": {}
}
```

Object-valued sections are merged recursively across user and project layers,
including `permissions`, `compaction`, `lsp.serverOverrides`, MCP servers, and
truncation limits. A project override therefore does not erase unrelated user
settings in the same section. Project configuration is ignored until the
workspace is trusted.

`verifiedStopEnabled` activates the built-in deterministic stop policy. After
a file mutation, the agent must produce successful evidence from a relevant
test, typecheck, lint, check, or build command before the run can settle.

Writes made by selectors and `/settings` update only the selected field in the
user file via an atomic replacement. Starting Logician, switching sessions, or
applying a resolved setting never writes configuration.

## Server-selected models

Set `"model": "auto"` (or leave it empty) to use whichever model the endpoint
currently serves. Named endpoint entries can omit `model` entirely:

```json
{
  "model": "auto",
  "models": [
    { "name": "local", "url": "http://127.0.0.1:8080" },
    { "name": "remote", "url": "http://100.102.123.74:8080" }
  ]
}
```

Before each automatic request, Logician reads the endpoint's `/v1/models` using
the request's authentication headers. Versioned API roots and proxy prefixes are
preserved. Discovery has a bounded timeout and shares the caller's cancellation
and overall deadline. If the model changes between discovery and the chat
request, a `model_not_found` response triggers one rediscovery and retry.

Automatic selection requires exactly one distinct advertised model. Empty,
unavailable, or ambiguous model lists produce an explicit error rather than
sending a guessed name. Multi-model services and router aliases can still use
an explicit `model` field; those identifiers remain pinned and skip discovery.

Endpoint names and automatic bindings remain stable when the served model
changes. Status and terminal receipts report the discovered identifier.
SDK `getConfig()` preserves `model: "auto"` for new requests and exposes the last
resolved identifier as `resolvedModel`. Discovery does not infer context-window
limits; retain an appropriate configured context budget for the server.

## Legroom SDK mode

Legroom can compress the outbound provider payload through a persistent Python
worker, without enabling its HTTP proxy. Install `legroom` in the Python
environment used to launch Logician, then configure:

```json
{
  "legroom": {
    "mode": "sdk",
    "python": "python3",
    "args": ["-m", "legroom.sdk_worker"],
    "failOpen": true,
    "timeoutMs": 30000,
    "config": {
      "protect_recent": 2,
      "use_model_profile": true,
      "ccr_enabled": false
    }
  }
}
```

The worker starts lazily on the first provider request and exits with Logician.
Only outbound `messages` are transformed; stored session history remains
unchanged. `failOpen` defaults to `true`, returning the original messages if
the worker is unavailable, rejects a request, or exceeds `timeoutMs`.
Legroom SDK and optional memory-extension `timeoutMs` values must be integers from 1 to
2,147,483,647 milliseconds; the default is 30,000 ms. Legroom config loading ignores
values outside that contract; direct SDK and memory-extension construction reject them.

## Environment variables

Logician also loads `~/.logician/.env` at startup. Use it for secrets referenced by MCP header or process-environment placeholders; do not commit secrets to project configuration.

| Variable | Description | Default |
|---|---|---|
| `LOGICIAN_LLM_URL` | LLM API endpoint | `http://127.0.0.1:8080` |
| `LOGICIAN_MODEL` | Model name | configured model |
| `LOGICIAN_API_KEY` | Bearer token for the CLI coding provider | unset |
| `LOGICIAN_SYSTEM_PROMPT` | System prompt override | configured prompt |
| `LOGICIAN_CONTEXT_WINDOW` | Context-window token count | provider/config value |
| `LOGICIAN_HOOKS` | Enable runtime hooks (`0` disables) | config value |
| `LOGICIAN_MOUSE` | Capture mouse clicks and wheel input (`0` disables) | enabled |

Mouse clicks, wheel scrolling, and plain drag selection are enabled by default.
Drag over visible text to highlight it; releasing the mouse copies it through
the terminal's OSC 52 clipboard protocol (subject to terminal clipboard permissions).
Ctrl+C copies the current selection instead of cancelling the run. Escape,
typing, scrolling, or a click clears selection and resumes live screen updates.
A click without dragging still activates tool rows and other click targets.

To use terminal-native selection instead, launch with `LOGICIAN_MOUSE=0 logician`;
use Page Up and Page Down to scroll the transcript in that mode.

The CLI passes `LOGICIAN_API_KEY` as an `Authorization: Bearer` header. It stays
in process configuration and is excluded from settings and configuration
provenance. Supply it through your process environment or private home `.env`;
it is not a project JSON setting. SDK hosts can provide explicit headers through
`streamOptions.headers`. Optional workflows that own another endpoint also own
its authentication.

## Optional advanced reasoning

Advanced strategies run through the optional `reason` tool. See
[Plugins](./plugins.md) for the extension factory and explicit backend setup.
The coding loop does not run a pre-turn reasoning pass or inject advisory text.
`/reasoner`, its selector/footer, and runtime reasoner settings are removed.
Move old `reasoner` and `reasonerConfig` values into the extension's `strategy`
and `config` options. Old settings and `LOGICIAN_REASONER` produce migration
warnings and do not activate inference.

Model-native thinking levels remain available through `/thinking`.

## Optional persistent memory

Persistent memory is provided by the optional native extension, backed by the
standalone Memoriam SDK worker. See [Plugins](./plugins.md) for activation and
worker configuration. The extension owns `retain`, `recall`, `memory_get`,
`/memory`, and `/obs`; ordinary coding sessions do not construct a memory worker
or inject retrieved memory into provider requests.

The old top-level `memoriam` settings block is no longer accepted as activation.
Move its worker options into `createMemoryExtension` and remove the block.
Loading old settings produces migration guidance and leaves stored databases
untouched. Memory management no longer follows conversation rename or cleanup
automatically; use the extension's explicit administration commands.

## Runtime settings

View and modify settings during a session:

```text
/settings
/permissions acceptEdits
/thinking off
/mode
/thinking high
```

## Priority

Configuration is resolved in this order (highest priority first):
1. Environment variables
2. Explicit runtime selections (which persist only when the user changes them)
3. Trusted project `.logician.json`
4. User `~/.logician/settings.json`
5. Built-in defaults

Run `logician doctor --json` to inspect the selected config path, validation
warnings, and effective backend, permission, MCP, and diagnostics settings.
The report also includes a config precedence table (`config.provenance`)
attributing every key you set to the layer that supplied its value
(`global`, `project`, or `env`), which is the fastest way to find out where
a surprising value comes from. The doctor is read-only and does not connect
to the model or MCP servers.
