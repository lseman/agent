---
title: Durability & Recovery
description: Continuation tracking, the thread ledger, file checkpoints, and run recovery.
---

# Durability & Recovery

Logician does not keep a single monolithic execution ledger. Durability is
split across a few focused, purpose-built mechanisms inside the `engine/` module,
each owning one kind of state.

::: tip Renamed from "Run Kernel"
Earlier versions of Logician centered durability on a single append-only
event ledger called the Run Kernel. It was replaced by a continuation-based
harness: less machinery, with durability distributed to the component that
actually needs it (thread state, file state, run status).
:::

## Continuation tracking

The harness turn loop (`execution/agent-loop.ts`) drives each
turn through intake, model call, tool execution, and hooks. In-memory runtime
status — phase (`idle` / `turn` / `compaction` / `branch_summary`),
streaming state, pending tool calls, retry attempts, and the last run
outcome — is projected by `events/runtime-state.ts` from the harness's
own event stream. This projection drives UI-facing status; it is
intentionally ephemeral and rebuilds from the next turn if lost.

Run-scoped policy (budgets, stop conditions, acceptance checks) is owned by
`policy/run-controller.ts`, `policy/run-budget.ts`, and
`policy/execution-policy.ts`; the pure vocabulary those files consume
(`RunBudgetLimits`, `RunOutcomeStatus`) lives under `contracts/` so
other layers can reference it without depending on the enforcement classes.
Task status shown to the harness comes from an optional, capability-supplied
`TaskLedger` (`contracts/task-ledger.ts`) — a read-only snapshot, not a
durable store itself.

## Runtime shutdown

Runtime shutdown is coordinated by
`packages/logician/src/application/lifecycle/runtime-lifecycle.ts`. It first cancels work
and ends plugin hooks, then attempts each registered resource cleanup in order,
awaiting asynchronous operations including goal checkpoint flushing and kernel
shutdown. One cleanup failure cannot skip later resources or turn-state reset.
The shared shutdown promise rejects with the original error, or an
`AggregateError` containing all failures when more than one operation fails.

Detached children registered by shell tools are owned by an asynchronous process
scope (`packages/logician/src/utilities/process-scope.ts`). Runtime turns, goal turns,
direct shell commands, and sandbox commands enter their runtime's scope. Stopping
that runtime kills its registered children; it does not use process-wide cleanup.
Inherited asynchronous work that registers a child after scope closure kills
that child immediately. Persistent bash terminal names resolve through a pool
per scope, so separate runtimes can each use `default` without sharing shell state.
Standalone tools retain their default pool, and the public shell utility still
offers explicit process-wide cleanup for hosts terminating every runtime.

## Thread ledger

`persistence/thread-ledger.ts` is the append-only record of
conversation changes. Rather than mutating history in place, rewinds,
branch merges, and compactions append a `projection` item with the
replacement messages and a typed reason (`restore`, `rewind`,
`branch-discard`, `branch-merge`, `compaction`, `clear`, `run-commit`). The
current message projection is derived from the entry list, so provenance
for how the transcript reached its current shape is preserved rather than
erased.

## File checkpoints

`persistence/file-checkpoints.ts` provides a `FileCheckpoints` instance owned by
each `ConversationState`. Its tool hooks capture files before the agent writes,
so `/rewind` can restore those paths alongside the conversation. Clearing or
rewinding another session does not change this stack. Frames are held in memory;
restored sessions start without earlier file frames.

Capture and restore behavior:

- One frame is opened per prompt and popped on rewind; within a frame, only
  the **first** write to a path records its pre-state — that's what the
  frame restores to.
- `write` / `edit` calls capture regular-file bytes before the write, with
  a 1 MB limit. Special files and symlinks are skipped. Only an observed
  missing path creates a deletion checkpoint; read errors are not absence.
- `bash` calls snapshot the working tree to a git tree object (via a
  temporary index; the real index and worktree are untouched) before and
  after the command. The diff identifies which paths the command mutated,
  and their pre-call contents come from the "before" tree. Git capture is
  asynchronous and cancellable; hooks await it without blocking terminal input.
  A private temporary directory owns the separate index and is cleaned afterward.
  This requires a git repository; gitignored and >1MB files are not captured.
- Restores touch only recorded paths. A later external edit to one of those
  paths can be overwritten by rewind; this is a snapshot restore, not a merge.
  A recorded regular file replaced by a symlink or special file is skipped.
  Binary bytes are preserved by both direct and Git-based capture.

Git failures during capture are silent; the corresponding bash mutation is
then simply not captured for that frame.

## Compaction checkpoints

When a transcript has been compacted repeatedly and keeps re-growing,
`packages/logician/src/engine/context/compaction/history/checkpoint.ts` resets it to a small, structured
handoff instead of compacting again. The current run's request is anchored before
compaction and retained verbatim, including images. Ordinary compaction also
re-inserts that request when its summary omitted it. Structured resets keep it
separate from the generated handoff, preventing later resets from treating the
handoff itself as the objective. Steering and follow-up messages delivered from
this run's session queues carry stable provenance IDs. Compaction preserves
them verbatim in delivery order after the historical data, so later constraints
remain authoritative. Inputs before the current submitted request are not pinned
into a new run.

The generated data summary bounds task fields, prioritizes unfinished tasks,
reports omitted task counts, and retains recent tool IDs, status/exit metadata,
head/tail output excerpts, and the last assistant state. Historical observations
are explicitly labeled as data requiring workspace revalidation. The preserved
request sets a minimum context size; it is not truncated to force a summary
budget. These mechanisms retain the submitted request rather than guaranteeing
that every earlier conversation detail survives compaction.

## Recovery model

Recovery responsibilities are split by what changed:

- **Conversation state** recovers by replaying the thread ledger's
  projection — a fresh `AgentRuntimeState` is rebuilt from the next event.
- **Workspace state** recovers via `/rewind`, using the file-checkpoint
  frame stack.
- **Context budget pressure** recovers via compaction, escalating to a run
  checkpoint reset if compaction alone isn't keeping pace.

There is deliberately no single global "replay this session from byte zero"
operation. Each mechanism is scoped to the state it owns and recovers
independently.

Tool-result caching is opt-in per tool. Cache hits preserve explicit outcome
status, structured details, and termination decisions; per-call identity belongs
to the current call. Metadata is copied on insertion and lookup, and uncloneable
metadata bypasses caching. Reads refresh LRU recency and replacing a key does not
evict unrelated entries. The cache bounds entry count and retained encoded payload (16 MiB by default).
Accounting includes the key and rich structured metadata; oversized entries
bypass reuse. Stats expose the retained byte count. This is not a hard bound
on heap/RSS, object overhead, or temporary insertion allocations.

Registry cancellation is checked before preparing calls or serving cached results. Distinct
registry-owner and per-call signals are composed, so either cancels that call;
a per-call cancellation does not abort its owner or sibling calls.
Each execution owns progress delivery; late callbacks after settlement or abort
are ignored even for callers using the registry directly. Cancellation cannot
populate the cache with a late result. Tools remain responsible for stopping
their own side effects and releasing resources when their signal aborts.

CancellationScope deadlines accept finite milliseconds from 0 through
2,147,483,647. Zero or omitted deadlines disable the timer; positive fractional
values round upward. Invalid values reject before attaching parent listeners.
Features may impose stricter limits, such as requiring a positive integer for
goal grading or reserving registry grace for sandbox commands.

Synchronous history-clearing operations require idle state. AgentSession.clearHistory
checks before lifecycle notifications or mutation, and AgentRuntime.reset checks
all registered work before clearing tasks or resetting its session. Callers must
await cancellation before resetting active work.

## Argument-dependent tool ordering

A tool's `executionMode` accepts a static `parallel`/`sequential` value or a
resolver receiving its prepared, hook-revised arguments. Resolution uses the
final redirected tool. Throwing or invalid resolvers serialize the call safely.
Shared calls overlap within the configured concurrency bound; sequential calls
form ordering barriers. Batch-level sequential execution still limits all work
to one call, and returned results remain in model order. Todo views use shared
execution while mutations retain barriers.

## Sandbox ownership

`packages/logician/src/tools/sandbox.ts` owns tool arguments, user-selected
defaults, timeout admission, and model-visible result formatting. Its internal
modules keep isolation policy separate from execution: `packages/logician/src/tools/sandbox/isolation.ts`
owns profile validation, Bubblewrap mount/namespace arguments, and the inherited
environment allowlist; `packages/logician/src/tools/sandbox/execution.ts`
owns host versus isolated dispatch, temporary home lifetime, and cleanup.
Detection and child-process collection retain their existing owners. The public
tool module reexports existing profile, command-builder, and result contracts.
Ordinary host tools retain their own execution policies.

## Bash output ownership

`packages/logician/src/tools/bash/output.ts` owns completed capture flushing,
output minimization, original-output artifact retention, truncation references,
and exit-status formatting. The bash tool supplies its completed accumulator
and process outcome through one preparation call. Process tracking, background
handoff, persistent terminals, cancellation, and batch scheduling remain with
the bash execution owner. The existing BashDetails type remains available from
the public bash tool module.

## Native write dispatch

The runtime write tool routes internal URLs, delegates archive-member and SQLite-row
selectors to the structured-write adapter, then handles ordinary files. The adapter
owns container read/staleness checks, allowed-path validation, operation selection,
and queued mutation. Ordinary files and container adapters share the cancellable,
realpath-keyed file mutation queue; different files may overlap. These adapters do
not extend the sandbox profile to ordinary host tools.

## Native edit adapter

The edit tool owns its public argument contract, path/read checks, mutation-queue
admission, and result formatting. Its native-edit adapter owns replacement and
hashline engine sessions, header validation, conversion to mutation proposals,
diffs, receipt aggregation, and session cleanup. Native addon loading happens at
execution time; loading the tool definition does not initialize an edit session.
Disk mutation still passes through MutationSession and the shared file queue.

Native write/edit mutation sessions carry the tool cancellation signal through
planning into atomic replacement. The writer checks before destination rename and
cleans temporary files on cancellation. Delete/move and append have pre-commit
checks too. These checks cannot undo filesystem operations already submitted;
active archive/SQLite and custom URL writes have separate backend lifetimes.

Post-edit syntax inspection scans JS/JSX/TS/TSX source without importing the edited
module or resolving its dependencies. Bun hosts use the in-process parser; Node
hosts invoke a fixed Bun helper with separate path arguments. Missing/unavailable
parser input produces no diagnostic. This check does not type-check or execute
application code; independent verification commands remain the execution path.

MutationSession records successful write/delete/move completion before snapshot
bookkeeping and diff formatting. A subsequent processing error preserves the
committed mutation receipt alongside the error. Atomic replacement prepares file
permissions before rename, avoiding a permission-setting rejection after commit.

Native filesystem/archive/SQLite write results carry explicit success/failure
metadata. Auto therefore need not classify a successful write from displayed
source content or infer a guard failure from wording. Legacy string results from
custom URL backends retain fallback classification.

## MCP discovery lifetime

ToolRouter composes a dedicated MCP discovery owner with the server registry.
Discovery coalesces one load, publishes tools and connection-error prompt context
as one completed batch, and suppresses late publication after close. The registry
retains transport/process cleanup and configuration commands; the router retains
native-tool/device routing and resource-catalog composition. Closing MCP alone
ends discovery publication even when the rest of the router is still alive.

## Provider failure contract

See [Provider Requests](./providers.md) for error classification, request and
stream deadlines, framing budgets, and cancellation ownership.

## Evaluation kernels

See [Evaluation Kernels](./evaluation-kernels.md) for serial asynchronous JS
execution, completion/wait admission, retained handles, and cancellation.
