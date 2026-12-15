---
title: Embed the coding harness
description: Use the same application harness as terminal and headless clients.
---

# Embed the coding harness

`createAgent` constructs the application harness used by both the terminal and
headless entry points. The engine owns provider/tool execution; the application
owns integrations, startup, conversation control, and shutdown. Clients consume
notifications and answer interaction requests. They do not construct a second
agent loop or manage integration workers.

```typescript
import { createAgent } from "@logician/logician";

const agent = createAgent({
  baseUrl: "http://localhost:8080",
  model: "local-model",
  cwd: process.cwd(),
  interactive: false,
  hooks: {
    beforeToolCall(context, signal) {
      signal?.throwIfAborted();
      if (context.toolCall.name === "write") {
        return { content: "This client does not permit writes", isError: true };
      }
    },
  },
});

const unsubscribe = agent.events.subscribe(({ event }) => {
  if (event.type === "token") process.stdout.write(event.token);
});
const unsubscribeErrors = agent.events.onError(error => console.error(error));
try {
  await agent.init();
  await agent.sendMessage("Explain the project structure");
} finally {
  try {
    await agent.stop();
  } finally {
    unsubscribe();
    unsubscribeErrors();
  }
}
```

The example blocks the `write` tool only. It is a hook example, not a read-only
execution policy: other tools, including Bash, can mutate files. Configure
permissions and execution isolation for the policy your client requires.

## Client contracts

`ExecutionClient` describes execution, notifications, approvals, questions, and
shutdown. The headless adapter uses this interface. `SessionClient` adds
conversation restoration, switching, steering, and cancellation. `RuntimeClient`
adds interactive settings, commands, inspection, model selection, and integration
management. UI controllers take projections of these contracts for the operations
they use. `RuntimeSettingsClient` and `RuntimeInspectionClient` can be used alone.

Interactive clients can replay retained notifications with
`agent.events.subscribe(callback, { replay: { afterId: cursor }, onReplayGap })`,
read `agent.events.snapshot(query)`, and retain `agent.events.latestSequence`.
A replay gap means the client must resynchronize from current state. These are
read-only event operations; the client does not manage the event journal.

These contracts live in `packages/logician/src/application/client.ts` and do not
reference the concrete runtime class. `createAgent` returns `RuntimeClient`;
`AgentRuntime` remains exported for existing callers. This is an in-process
interface, not a network transport or RPC server.

## Supply a provider

Provider implementations are in-process dependencies, separate from runtime
settings. The default remains OpenAI-compatible HTTP. To inject an implementation:

```typescript
import { createAgent } from "@logician/logician";
import { createLLMBackend } from "@logician/logician/engine";

const baseUrl = "http://localhost:8080";
const model = "local-model";
const backend = createLLMBackend({ baseUrl, model });
const agent = createAgent({ baseUrl, model, interactive: false }, { backend });
try {
  await agent.sendMessage("Explain this repository");
} finally {
  await agent.stop();
}
```

A custom implementation satisfies `LLMBackend`: `model`, `generate`, `withModel`,
and `remote`. Implement `withEndpoint` when it supports endpoint switching.
Cloning methods must return a backend bound to the requested model/endpoint;
`withModel` alone does not change transport addresses. Remote compaction only
needs to work when that strategy is selected.

Injected backends remain owned by the caller; stopping an agent does not dispose
them. Settings flow through run configuration and request options. Runtime
settings do not mutate provider defaults, so an immutable backend can be shared.
The configured model is bound when a lazy conversation session is constructed.
Provider construction must succeed before a live model change is published.

## Lifecycle

- Construction does not load extensions or connect MCP. Subscribe before startup.
- `init()` and first submission join the same `RuntimeLifecycle` initialization.
  Explicit initialization is optional. Extension and plugin startup finish before
  admission; unrelated MCP discovery runs in the background.
- Concurrent submissions retain the existing queue/steering behavior. `cancel()`
  cancels admitted work and propagates cancellation to cooperative hooks. A fresh
  submission can run afterward.
- Reset/reload invalidate older initialization and serialize their owned mutations.
  Initialization waits for their completion. Session switching is blocked while a
  transition is active. A cancelled or invalidated caller cannot admit a late message.
- **Migration:** `reset()` now returns `Promise<void>`. Use `await agent.reset()`
  before restoring history or submitting new work. Old session-end hooks finish
  before reset clears conversation identity. Failed transitions reject; an explicit
  reset or reload can recover instead of admitting work into partially replaced state.
- `stop()` synchronously closes work admission, shares one shutdown promise,
  drains active work, ends plugin sessions, awaits native extension shutdown,
  and attempts every resource cleanup. Native shutdown handlers run before unload.
  Cleanup failures propagate, with multiple failures collected in an AggregateError.
  Keep error subscriptions until shutdown completes if shutdown diagnostics matter.

## Native interception

Pass `hooks: AgentHooks` to `createAgent`. The existing engine hook bus composes
these hooks after application hooks; engine safeguards, native extension hooks,
and compatibility adapters keep their existing ordering. A prior blocking
`beforeToolCall` result short-circuits later handlers. Startup prompt replacements survive unchanged config refreshes within the run;
an explicit host prompt change still takes effect on refresh. Argument rewrites thread
forward; after-tool patches accumulate. Hook output can change what the model
sees without changing tool execution evidence.

Hooks cover agent start, provider requests/payloads/responses, tool calls,
compaction, and next-turn control. This run lifecycle is distinct from integration
startup/shutdown, which remains owned by `RuntimeLifecycle` and the extension and
plugin lifecycles. Hook interception does not replace worker cleanup.

For multiple host handlers, use `HookBus` from `@logician/logician/hooks`, register
handlers, and pass `bus.toHooks()`. Its unsubscribe functions remove host handlers
for subsequent invocations. Configure its `onError` callback, handler deadlines,
and failure policy when using it directly. Hooks passed directly through agent
options report failures through runtime diagnostics and continue by default.
Cancellation reaches handler signals; the harness discards late decisions and settles the cancelled run.
Deadlines bound waiting; in-process hooks must honor their AbortSignal to stop
underlying work.

See [Hooks](./hooks.md) for compatibility adapters, reducers, and diagnostics.
