---
title: Plugins & Hooks
description: Lifecycle hooks, plugin architecture, and extensibility.
---

# Plugins & Hooks

Logician supports native extension factories and configured compatibility hooks.
Use [Hooks](./hooks.md) for tool interception, configuration, failure policies,
and fixture tests. Use [Embedding](./embedding.md) to drive the shared harness
from your own client.

## Hook lifecycle

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> BeforeLLM: User submits
    BeforeLLM --> BuildingPrompt: Hook runs
    BuildingPrompt --> LLMRequest: Prompt ready
    LLMRequest --> AfterLLM: Response received
    AfterLLM --> ToolExecution: Tool calls found
    ToolExecution --> BeforeTool: Hook runs
    BeforeTool --> ToolRunning: Execute
    ToolRunning --> AfterTool: Result ready
    AfterTool --> ParseResponse: Process result
    ParseResponse --> Idle: Done
    ParseResponse --> BeforeLLM: More steps
```

## Available hooks

| Hook | When it runs | Key parameters |
|---|---|---|
| `beforeAgentStart` | Before agent starts | `{ prompt, systemPrompt, messages }` |
| `transformContext` | During context assembly | `{ messages }` |
| `beforeProviderRequest` | Before LLM request | `{ model, sessionId, streamOptions }` |
| `beforeProviderPayload` | Before request payload | `{ model, payload }` |
| `afterProviderResponse` | After LLM response | `{ model, content, toolCallCount, stopReason }` |
| `beforeToolCall` | Before tool executes | `{ toolCall, args, iteration }` |
| `afterToolCall` | After tool completes | `{ toolCall, result, isError, iteration }` |
| `prepareNextTurn` | Before next turn | `{ messages, iteration, hadToolCalls }` |
| `shouldStopAfterTurn` | After each turn | `{ messages, iteration, hadToolCalls }` |
| `getToolChoice` | Before provider tool selection | `{ messages, iteration, availableTools }` |
| `beforeCompact` | Before compaction | `{ messages, tokensBefore, reason }` |
| `getSteeringMessages` | Building steering | `{ messages, iteration }` |
| `getFollowUpMessages` | Building follow-up | `{ messages, iteration, assistantText }` |

## Writing an extension

An extension is a `.ts`/`.js` module with a default export: a function that
receives an `ExtensionAPI` and wires up event subscriptions, tools, or slash
commands:

```typescript
// my-extension.ts
import type { ExtensionAPI } from '@logician/logician/hooks'

export default (api: ExtensionAPI) => {
  api.on('tool_call', event => {
    if (event.toolName === 'write') {
      return { block: true, reason: 'Write disabled by this extension' }
    }
    return undefined
  }, { id: 'write-policy', timeoutMs: 2000, failurePolicy: 'block' })
}
```

`api.on()` uses native extension event names. `tool_call` can rewrite or block;
`tool_result` can patch the model-facing result. Execution notifications
(`tool_execution_start`, `tool_execution_update`, `tool_execution_end`) are
passive observations. Their return values do not control tool execution.

The camelCase hook names above belong to `AgentHooks`, supplied by an embedded
host or composed with `HookBus`. They are not names to pass to `api.on()`.
See the [Hook API](../reference/hooks.md) for host composition and the
[Hooks guide](./hooks.md) for native event schemas and compatibility limits.

## Loading extensions

Put an extension file in one of the directories listed below. Package imports
in these examples must resolve from that file. When running a source checkout
against another project, replace the optional package import with its absolute
source path:

| Package entry | Source entry under your Logician checkout |
| --- | --- |
| `@logician/logician/optional/completion` | `packages/logician/src/features/eval/extension.ts` |
| `@logician/logician/optional/autoresearch` | `packages/logician/src/features/autoresearch/extension.ts` |
| `@logician/logician/optional/eoh` | `packages/logician/src/features/eoh/extension.ts` |
| `@logician/logician/optional/reasoning` | `packages/logician/src/features/reasoning/extension.ts` |
| `@logician/logician/optional/memory` | `packages/logician/src/features/memoriam/extension.ts` |
| `@logician/logician/optional/rag` | `packages/logician/src/features/rag/extension.ts` |

For example, retrieval can use
`export { default } from '/absolute/path/to/logician/packages/logician/src/features/rag/extension.ts'`.
Project extensions run only in trusted projects. These entries are workspace
exports; standalone installation or published extension packages are not provided.

Separate model experiments are optional:

```typescript
import { createCompletionExtension } from '@logician/logician/optional/completion'

export default createCompletionExtension({
  cwd: process.cwd(),
  baseUrl: 'http://127.0.0.1:8080',
  model: 'experiment-model',
})
```

This registers `completion` and `wait` with their own lazy JavaScript kernel.
The endpoint, model, and optional chat template belong to this extension and do
not follow the coding session's model selector. Calls are separate from the
coding session's token accounting. Changing conversation discards pending handles
and kernel state. Unload closes admission and requests kernel shutdown; the
synchronous extension cleanup does not await process exit. Cleanup failures are
published on the `completion_cleanup_error` extension event channel. The default
coding tools retain `eval` and `workpool`, but omit `completion` and `wait`.

Measured experiment workflows are available as an optional extension:

```typescript
import { createAutoresearchExtension } from '@logician/logician/optional/autoresearch'

export default createAutoresearchExtension({ cwd: process.cwd() })
```

This owns `init_experiment`, `run_experiment`, `log_experiment`, and
`/autoresearch` for the configured workspace. Activation restores its saved
experiment state. A goal submitted through `/autoresearch` becomes an explicit
agent prompt; `off`, `clear`, and `export` return command output. The default
TUI has no experiment session, research widget, dashboard overlay, or Ctrl+A
research shortcut. Use `/autoresearch export` for the standalone HTML dashboard.
Stopping a tool call or unloading the extension cancels active benchmark/checks
process groups, with SIGKILL escalation after one second. Other operations such
as Git commits, hooks, and dashboard export retain their own existing deadlines.

Heuristic evolution is optional and uses an explicitly configured endpoint:

```typescript
import { createHeuristicEvolutionExtension } from '@logician/logician/optional/eoh'

export default createHeuristicEvolutionExtension({
  baseUrl: 'http://127.0.0.1:8080',
  model: 'your-model',
})
```

This registers `/eoh` for file-based Python heuristic evolution. Use `/eoh` for
usage, `/eoh status` for progress, and `/eoh stop` to request a stop. It does not
follow the coding session's model selector. The extension owns controllers per
workspace. Unload closes admission and prevents late progress from changing
files; evaluation and inference already in flight retain their engine deadlines
and stop checks rather than becoming awaited extension shutdown.

Advanced reasoning can be exposed as an explicit tool using a dedicated backend:

```typescript
import { OpenAIBackend } from '@logician/logician/engine'
import { createReasoningExtension } from '@logician/logician/optional/reasoning'

export default createReasoningExtension({
  backend: new OpenAIBackend({ baseUrl: 'http://127.0.0.1:8080', model: 'your-model' }),
  strategy: 'reflexion',
  config: { maxTrials: 3, maxTokens: 2048 },
})
```

This registers `reason` and makes no inference requests on load. Each call
selects a strategy and returns advisory output as a tool result. The backend
and its model are configured by the extension; they do not follow the session's
model selector. Strategy inference runs inside tool execution and does not
inherit the session's model token accounting. Cancellation reaches the backend.
The built-in pre-turn pass and `/reasoner` controls are removed. Move old
`reasoner`/`reasonerConfig` values to this factory's `strategy`/`config` options;
remove `LOGICIAN_REASONER`. Native model thinking is configured separately.

Persistent memory also has an explicit-tool extension. In an extension file,
configure the installed Memoriam worker:

```typescript
import { createMemoryExtension } from '@logician/logician/optional/memory'

export default createMemoryExtension({
  python: '/path/to/python-with-memoriam',
  config: { db_path: '~/.logician/memories.db' },
})
```

It provides `retain`, `recall`, and `memory_get`, plus `/memory` and `/obs`
administration commands. These commands appear only when the extension is
loaded; the default coding command catalog does not include them. Retrieval is
classified as read-only for tool permissions; `retain` remains mutating. Explicit
deny rules still take precedence. Retrieval is
explicit through tools or administration commands. `recall` uses a fixed
4,000-token retrieval budget; memory is not
automatically added to each provider request. The worker starts on first valid
use and closes when the extension unloads. Invalid input does not start it.
Pre-canceled calls do not start it either. Canceling an active memory call
retires the shared worker generation, rejecting its other pending calls as well;
a later valid call can start a fresh worker. Unload disables further tool and
administration calls. Cancellation does not roll back completed writes, and
worker close requests termination without awaiting process exit.
Memory settings and worker ownership belong to this extension. The coding
runtime has no memory SDK setting, worker, footer indicator, or automatic
retrieval hook. Remove any old `memoriam` block from runtime settings and move
its Python, arguments, timeout, and database configuration into the extension
factory above. Existing blocks produce a migration warning and cannot activate
memory. Removing
the extension does not delete stored memories.

Document retrieval is optional. To enable its four RAG tools, create a TypeScript
extension file under `.logician/extensions/` in a trusted project (or put the
file in your user extensions directory):

```typescript
export { default } from '@logician/logician/optional/rag'
```

The module must be resolvable from that file. For a source checkout, an absolute
path to `packages/logician/src/features/rag/extension.ts` also works. The extension
registers `rag_ingest`, `rag_search`, `rag_list`, and `rag_delete`; the retrieval
engine and embedding model load only when a tool needs them. First use may
download the configured embedding model. Remove the file and restart to disable
the extension. Existing indexed documents remain on disk.

`rag_search` and `rag_list` preserve their read-only tool classification;
ingestion and deletion remain mutating operations under the permission policy.
Pre-canceled calls do not initialize the engine. The underlying pipeline has no
interrupt API: an active operation may finish after cancellation, but the adapter
rejects its canceled result. Cancellation does not roll back completed ingestion.

Extensions are discovered from `.ts`/`.js`/`.mjs` files in these
directories, in order:

- `~/.local/share/logician/extensions/` (or `$XDG_DATA_HOME/logician/extensions/`) — user-level
- `.logician/extensions/` in the project root — project-level

Each file's default factory is invoked once with its `ExtensionAPI`; async
factories are awaited. Failed activation removes its tools, commands, lifecycle
handlers, and message-bus subscriptions, and invokes its optional cleanup.
Unload runs every extension's synchronous cleanup even when one throws, then
reports cleanup errors. Cleanup does not await background work started by an
extension. `.gitignore`/`.ignore` rules inside the extensions directory
are respected when discovering files.

Native tool and command references also check their activation lifetime before
execution. References retained after unload cannot start work, even after a new
activation loads. Pre-canceled tool calls reject before reaching extension code.
Operations already running still depend on the extension's own cancellation and
cleanup behavior.

`ctx.ui.notify(message, type)` publishes an `Extension` notice through the runtime
event stream, including for command and lifecycle callbacks. Types are `info`,
`warning`, and `error`; notifications from an unloaded activation are ignored.
Factory, lifecycle-handler, and message-handler failures use the same error
notice stream when a host is attached. Standalone runners without a notification
host retain stderr diagnostics. A failed handler does not prevent later handlers
from running.
Confirmation, text-input, and selector primitives still use headless defaults
(`false` or `undefined`); this notification seam does not provide interactive dialogs.

Use `/reload` after adding, removing, or editing an extension entry file. Entry
source changes are loaded again, including configuration changes in factory
wrappers. Imported helper modules keep the runtime's module cache; restart after
changing those. Distinct entry revisions may remain in the ESM module cache;
reload does not promise a bound on module-cache memory.
