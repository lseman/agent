---
title: Hook System
description: Lifecycle hooks — when they fire, what they receive, and how to use them.
---

# Hook System

## Passive observers

Runtime event subscribers, transcript-change listeners, goal-state observers,
and task-progress listeners report state without returning
execution decisions. They share notifyObserver in
`packages/logician/src/engine/lifecycle/observers.ts`: synchronous exceptions and async
rejections are isolated, while callback invocation remains synchronous and is
not awaited. An observer still owns its own ongoing work and cancellation.
Active hooks below retain their documented decision and error contracts.
An optional error sink preserves owner-specific diagnostics; its own failures
are isolated too. Task-store listeners retain their existing error log while
async rejection cannot undo a committed mutation or stop later listeners.

Native extension activation runs `session_start` after factory loading. Stop and
reload await `session_shutdown` before synchronous unload. The extension registry
owns these events; they are separate from provider/tool turns and from configured
plugin `SessionStart`/`SessionEnd`. See [Hooks](../guides/hooks.md) for lifecycle
ordering and partial-startup cleanup.

## Lifecycle hooks

The hook system provides lifecycle callbacks at key points in the agent loop. Hooks are registered on the `HookBus` and can observe, modify, or short-circuit agent behavior.

Related handlers can be registered as a named `PolicyModule`. A policy declares
whether its decision is deterministic, prompt-backed, or agent-backed, plus an
optional deadline. The bus applies cancellation and emits structured
`policy_evaluation` lifecycle records with policy identity, duration, status,
and event name. Decision payloads are not included. Ordinary hooks remain
supported for lightweight extensions.

Tool hooks (`beforeToolCall` and `afterToolCall`) receive a scoped abort signal.
On cancellation the harness releases its wait and discards late returned
rewrites or termination decisions. A cancelled pre-hook cannot launch its tool;
a cancelled post-hook preserves the result already produced by the tool.
The native startup, tool-choice, context-rendering, preparation, steering,
follow-up, stop, provider-request, provider-payload, provider-response, and native
compaction hooks use the same cancellation boundary. The payload hook receives
the request signal and aborts its transform before transport dispatch. Cancelled
response hooks cannot advance to tool execution. Host compaction callbacks
accept an optional third signal. Run-triggered session compaction carries it
through pre-hooks, compatibility subprocesses, engine waits, and post notifications;
cancelled stages discard their late results and do not advance the transaction.
Manual compaction retains its independent lifecycle. Cancelled
preparation cannot replace canonical history, and cancelled continuation hooks
cannot promote an interrupted run to completion or start another request.
Pre-aborted calls do not enter these hooks. Hooks must use the signal to stop
their own I/O and release resources: abandoning a JavaScript callback does not
prevent arbitrary external side effects. Non-cancellation hook errors still
propagate and stop admission of queued tools.

```typescript
bus.registerPolicy({
  id: "verified-stop",
  description: "Require verification before settling",
  kind: "deterministic",
  timeoutMs: 5_000,
  hooks: { shouldStopAfterTurn }
})
```

## Hook lifecycle

```mermaid
graph TD
    A[Prompt / queued input] --> B[beforeAgentStart]
    B --> C[Budget gate and turn_start]
    C --> T[getToolChoice]
    T --> D[transformContext]
    D --> E[beforeProviderRequest / beforeProviderPayload]
    E --> F[Provider request]
    F --> G[Await afterProviderResponse]
    G --> H{Tool calls?}
    H -->|Yes| I[beforeToolCall: rewrites and blocking]
    I --> J[Permission check and tool execution]
    J --> K[afterToolCall]
    K --> L[Context budget maintenance]
    H -->|No| L
    L --> M[turn_end]
    M --> N[Refresh config and prepareNextTurn]
    N --> O{Steering / required tools / more work?}
    O -->|Yes| C
    O -->|No| P[Follow-ups and stop policies]
    P -->|Queued work| C
    P -->|Done| Q[Publish canonical history and agent_end]
```

Compaction runs at four boundaries: before a prompt when the session threshold
is exceeded, during context-full recovery, after a turn exceeds its context
budget, and during proactive turn preparation. Each session path shares the
compaction settings and lifecycle. Direct kernel callers also receive their
native `beforeCompact` hook when they do not supply a host compaction executor.


## Available hooks

### beforeAgentStart

```typescript
interface BeforeAgentStartContext {
  prompt: string
  systemPrompt: string
  messages: AgentMessage[]
}

interface BeforeAgentStartResult {
  messages?: AgentMessage[]
  systemPrompt?: string
}
```

Fired before the agent starts processing. A returned system prompt survives
unchanged configuration refreshes for that run. Explicit host prompt changes
still apply at the next refresh; startup overrides do not mutate host config.
Use to:
- Modify the system prompt dynamically
- Append new messages (return additions, not the existing history)
- Inject context from external sources

### beforeToolCall

```typescript
interface BeforeToolCallContext {
  toolCall: ToolCall
  args: Record<string, unknown>
  iteration: number
}

interface BeforeToolCallResult {
  content?: string          // Short-circuit with content
  isError?: boolean         // Treat as error
  args?: Record<string, unknown>  // Rewrite arguments
}
```

Fired before a tool executes. Use to:
- Log tool invocations
- Validate or rewrite arguments
- Short-circuit execution with `{ content, isError? }`; `isError` alone does not block

### afterToolCall

```typescript
interface AfterToolCallContext {
  toolCall: ToolCall
  args: Record<string, unknown>
  result: string
  isError: boolean
  iteration: number
}

interface AfterToolCallResult {
  content?: string    // Override result
  isError?: boolean   // Mark as error
  terminate?: boolean // Stop the loop
}
```

Fired after tool completion. Use to:
- Log results
- Handle or transform errors
- Terminate the loop on specific conditions

### prepareNextTurn

```typescript
interface PrepareNextTurnContext {
  messages: Message[]
  iteration: number
  hadToolCalls: boolean
}

interface PrepareNextTurnResult {
  messages: Message[]  // Return modified messages
}
```

Fired before preparing the next turn. Use to:
- Transform messages before sending to the provider
- Inject context or instructions
- Remove or modify conversation history

### transformContext

```typescript
interface TransformContext {
  messages: AgentMessage[]
  iteration: number
  signal?: AbortSignal
}

interface TransformContextResult {
  messages: AgentMessage[]
}
```

Fired during context assembly. Use to:
- Modify messages based on conversation context
- Abort transformation via signal
- Apply task-aware context shaping

### beforeProviderRequest

```typescript
interface BeforeProviderRequestContext {
  model: string
  sessionId: string
  iteration: number
  streamOptions: AgentHarnessStreamOptions
}

interface BeforeProviderRequestResult {
  headers?: Record<string, string | undefined>  // Header patch
  timeoutMs?: number                            // Timeout override
  maxRetries?: number                           // Retry override
  cacheRetention?: string                       // Cache hint
  metadata?: Record<string, unknown>            // Additional headers
  transport?: string                            // Provider metadata
}
```

Fired before sending a request to the LLM provider. Use to:
- Add custom headers
- Override timeout or retry settings
- Inject provider metadata

### beforeProviderPayload

```typescript
interface BeforeProviderPayloadContext {
  model: string
  payload: Record<string, unknown>
}

interface BeforeProviderPayloadResult {
  payload: Record<string, unknown>
}
```

Fired before sending the request payload. Use to:
- Modify the payload structure
- Add or remove fields
- Inject provider-specific options

### afterProviderResponse

```typescript
interface AfterProviderResponseContext {
  model: string
  content: string
  toolCallCount: number
  stopReason: StopReason
  usageTokens?: number
  iteration: number
}
```

Fired after receiving a response from the LLM provider. Use to:
- Log responses
- Track token usage
- Trigger alerts on specific patterns

### shouldStopAfterTurn

```typescript
interface ShouldStopAfterTurnContext {
  messages: Message[]
  iteration: number
  hadToolCalls: boolean
}
```

Fired after each turn. Use to:
- Implement custom termination conditions
- Stop the loop based on message content

### getSteeringMessages

```typescript
interface GetSteeringMessagesContext {
  messages: Message[]
  iteration: number
}
```

Fired when building steering messages. Use to:
- Inject steering context
- Modify steering behavior

### getFollowUpMessages

```typescript
interface GetFollowUpMessagesContext {
  messages: Message[]
  iteration: number
  assistantText: string
  stopReason?: StopReason
}
```

Fired when building follow-up messages. Use to:
- Inject follow-up context
- Modify follow-up behavior

### beforeCompact

```typescript
interface BeforeCompactContext {
  messages: Message[]
  tokensBefore: number
  reason: "manual" | "auto"
}

interface BeforeCompactResult {
  cancel?: boolean     // Skip compaction
  summary?: string     // Pre-built summary
}
```

Fired before compaction. Use to:
- Skip compaction entirely
- Provide a pre-built summary

## Writing a hook

```typescript
// plugins/logging.ts
export default {
  name: 'logging',
  hooks: {
    beforeToolCall({ toolCall, args, iteration }) {
      console.log(`[log] ${toolCall.name}(${JSON.stringify(args)})`)
    },
    afterToolCall({ toolCall, result, isError }) {
      if (isError) {
        console.error(`[log] ${toolCall.name} failed: ${result}`)
      }
    },
  },
}
```

## Hook execution order

Hooks execute in registration order within each event type. Each hook can return a result that modifies behavior (e.g., short-circuiting tool execution, overriding results).

## Hook and compaction audit

The native start hook returns **additional** messages. The bus passes prior
additions to later handlers for context, but returns only the additions to the
loop. Returning the original history would replay it. Named hook bundles use
per-event identities and roll back if registration fails. `getToolChoice` is a
run-control hook and participates in composition.

Per-turn hooks receive the run's cancellation signal as their second argument. The
host refreshNextTurnConfig callback also accepts an optional scoped signal;
cancellation releases the wait and discards late settings before preparation.
Callbacks that accept no arguments remain compatible.
`afterProviderResponse` is awaited before assistant events and tool execution;
assistant event delivery is awaited before advancing the phase.

The Claude Code adapter uses the [official hook protocol](https://code.claude.com/docs/en/hooks)
for tool input rewrites, explicit permission requests, blocked prompt submission,
Stop decisions, and command exit-code decisions. HTTP hooks POST the JSON input.
A hook's `ask` decision uses the host's permission handler and denies execution
when no handler is available. Informational Stop context alone does not request
another turn. Native hooks and the default safeguard hooks remain in the
composition alongside the compatibility adapter.

Snapcompact is selectable through `compaction.mode: "snapcompact"` or
`/compact snapcompact`. Its engine skips lossy shake/micro trimming before
archiving, forwards the rendering switch, and includes retained archive text and
frame overhead in its estimates. Text-only replay retains the archived middle.
Regression coverage includes actual PNG rendering and zero model calls.

Hard tool choices now reach the provider and expire after their turn. Soft
requirements inject one reminder and escalate a premature text-only response;
they release after compliance. Compaction preserves the active system prompt.

Preparation returns canonical replacement history through the loop's final
`onContextUpdated` callback. A `prepareNextTurn` result marked `compacted: true`
is durably checkpointed; the bus preserves that flag through subsequent
handlers. Persisted messages carry entry identities so compaction can retain
its tail on resume. Proactive, context-full recovery, and budget-triggered
compaction share the session's settings and native/Claude lifecycle callbacks.

Frame limits are enforced and report actual omitted characters. Partial PNG
rendering falls back to retained text. This preserves evidence but can save
fewer tokens than rendered images; PNG replay requires a model that accepts
images. The frame geometry and rendering controls survive configuration loading:

```json
{
  "compaction": {
    "enabled": true,
    "mode": "snapcompact",
    "frameOptions": { "maxFrames": 8, "cols": 140, "rows": 80, "render": true }
  }
}
```

Tests cover settings-to-runtime mapping, real PNG generation, frame-count
bounds, partial-render replay, default proactive hooks, emergency compaction
hooks, and archive/tail restoration from the session journal.

## Claude Code configuration and execution

Compatibility hooks are additive across installed plugins, user settings
(`~/.claude/settings.json`, or `CLAUDE_CONFIG_DIR/settings.json`), project settings
(`.claude/settings.json`), and project-local settings
(`.claude/settings.local.json`). Later settings control `disableAllHooks`; this
disables compatibility hooks, while native/default hooks keep their own controls.
Malformed settings are diagnosed independently so a broken source does not
suppress a valid hook in another source.

The supported events are `SessionStart`, `SessionEnd`, `UserPromptSubmit`,
`PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `Stop`, `PreCompact`, and
`PostCompact`. Matchers apply to tool names, startup/end reasons, and compaction
triggers; they are ignored for events that do not define a matcher. Startup
commands can run concurrently, but their context is composed in source order.
The application and session share one startup coordinator. `PostCompact` carries
the trigger and summary after a successful compaction, not after cancellation.

Command hooks receive JSON stdin, the project working directory, and
`CLAUDE_PROJECT_DIR`; installed plugin hooks also receive `CLAUDE_PLUGIN_ROOT`.
HTTP hooks POST the same JSON. Per-turn execution inherits cancellation and
configured deadlines. Exit-code and JSON blocking decisions are adapted to
native tool, prompt, and stop behavior; input rewrites still pass through native
permission checks. Diagnostics from a failed check do not discard later checks.

Prompt checks evaluate `$ARGUMENTS` against the configured model and require a
JSON verdict such as `{ "ok": true }` or
`{ "ok": false, "reason": "Run the tests first" }`. Agent checks can additionally
use available read-only tools for evidence. They run in a separate bounded loop
without recursively invoking the conversation's hooks. They do not inject the
check instructions into the conversation. Checks accept an optional `model`;
prompt checks allow one model turn, agent checks allow up to eight, and both
honor the hook timeout. These checks use model inference when configured.

This adapter covers Logician's corresponding lifecycle events. Claude-specific
team, worktree, elicitation, and background-hook lifecycles are not emulated.
It does not replace Claude Code or claim complete CLI parity.

## Verification

The completion gate is `bun run ci`, including all workspace typechecks, lint,
the unchanged warning baseline, formatting, dependency/cycle checks, and the full
test suite. The completed run passed with 1,618 Bun tests and 71 EoH tests,
zero failures. The behavioral evidence includes:

| Requirement | Regression coverage |
| --- | --- |
| Native/default hooks and phase ordering | `hook-bus.test.ts`, `run-snapshots.test.ts`, `agent-session.test.ts` |
| Claude command/HTTP protocol and cancellation | `hook-protocol.test.ts`, `plugin-executor-cancellation.test.ts` |
| User/project/local settings and deterministic startup | `hook-settings.test.ts` |
| Prompt verdicts and agent evidence checks | `hook-evaluator.test.ts` |
| Snapcompact rendering, frame limits, and fallback | `snapcompact.test.ts`, `snapcompact-engine.test.ts`, `provider-messages.test.ts` |
| Configuration and durable archive/tail restoration | `settings-schema.test.ts`, `runtime-config.test.ts`, `agent-session.test.ts` |

The design follows pi's additive start-message composition and small execution
kernel, and oh-my-pi's explicit preparation, steering, and compaction boundaries.
Reference revisions and the architectural comparison are recorded in
`docs/design/harness-improvements.md`.
