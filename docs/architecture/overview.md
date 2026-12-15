---
title: System Overview
description: High-level architecture of the Logician system.
---

# System Overview

Logician has one TypeScript application package and one native build package.
The application keeps execution, composition and presentation in separate modules.

The terminal and headless entry points construct the same application harness
through `createAgent`. Clients depend on `ExecutionClient`, `SessionClient`, or
projections of `RuntimeClient`; concrete runtime construction stays in
`packages/logician/src/application/harness.ts`. Explicit initialization and first
submission share one `RuntimeLifecycle` startup path. Host `AgentHooks` use the
existing engine hook bus. See [Embed the coding harness](../guides/embedding.md)
for client contracts, lifecycle ordering, and native interception.

## Module ownership

```mermaid
graph TD
  subgraph Product["@logician/logician"]
    CLI["cli: executable + headless"] --> A["application: composition"]
    CLI -. interactive .-> T["tui: presentation"]
    T --> A
    A --> E["engine: provider and tool loop"]
    A --> D["tools, sessions, skills, MCP, delegation"]
    A -. explicit activation .-> O["optional feature modules"]
    O -.-> R["retrieval + optional inference/vector dependencies"]
    V["tools/evaluation"] --> CLI
  end
  E --> N["@logician/log-natives"]
  D --> N
```

The default application import graph excludes memory, retrieval, advanced
reasoning and research workflows. Interactive presentation is loaded for
interactive commands. These are module and import guarantees; they do not
require separate workspace packages. See [Packages and modules](./packages.md)
and [Extensions](../guides/plugins.md).


Provider construction is an application dependency (`RuntimeDependencies`), not
an execution-loop policy. Settings update configuration and request options rather
than mutating a concrete HTTP backend. Conversation ownership consumes engine
integration contracts; Claude protocol translation lives in
`packages/logician/src/adapters/claude-code/session.ts`.

Hook composition has three internal responsibilities:
`packages/logician/src/engine/hooks/types.ts` defines contracts,
`packages/logician/src/engine/hooks/registry.ts` owns registration identity and
lifetime, and `packages/logician/src/engine/hooks/bus.ts` owns event reducers and
invocation policy. Public hook imports remain unchanged.

`RuntimeLifecycle` serializes reset/reload mutations and gates startup behind
those transitions. Reset is awaitable. Runtime busy checks include active
transitions, while shutdown invalidates older work before releasing resources.

## Module details

### engine

The foundation layer. Handles:
- LLM backend (OpenAI-compatible HTTP client)
- Agent loop execution
- Provider-facing runtime configuration
- Append-only agent session journal
- Compaction (context window management)
- Hook system
- Tool registry and execution

Context compaction lives in core’s `context/compaction/` module and uses canonical core contracts and native engines.

Inside the engine, top-level modules declare dependency layers; nested
folders group execution phases, session coordination, and provider handling. A module imports (at runtime) only from its own layer or
below; `src/engine/__tests__/architecture-boundaries.test.ts` enforces this, and
every new top-level folder must declare its layer there.

```text
0  contracts/ lifecycle/ events/         vocabulary, cancellation, event journal + runtime state
1  tools/ configuration/ evaluation/        tool registry/permissions, settings + model caps, trajectories
2  providers/                         LLM backend, adapters, message helpers, tokenizer
3  persistence/ guards/ rules/ policy/    journal + checkpoints, loop/output guards, stream rules,
   context/                          run policy and budgets, adaptive context
5  execution/ hooks/ extensions/          the agent loop + tool batches, hook bus, extension runner
6  agent/                          AgentSession: the stateful owner of a running agent
```

`contracts/` holds pure vocabulary (`TaskLedger`, `RunBudgetLimits`,
`AcceptanceConfig`, and similar) with no behavior, so every layer can share
one definition without a circular dependency. Product composition — wiring
engine into a running agent — lives in `application modules`, not inside engine
itself. The harness uses immutable configuration revisions, an append-only
thread ledger, a run-scoped policy controller, and an adaptive context
controller that plans request-scoped contributions under a token budget and
learns source utility from run outcomes.

Execution durability is split across the thread ledger, file checkpoints,
and run-scoped policy state — see
[Durability & Recovery](/architecture/run-kernel).

The evidence and invariants behind the current runtime boundaries are recorded
in [Runtime Design Decisions](/architecture/modernization).

### Client protocol

The dependency-free, versioned client protocol lives inside `engine` and is
exported as `@logician/logician/engine/protocol`; its event vocabulary is exported as
`@logician/logician/engine/events`. `application modules` translates internal agent events into
ordered protocol notifications before they cross the application boundary.
The TUI and headless clients subscribe through `AgentRuntime.events` rather
than depending on runtime internals.

`application/client.ts` declares the client contracts independently of the
concrete runtime. `ExecutionClient` covers submission, initialization, event
subscriptions, interaction responses, outcome inspection, and shutdown.
`SessionClient` adds conversation control; `RuntimeCommandClient` exposes command
and prompt display data plus invocation. AgentRuntime implements these contracts.
Headless execution, TUI session management, and TUI command contributions consume
them directly. Other TUI modules still use the compatibility facade and can
migrate as their concerns change. The contracts are type-only exports from the
application entry point and add no runtime wrapper or second lifecycle.

Tool construction lives in `tools/default-tools.ts`; provider visibility defaults
live in `tools/visibility.ts`, which imports no tool implementations. ToolRouter
applies that policy to admitted tools, preserving explicit `deferred` flags and
stable tool identities. Visibility controls schema advertisement, not activation,
permissions, or execution: deferred tools remain registered and discoverable.


### application modules

Composes engine into a running agent and hosts every optional product
capability. Source groups application services, optional features, and adapters; the module import graph is kept
acyclic by `src/__tests__/architecture.test.ts`, which also pins the set of
top-level folders:

```text
application/   AgentRuntime facade (agent-runtime.ts), session runner, TTSR coordinator,
               concern groups (commands/, configuration/, conversation/, goals/,
               lifecycle/, events/, delegation/, tasks/, rules/) and support/
features/  one folder per optional capability (see below)
tools/         default-tools.ts assembles coding tools; builtin-coding-tools.ts owns ask/todo composition
resources/     internal-URL router and protocols (cfg://, rule://, skill://, ssh://, …; memory and RAG protocols require explicit host registration)
configuration/ settings schema registry, config loading/validation, env overrides, provenance
context/       system prompt, @file mentions, context inspection and learning store
events/        runtime event bus and agent-event mapping
transcript/    transcript model and selectors for clients
persistence/   TUI-facing session service
trust/         project trust store and checks
diagnostics/   doctor and native-addon diagnostics
adapters/      Claude Code plugin compatibility
utilities/     package-wide utilities (paths, JSON, shell, truncation, diffs, native addon)
```

Capabilities under `features/`:
- `reasoning/` — optional explicit-tool extension: ToT, SSR, Reflexion, Best-of-N, Self-Consistency, Auto-CoT,
  In-Context CoT, GoT, plus a shared base and registry
- `delegation/` — subagent spawning and definitions
- `tasks/` — runtime-owned phased todo state and tool adapters
- `ask/` — structured mid-turn prompts back to the user
- `rag/` — optional retrieval extension (backed by `@logician/logician/retrieval`)
- `eoh/` — optional `/eoh` extension, controller and evolution engine
- `eval/extension.ts` — optional `completion`/`wait` with independent model configuration
- `autoresearch/` — optional experiment tools and `/autoresearch` command
- `memoriam/` — optional memory tools, administration commands, and worker ownership
- `legroom/`, `lsp/`, `mcp/`, `skills/`, `interactions/`,
  `extensions/`, `repository-map/`, `prompts/`, `commands/`, `hub/`, `eval/`,
  `browser/`, `sdk/` — the remaining capability seams

`application/` is the orchestration layer on top. `AgentRuntime` remains the stable
client-facing facade, while application modules behind it own distinct state
transitions:

```text
AgentRuntime (compatibility facade)
├── TurnOrchestrator + SessionRunner       turn admission and execution
├── ConversationSession                   harness, history, queues, branches
├── ConversationIdentity                  session/event/hook identity
├── CommandDispatcher                     slash, skill, and prompt routing
├── PluginLifecycle                       startup, resources, hooks, shutdown
├── RuntimeConfiguration + RuntimeActivity settings and observable run state
├── RuntimeWork + RuntimeLifecycle         busy state, cancellation, shutdown
└── ToolRouter + capability gateways      product capability adapters
```

Configuration owners live together under `application/configuration/`:
`packages/logician/src/application/configuration/model-selector.ts` owns model
selection, and `packages/logician/src/application/configuration/settings-gateway.ts`
normalizes settings mutations and projects their client view beside RuntimeConfiguration
and settings-patch parsing. Delegation's concrete subagent adapter lives at
`packages/logician/src/application/delegation/subagent-coordinator.ts`.
AgentRuntime composes it directly; there is no AgentCoordinator wrapper.

These seams keep orchestration policy out of the presentation layer and avoid
making the facade the owner of every subsystem. Tests exercise each module
through the same interface used by `AgentRuntime`.

The fixed capabilities in `application/capability-context.ts` are constructed as
a typed object, without a registration container. Native extension loading starts
at explicit initialization or first submission, and concurrent callers join the
same load. MCP discovery starts through those lifecycle paths in the background;
construction and status inspection do not initiate connections. Shutdown closes
extension admission and invalidates pending registrations.

Each runtime binds its plugin operations to an environment snapshot and passes
them to conversation hooks, plugin lifecycle, skill discovery, and plugin MCP
configuration discovery. Internal URL handlers receive that runtime's MCP registry
directly. Standalone compatibility defaults remain available, but constructing a
runtime does not replace them or redirect another runtime's resources.

Between model/tool turns, `engine/execution/config.ts` defines an explicit
`NextTurnConfig` projection. Request settings, tools, permissions, and model
wiring can refresh; run budgets, iteration limits, policy, and settlement
callbacks stay fixed until the next run. Model refresh also recomputes the
tokenizer family. Cancellation discards late refresh results.

`packages/logician/src/application/lifecycle/runtime-work.ts` owns worker
membership for busy checks, cancellation, and shutdown admission. Cancellation
starts every adapter and drains all results, retaining every failure. Shutdown
closes all admissions synchronously, shares a single stop promise, and still
runs ordered lifecycle cleanup if an admission closer fails. Goal evaluation is
active work for conversation-switch admission.


`packages/logician/src/application/tasks/runtime-tasks.ts` owns native task
state, the live ledger, policy synchronization, progress projection, and observer
lifetime. The facade supplies host callbacks and delegates hooks, clear, and close.
Task policy snapshots copy task objects so progress observers cannot mutate policy
through their event data.

Goal policy text and checkpoint rendering live in
`packages/logician/src/features/commands/goal-prompts.ts`. The goal controller
uses the same objective/checkpoint format for initial work, resume, and continuation;
findings remain bounded data instead of becoming new instructions.

### Source navigation

The source layout separates coordination from execution and storage:

| Module | Main responsibilities |
| --- | --- |
| `engine` | `agent/` owns interactive sessions; `execution/phases/` runs turns; `execution/provider/` handles model responses; `persistence/` stores conversations. |
| `application modules` | `application/` groups command, configuration, conversation, goal, lifecycle, event, task, rule, and delegation composition; `features/` contains optional capabilities; Claude hooks, plugin files, and validation live under separate adapter folders. |
| `CLI/TUI` | `cli/` isolates bootstrap, trust prompting, and lazily loaded commands; `application/controllers/`, `application/sessions/`, and `application/goals/` coordinate the UI; terminal image and input protocols have separate folders. |
| Core `context/compaction/` | `engine/` separates token estimates, cuts, summaries, trimming, and compaction; `context/` handles serialization and checkpoints. |
| Core `context/compaction/bitmap/` | `text/`, `rendering/`, and `archive/` separate text preparation, PNG generation, and archive layout. |
| Runtime `features/autoresearch/`, `features/eoh/` | Autoresearch `session.ts` owns experiment state and its dashboard; EoH `controller.ts` owns evolution lifecycle and file operations. |
| `retrieval` | Ingestion, model adapters, retrieval, storage, text processing, and evaluation have separate folders. |
| `evaluation tooling` | `contracts/`, `execution/`, and `reporting/` separate input definitions, evaluation runs, and output. |

Explicit package exports define the supported external interface; internal modules use relative imports.
source imports and export targets follow the new locations. Architecture tests
check the core layers and runtime module graph.

### EoH workflow

Evolution of Heuristics ([arXiv:2401.02051](https://arxiv.org/abs/2401.02051)):
an evolutionary optimization engine with extension-owned controllers and population
management. It lives in runtime’s `features/eoh/` module,
activated through the optional native extension. Its endpoint and controller
lifetime belong to that extension, not the coding session's model selector.

### tui

The presentation layer. Handles:
- Terminal UI rendering
- Input handling
- Streaming output
- State management
- Layout and theming

### memoriam and retrieval

Workspace-scoped durable memory and document/repository retrieval, with hybrid
ranking, provenance, context budgets, and component evaluation. `memoriam` is a
standalone Python engine (`ecosystem/memoriam`) accessed by the optional memory
extension through an out-of-process JSON-lines SDK worker. The default coding
runtime has no memory gateway or automatic retrieval hook. Retrieval tools are
explicit calls; indexed documents and stored memories survive extension removal.
Memory claims use gated lifecycles, executable validity predicates, and
outcome-linked shadow learning; see [Evolving memory](./evolving-memory.md).

### Autoresearch and evaluation tooling

Measured experiment loops and independently graded coding-task trials. Agent
evaluation treats repository state and executable checks as authoritative; an
agent's own completion claim is retained only as diagnostic evidence.

Task ownership is explicit: `packages/logician/src/features/tasks/state.ts`
owns atomic mutations and observer snapshots;
`packages/logician/src/features/tasks/operations.ts` validates commands and
resolves phase/task selection; `packages/logician/src/features/tasks/format.ts`
owns text and Markdown conversion; `packages/logician/src/features/tasks/todo.ts`
binds them to the tool schema and read-only policy ledger. The runtime injects
its own store. Explicit phase selection is honored, and repeated labels require
a phase when the selection would otherwise be ambiguous.


## Data flow

```mermaid
flowchart LR
    User --> TUI --> Runtime["application modules"] --> Core["engine"] --> Provider
    Provider --> Core
    Core --> Tools
    Tools --> Core
    Core --> Runtime
    Runtime --> Protocol["versioned notifications"] --> TUI --> User
```

### Worker and capability ownership

`AgentRuntime.compression` exposes compression operations without raw worker
access. Runtime settings and shutdown own the Legroom gateway. Memory's separate
gateway belongs to the optional extension: its factory configures the worker,
and unload closes it. There is no `AgentRuntime.memory` facade or memory setting.

Each gateway owns its enabled state and its private worker. Workers translate
domain operations and responses. The shared internal `JsonlWorker` owns process
startup, ordered initialization, request IDs, timers, pending requests, and
shutdown. Responses, timeouts, write failures, and process termination settle
requests through one removal operation. Pending requests belong to a process
generation, so a late event from an old process cannot affect its replacement.
A request timeout retires the process generation and rejects its remaining
pending requests, preventing later work from queuing behind a blocked serial
SDK. A subsequent request starts a new process and repeats initialization;
timed-out operations are not automatically replayed.
Disposal is idempotent. Retired child processes receive SIGTERM followed by
SIGKILL after a two-second grace period if still running; child closure clears
the escalation timer. This targets the worker child, not arbitrary descendants,
and the synchronous close interface does not await process exit.

Context inspection and runtime status share measureInspectionTokens in
`packages/logician/src/context/context-inspector.ts`. It measures the current
rendered system prompt once, excluding stale embedded system messages, alongside
conversation and tool definitions. Source-map conversation rows exclude system
messages. This remains synchronous heuristic inspection, not an exact provider
token count. Optional memory retrieval is returned through tools, not injected
into each request.

Runtime skill and prompt discovery lives under application/resources:
`packages/logician/src/application/resources/resource-catalog.ts` owns
asynchronous snapshots and reset guards, while
`packages/logician/src/application/resources/resource-directories.ts` owns
resource search paths. Optional plugin-listing or command-discovery failures emit
a warning and leave local skill discovery available. Reload retries plugin
integration; local skill-loader failures still propagate for retry.

For protocol and execution details, use [Provider Requests](./providers.md) and
[Evaluation Kernels](./evaluation-kernels.md). [Durability & Recovery](./run-kernel.md)
focuses on retained conversation/file state and shutdown ownership.
