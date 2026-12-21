# Connections, context modes, and request retry

These features use Logician's existing OpenAI-compatible Chat Completions client.
They do not add provider-native Responses or Anthropic APIs.

## Named connections

Save a connection without activating it or contacting a model:

```bash
logician connection add "Local Qwen" \
  --model MODEL_ID --base-url http://localhost:8080/v1 \
  --context-window 32768
logician connection add Remote \
  --model MODEL_ID --base-url https://service.example/v1 \
  --api-key-env REMOTE_API_KEY --effort low
logician connection list
logician connection default "Local Qwen"
```

`add` and `save` are aliases. Saving an existing name updates the supplied fields
and preserves other profile settings. Changing the URL drops the old credential
binding unless you supply `--api-key-env` again. `--clear-context-window` removes a saved
limit so initialization can discover the served limit. Credentials stay in the
named environment variable; connection settings and session snapshots contain
only its name. URLs with embedded credentials, queries, or fragments are rejected
for named connections.

Only `https://api.openai.com/v1` implicitly uses `OPENAI_API_KEY`. For a custom
service, explicitly name its credential variable alongside the base URL.
An endpoint override drops the previous binding. Without a key, requests omit
the Authorization header. Older session snapshots cannot distinguish an implicit
`OPENAI_API_KEY` from a deliberate choice. To restore authentication on a custom
service in that case, save a named connection with `--api-key-env` and use
`logician --resume ID --connection NAME`. Existing explicit settings in config.json
still apply to new sessions.

Use `logician connection --config PATH ...` to manage a specific settings file.
Use `default --flat` to return to legacy top-level model/endpoint settings. Remove
an inactive profile with `logician connection remove NAME`; choose another default
first if it is active. Removing or editing a profile does not change older sessions.

Start with a specific connection or switch an idle interactive session:

```bash
logician --connection "Local Qwen"
```

```text
/connection
/connection Remote
/status
```

The slash command changes the current session only. `connection default` changes
new-session defaults. A session saves its model, endpoint, credential variable,
effort, and optional context limit, and retains that snapshot on resume and fork.
Credentials are resolved from the environment again on resume. Existing sessions
without this metadata acquire a snapshot when first opened with this version.

`--connection NAME` deliberately replaces a resumed session's connection. Explicit
`--model`, `--base-url`, `--effort`, and `--context-window` flags override fields for
that session. A named connection does not inherit `LOGICIAN_MODEL` or
`OPENAI_BASE_URL`, which could silently route its credentials elsewhere; flat
settings retain their previous CLI/environment/config precedence for new sessions.
Resumed sessions prefer their saved snapshot; use explicit CLI flags to override it.

On a named connection, `/model` and `/effort` save the session's choice. They also
update its registered defaults when that connection is the active new-session
default. An older session on a different or deleted connection cannot overwrite
the current default. Theme and other global preferences retain their existing scope.

A replacement provider is initialized before switching. Initialization failures
keep the previous provider, session, and connection metadata. Metadata discovery
is not an inference test; a model or credential may still be rejected on the first
actual request. Connection changes wait until active work has finished.

The equivalent config representation is:

```json
{
  "connections": {
    "Local Qwen": {
      "model": "MODEL_ID",
      "base_url": "http://localhost:8080/v1",
      "context_window": 32768
    }
  },
  "active_connection": "Local Qwen"
}
```

## Context modes

```text
/context-mode
/context-mode auto
/context-mode model
/context-mode manual
```

| Mode | Behavior |
| --- | --- |
| `auto` | Existing automatic compaction at the prompt budget, plus overflow recovery. |
| `model` | Let the model edit its context. Summarize as a last resort when a request would exceed the local prompt budget or the service reports context overflow. |
| `manual` | Never compact automatically, including on overflow. Preserve context and explain how to shorten it or use `/compact`. |

The existing prompt budget reserves 20% of a known context window for output and
estimation error. Model-managed recovery therefore uses this request budget,
not 100% of the advertised window. When no window is known, a service overflow
can trigger one best-effort recovery attempt. A single oversized latest message
or an unreducible recent exchange can still require manual editing.

Overflow recovery uses text summaries. Normal `auto` compaction keeps the selected
summary/experimental SnapCompact strategy. One overflow recovery attempt may
require several bounded summarization calls; it is not an unbounded retry loop.
Recent tool calls stay paired with their results. A rejected automatic summary
restores the prior active context and stops rather than repeatedly summarizing.
Durable history is preserved.

The slash command saves the mode for this session and new sessions. Other existing
sessions retain their saved mode. Use `--context-mode auto|model|manual` for an
explicit CLI override, including on resume. `context_mode` can also be set in
`config.json`. Without it (or with `context_mode: null`), legacy `auto_compact: true` maps to `auto` and `false`
maps to `manual`. The current default remains automatic summaries.

`/context` still opens the editable context file. `/compact`, `/compact summary`,
and `/compact snapcompact` remain explicit actions in every mode. Change the mode
while idle; queued mode changes do not alter an in-flight model request.

The coding evaluator accepts `--context-mode` and records it alongside effective
settings. Compare policies on matching tasks, model, endpoint, seed, and budgets;
no claim of improved model task quality follows from the offline tests alone.

## Deliberate retry

After a main model request fails, Logician saves a retry marker and offers:

```text
/retry
```

The action starts another request from the last committed conversation boundary.
It does not append the user prompt again, restore files, or automatically execute
old tool calls. Completed tool results remain in context. For example, if a command
already changed a file and the following model request loses its connection,
retry sends that command's saved result to the model instead of running it again.
The model can still choose new commands in its next successful response.

Unfinished streamed text is discarded from the interactive display. Completed
conversation blocks, tool groups, and unsent drafts remain. Headless text already
written to stdout cannot be withdrawn.

Retry state survives a restart:

```bash
logician --resume SESSION_ID --retry
logician -c --retry --jsonl
```

A retry requires a saved session and no new prompt. It uses that session's saved
connection and context mode unless explicitly overridden. For example, after a
context-budget failure, manually compact or edit context, then retry the request.
Sending a new user message invalidates the previous retry marker.

Retry is offered for failures at model-request boundaries. Cancellation while a
tool batch is running can leave uncertain, partially completed side effects, so
that state is not automatically retryable. Inspect the files and send a follow-up
instead. Successful final replies and turn-limit exhaustion are not failed model
requests. Each retry has its own task checkpoint; previous file changes and their
older undo checkpoints remain intact.

A completed stream containing only reasoning or whitespace and no tool calls
leaves the request available for retry. Tool-only responses remain valid.
