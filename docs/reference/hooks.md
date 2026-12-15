---
title: Hook API
description: Registration, composition, deadlines, and failures for native hooks.
---

# Hook API

Use `AgentHooks` in an embedded harness or `ExtensionAPI` in a loaded extension.
Both reach the same execution machinery. They have different event names and
registration lifetimes; see [Hooks](../guides/hooks.md) for extension factories
and configured command hooks, or [Embedding](../guides/embedding.md) for clients.

## Typed tool hooks

`api.beforeTool(name, handler, options?)` and `api.afterTool(name, handler, options?)`
register handlers on `tool_call` and `tool_result` respectively. The runner
matches the exact name before it invokes a handler. Matching handlers share
registration order with `api.on` and return an unsubscribe function at
registration. Both accept `id`, `timeoutMs` and `failurePolicy`.

The callback receives `(input, ctx, event)`. The first argument uses the
read-only input type from `ToolHookInputs` exported by `@logician/logician/hooks`.

| Tool | Input fields |
| --- | --- |
| `bash` | `command` or batch `commands`, optional timeout, mode and execution options |
| `read` | `path`, optional `offset` and `limit` |
| `write` | `path`, `content`, optional `append` |
| `edit` | `path`, optional `edits` or hashline `input` |

Return `ToolCallDecision` before execution or `ToolResultPatch` afterwards.
Return `undefined` to abstain. For argument changes return a complete
`{ args }` replacement. Static types do not validate hand-written fixtures or
other handlers’ rewrites. For tools outside this map, use the generic events
below and narrow the input fields you read.

## Native extension events

Register `api.on(eventName, (event, ctx) => { … })` in the default export of
a TypeScript factory. The second argument exposes extension services and
cancellation. Read event-specific data from the first argument.

| Event | Read from `event` | Return |
| --- | --- | --- |
| `tool_call` | `toolName`, `toolCallId`, `input` | `{ args }` replaces arguments. `{ block: true, reason }` denies execution. `{ content, isError }` supplies a result. |
| `tool_result` | The same tool fields plus `content` and `isError` | Patch `content`, `isError`, or `terminate`. |
| `before_agent_start` | `context.prompt`, `context.systemPrompt`, `context.messages` | Return only new `messages` and optionally a replacement `systemPrompt`. |
| `context` | `context.messages`, `context.iteration` | Return the full replacement `messages` array for this request. The hook can run again after compaction. |
| `before_provider_request` | `context.model`, `context.iteration`, `context.streamOptions` | Patch options such as `headers`, `metadata`, `timeoutMs`, and `maxRetries`. |

Return `undefined` to leave the decision unchanged. Tool inputs are
`Record<string, unknown>`. Check field types before calling string or array
methods. A registration's `timeoutMs` bounds the handler itself. A
`timeoutMs` returned from `before_provider_request` changes the provider deadline.

Use `logician hooks example context` for a complete factory and add
`--fixture` for the corresponding JSON. See the [fixture walkthrough](../guides/hooks.md#try-a-hook-without-starting-a-session)
for testing and activation.

## Register a host hook

```typescript
import { createAgent } from '@logician/logician'
import { HookBus } from '@logician/logician/hooks'

const bus = new HookBus({
  onError(error, event, source) {
    console.error(`${source}: ${event}: ${error.message}`)
  },
})
const remove = bus.on('beforeToolCall', (context, signal) => {
  signal?.throwIfAborted()
  if (context.toolCall.name === 'write') {
    return { content: 'Write blocked by host policy', isError: true }
  }
  return undefined
}, { id: 'host-write-policy', timeoutMs: 2000, failurePolicy: 'block' })

const agent = createAgent({
  baseUrl: 'http://127.0.0.1:8080',
  model: 'local',
  interactive: false,
  hooks: bus.toHooks(),
})
try {
  await agent.sendMessage('Inspect this repository')
} finally {
  await agent.stop()
  remove()
}
```

This blocks the named tool only. Other tools retain their own permissions.

`bus.on(event, handler, registration?)` registers one handler. `bus.register(hooks,
registration?)` registers a bundle. Both return an idempotent unsubscribe function.
Each invocation snapshots registration order. Newly added handlers wait until the
next invocation; entries removed before their turn are skipped. Removing a running
handler does not cancel its ongoing work.

Bundles install atomically: a failed registration removes handlers installed by
that attempt and preserves existing registrations. Register before invoking a
hook; unsubscribe affects subsequent invocations.

## Registration options

| Option | Meaning |
| --- | --- |
| `id` | Unique within this bus. Anonymous registrations get generated IDs. Bundle IDs become `id:event`. |
| `source` | Attribution passed to `onError`. |
| `timeoutMs` | Per-handler deadline in milliseconds. Omit or use `0` for no bus deadline. |
| `failurePolicy` | `continue` (default) or `block`. |

Handlers run in registration order. There is no priority setting.

`HookBus` accepts `onError(error, event, source?)` and
`onPolicyEvaluation(evaluation)`. There is no bus-wide timeout or error-mode
option. Loaded native **extension** handlers separately default to a 30-second
deadline; that default does not apply to a directly constructed `HookBus`.

## Composition

Handlers may return synchronously or asynchronously. Their second argument is a
scoped `AbortSignal`. Context and result types are exported through `AgentHooks`
from `@logician/logician/hooks`; [Hook System](../architecture/hooks.md) describes
the execution sequence.

| Hook | Result and composition |
| --- | --- |
| `beforeAgentStart` | Append returned `messages`; thread `systemPrompt` replacements to later handlers. Return additions, not the input history. |
| `beforeToolCall` | Thread replacement `args`. First defined `content` short-circuits execution, including an empty string. `isError` alone does not block. |
| `afterToolCall` | Thread `content` and `isError` patches. Once `terminate` is true it remains true. |
| `prepareNextTurn` | Thread replacement canonical `messages`; retain `compacted: true` once set. |
| `transformContext` | Thread request-context `messages`; does not by itself replace canonical history. |
| `beforeProviderRequest` | Merge `headers` and `metadata`; last defined scalar overrides win. Each handler receives the original request context. |
| `beforeProviderPayload` | Thread replacement `payload`. |
| `afterProviderResponse` | Await each handler; no decision result. |
| `getToolChoice` | Last defined directive wins. |
| `getSteeringMessages` / `getFollowUpMessages` | Concatenate returned messages; later handlers see earlier additions. |
| `shouldStopAfterTurn` | First `true` wins. |
| `beforeCompact` | First `cancel: true` stops compaction; otherwise last defined summary wins. |

In `createAgent`, engine safeguards precede native tool-interception extensions,
then compatibility hooks, then application/host hooks. A prior pre-tool block
prevents later pre-tool handlers from running. Native `before_agent_start`
extension contributions are assembled earlier, when the session snapshots the
prompt. Integration startup/shutdown has its own lifecycle.

A startup prompt replacement lasts through unchanged configuration refreshes in
that run. An explicit host system-prompt change takes effect at the next refresh.
The next user prompt assembles its context again; the override does not mutate
host configuration. Direct `runAgentLoop` callers control their own refresh
patches: supplying `systemPrompt` explicitly replaces the run prompt.

## Failures and cancellation

`continue` reports a failed or timed-out handler through `onError` and skips its
result. `block` turns a pre-tool failure into an error replacement result; for
other hooks it throws `HookPolicyError`. Configure `onError` on a bus you create;
`createAgent({ hooks })` reports failures from directly supplied hooks through
runtime diagnostics.

Parent cancellation reaches handler signals and discards late decisions. The bus
settles cancelled hook waits without treating them as ordinary handler failures;
the enclosing harness settles the cancelled run. A deadline stops waiting, not
arbitrary JavaScript: handlers must use the signal to stop their I/O.

## Policy bundles and observation

`registerPolicy({ id, description, kind, hooks, timeoutMs?, failurePolicy?,
enabled? })` groups related hooks. `kind` is `deterministic`, `prompt`, or `agent`;
it labels the policy and does not invoke a model. Disabled policies install
nothing. Registration is atomic, and the returned function removes the bundle.

`onPolicyEvaluation` receives `policyId`, `kind`, `event`, `durationMs`, and
`status` (`completed`, `failed`, or `timed_out`). It does not include the decision
payload.

Use `agent.events.subscribe(...)` for passive runtime observation. `HookBus` has
no `observe()` method. Observation callbacks cannot block tools or rewrite results.
