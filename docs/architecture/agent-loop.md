---
title: Agent Loop
description: The core cycle of the Logician agent — from input to output.
---

# Agent Loop

The agent loop is the core execution cycle that drives all agent behavior.

`engine/execution/agent-loop.ts` owns run setup, turn iteration, and finalization.
`engine/execution/phases/index.ts` owns the fixed turn sequence and phase timing.
Each phase returns an outcome that tells the loop whether to continue, re-enter,
settle, or finish. Change the sequence in that one module when changing turn order.

Turn preparation lives in `phases/lifecycle.ts`. It refreshes request settings,
rebuilds affected model and tool state, applies the host's `prepareNextTurn` hook,
and checks cancellation before the next phase. Provider retries remain in
`provider/turn.ts`, which owns additional backend requests and their budgets.

The acceptance contract is resolved once after `beforeAgentStart`. Verification
execution and receipt events share one implementation in `phases/outcomes.ts`.
Completed verification results are retained for finalization and replaced when
a repair turn reaches verification again. Acceptance failure is derived during
finalization rather than stored across turns.

Provider response processing returns either a successful assistant message and
tool calls, or a failure with its error message. The caller checks that outcome
before using the response, so failures need no placeholder assistant or tool data.

## Verification process lifetime

`guards/acceptance-contract.ts` resolves verification policy and preserves result
order. `guards/verification-process.ts` owns command execution in the configured
host working directory. On POSIX each command has a process group; abort,
deadline, and output overflow terminate that group, and the result waits for
output pipe closure. Capture is bounded to 1 MiB combined output. Deadline and
abort resources are released on closure, and leader exit cleans up remaining
group members. These receipts describe command execution; overall acceptance
still follows the configured verification and allowed-failure policy.

## Session composition

Applications use `AgentSession` from `@logician/logician/engine/session`. It owns the interactive lifecycle and invokes the lower-level functional harness for each prepared turn. The harness has no session state or reverse dependency. Applications can assemble reusable capability bundles with `defineHarnessModule()` instead of wrapping or subclassing the session:

```ts
import { AgentSession, defineHarnessModule } from "@logician/logician/engine/session";

const diagnostics = defineHarnessModule({
  name: "diagnostics",
  config: {
    tools: [diagnosticsTool],
    maxRetries: 2,
  },
  observers: [{ event: event => telemetry.record(event) }],
});

const session = new AgentSession({
  backend,
  config: { baseUrl, model },
  modules: [diagnostics],
});
```

Modules are inert: construction composes their configuration, tools, and observers before any run begins. Direct session configuration wins over module defaults. Tool and module names must be unique, so ambiguous installations fail immediately with `HarnessConfigurationError`.

Runtime configuration goes through `session.configure(patch)`. Tool patches rebuild the live registry and emit the same durable/session notifications as other tool changes. Observation uses one multi-listener seam:

```ts
const unsubscribe = session.observe({
  phaseChange: (phase, previous) => {},
  queueChange: queues => {},
  settled: nextTurnCount => {},
  event: event => {},
});
```

## Tool discovery and execution

The runtime registers every enabled execution target with the core registry.
By default the provider sees enabled file tools (`glob`, `read`, `grep`, `edit`,
`write`), `bash`, `ask`, and `todo`. When other tools are deferred, the registry
advertises `search_tools`. Look up `web_search`, `web_fetch`, `git`, `manage_task`,
`spawn_agent`, `spawn_agents` or an MCP capability by name to load its schema.
Explicit `deferred` settings take priority. A hook that requires a named tool
includes its schema for that request without permanently promoting it.
Labels and prompt snippets remain available locally for search and display.

`search_tools` uses a session-local incremental lexical index over names,
server provenance, descriptions, and parameter names. It returns at most five
tools by default (explicit `limit` supports 1–20); repeat searches can rediscover
already loaded tools. Discovery never executes a tool.

Stable provider-prefix snapshots compare the complete serialized prompt and
definitions, including nested schemas and provider flags. They own frozen copies,
so caller mutation cannot silently alter a previously reported prefix.

## Loop diagram

```mermaid
sequenceDiagram
    participant User
    participant TUI
    participant Agent
    participant Backend
    participant Tools

    User->>TUI: Submit instruction
    TUI->>Agent: Process input
    Agent->>Agent: Load skills & context
    Agent->>Agent: Build system prompt
    Agent->>Backend: Stream request
    Backend-->>Agent: Stream tokens
    Agent->>Agent: Parse response
    alt Tool calls found
        Agent->>Tools: Execute tools
        Tools-->>Agent: Results
        Agent->>Backend: Continue with results
        Backend-->>Agent: More tokens
        Agent->>Agent: Parse response
    end
    Agent->>TUI: Render output
    TUI-->>User: Display result
```

## Loop stages

| Stage | Description | Hook points |
|---|---|---|
| 1. Input | Receive user instruction | — |
| 2. Context | Load skills, tools, context files | `beforeAgentStart`, `transformContext` |
| 3. Prompt | Build system prompt with tools | `beforeProviderRequest`, `beforeProviderPayload` |
| 4. Request | Call LLM with streaming | — |
| 5. Parse | Extract tool calls from response | `afterProviderResponse` |
| 6. Execute | Run tool calls | `beforeToolCall`, `afterToolCall` |
| 7. Repeat | Feed results back to LLM | `prepareNextTurn`, `shouldStopAfterTurn` |
| 8. Output | Render final response | — |

## Tool execution ownership

`execution/tools/batch.ts` coordinates a batch through focused modules:

| Module | Responsibility |
| --- | --- |
| `preparation.ts` | Deterministic argument preparation, pre-tool hooks, permission checks, and output-limit rejection. |
| `permissions.ts` | Permission decisions and interactive approval handling. |
| `scheduler.ts` | Bounded parallel stages, sequential barriers, slot refill, and draining failures. |
| `execution.ts` | One prepared call, progress delivery, post-tool hooks, and final result events. |
| `types.ts` | Internal batch contracts; the existing batch entry point reexports its public option/result types. |

The complete preflight remains ordered before execution. Parallel stages default
to eight active calls, configurable with `maxParallelTools`; an explicit
sequential setting uses one slot. Free slots refill without waiting for other
calls in the stage. Sequential tools wait for the preceding stage and finish
before the next starts. Conversation results retain model-call order.

On a hook or host event-consumer failure, the batch stops admission, signals
active siblings, drains started work, then rejects with the first failure.
Ordinary tool errors remain tool results. User cancellation still produces an
ordered result for each call and does not launch queued tool bodies. Tools must
cooperate with their abort signal.

Provider callbacks and tool progress callbacks share `execution/events/delivery.ts`.
It invokes sinks immediately, observes asynchronous failures as they occur, and
drains pending deliveries before terminal processing. Tool completion cannot
overtake pending progress delivery; late progress callbacks are ignored. A host
sink that never settles can hold completion open, and independently asynchronous
sinks remain responsible for their own write ordering.

## Adaptive context planning

At each user-initiated turn, `AgentSession` asks the adaptive context controller
to build one request-scoped plan. The controller deduplicates context already in
the conversation, ranks contributions using declared priority, lexical relevance
to the current objective, learned source utility, and a bounded exploration
bonus, then packs individual messages under an injection budget. Automatically
activated skills, plugin hooks, extensions, and application context cross this
same seam as separately attributed sources. Queued next-turn user guidance is
control-plane input and remains outside the adaptive budget.

The controller records whether the resulting run passed acceptance checks (or,
when no acceptance report exists, completed successfully). That outcome updates
an in-memory utility estimate for the included sources, influencing later turns
without making context selection nondeterministic. The plan and its feedback are
request-scoped; injected messages never become durable conversation history.

The public module interface is intentionally small:

```ts
const plan = controller.buildContext(request);
controller.recordOutcome(plan.id, { success: true });
```

Persistence is not part of this interface. It should be introduced only when a
host needs a durable adapter in addition to the current in-memory behavior.

## Error handling

The backend classifies errors into categories:

| Category | Retryable | Action |
|---|---|---|
| `context_full` | No | Compact session |
| `rate_limit` | Yes | Backoff retry |
| `transient` | Yes | Backoff retry |
| `client` | No | Report to user |
| `poisoned_history` | No | Compaction |
| `unknown` | No | Report to user |

## Iteration limits

```json
{
  "maxIterations": 10,
  "maxTokens": 8192
}
```

The loop terminates when:
- The agent produces a final response (no tool calls)
- `maxIterations` is reached
- `maxTokens` is exceeded
- The user cancels


## Session-level compaction events

Core observers receive both start and completion records for session compaction.
Completed records with token counts also reach the configured application event
callback, including automatic compaction before the first turn snapshot exists.
The runtime adapter uses that canonical completion record instead of fabricating
a second manual-compaction record. Start-only records do not imply completed
compaction in the application stream.

## Stopping and continuation

The core runs one turn loop. A turn with pending tool work or queued messages
continues directly. When idle, `settleRun` checks queued follow-ups, explicit stop
policies (including optional verified-stop), and bounded acceptance repair, in
that order. Empty continuation decisions abstain so later policies can run.

Cancellation and run budgets remain hard limits. Existing explicit hook and tool
termination behavior is preserved. The minimal execution profile remains the
default; embedded autonomous policies are opt-in. Acceptance results are cached
for finalization and each actual verification emits one result event.

## Tool results and retained output

Structured results carry `content`, explicit `isError`, and optional details.
Failure counts use status, not words in the content. For compatibility, the
registry marks legacy string results beginning with `Error:` as failed; other
strings remain successful. New tools should return explicit status. Legacy
transcript verification retains its fallback only when no explicit status exists.

`details.resource` identifies retained text with `uri`, `mimeType`, and byte
`size`. When the registry context cap is exceeded, the runtime saves the original
through the existing artifact store before returning a preview and `local://`
reference. Details include truncation metadata. This also covers MCP and extension
results reaching the registry. Retention failure preserves execution status and
reports that full output was not retained. Standalone core callers can inject
`retainToolOutput`; the core does not depend on runtime storage.

Eval uses the same retention helper at its smaller preview limit. Streaming shell
capture keeps its disk-based retention and supplies the same resource metadata.
Tools with their own pagination or summaries retain those semantics; the registry
cap is the final fallback rather than a replacement for narrower tool queries.

## Cancellation and process settlement

A turn already waits for its tool batch to settle. Tools can now register owned
cleanup with `ToolContext.onCleanup`; the registry attaches it to the existing
`CancellationScope`, including deadlines and parent cancellation. Cleanup finishes
before the registry returns and before tool-end hooks and events run.

Shell, sandbox, and eval use the same small cooperative-tool wrapper to register
their execution promise. They honor the signal, then finish process/output cleanup.
Extensions without registered cleanup retain their existing deadline behavior;
the harness does not wait indefinitely for an arbitrary extension execution promise.

Persistent terminal cancellation retires its shell and waits for the child's
`close` event as well as output persistence. Terminal-pool shutdown also drains
retiring shells. Runtime process scopes track terminal settlement alongside PID
ownership, so runtime shutdown waits for these shells rather than merely sending
a kill signal. The existing process-tree helper remains shared by the launchers.

Explicitly backgrounded jobs transfer ownership to their background manager;
they are not treated as foreground work after that transfer. Runtime shutdown
continues to close their owning manager. No additional cancellation modes or
process-launch framework are introduced.
