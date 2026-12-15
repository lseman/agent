# Harness separation and cleanup — 2026-12-14

This pass refactors the current working tree on top of the earlier harness and
hook repairs. It preserves the single execution loop and focuses on ownership,
provider independence, deterministic hooks, and serialized lifecycle transitions.

## Module ownership

| Module | Owns |
| --- | --- |
| Application composition | Selects default implementations or accepts injected dependencies. |
| ConversationSession | Lazy engine-session construction, history, queues, branching, and compaction. |
| Claude session adapter | Tool matcher translation, hook evaluation, permission bridging, and configured plugin lifecycle payloads. |
| RuntimeConfiguration | Validated settings and propagation to the session/request configuration. |
| RuntimeLifecycle | Startup admission, serialized reset/reload, invalidation, and shutdown ordering. |
| HookRegistry | Unique identities, ordered membership, atomic bundles, and unsubscribe lifetime. |
| HookBus | Event-specific reducers, invocation failure policy, and policy telemetry. |
| HarnessModelController | Provider construction and publication of live model/endpoint changes. |

Conversation ownership no longer imports Claude adapters or the concrete extension
registry. Composition supplies engine integration contracts and the current
extension runner. Compatibility details stay under adapters.

## Provider seam

`createAgent(options, { backend })` accepts an `LLMBackend`. The default is still
OpenAI-compatible HTTP. Injected implementations remain caller-owned. Runtime
settings no longer require a concrete backend setter or mutate provider defaults.
An immutable provider can serve independent runtime configurations.

An unchanged initial selection preserves the supplied instance. A selection made
before lazy session construction is bound at construction; live changes construct
the selected provider before publishing settings. Provider failures therefore
leave both application and engine selections unchanged. Rule judging and goal
grading use the session's active provider after selection.

## Lifecycle and hook behavior

Reset/reload mutations run through one transition barrier. Initialization waits
for that barrier; superseded generations cannot create a late session. Busy
checks include transitions. Reset awaits old session-end hooks before clearing
conversation identity. Failed transitions remain visible to initialization until
an explicit reset/reload recovers. Shutdown invalidates obsolete transitions and
continues ordered resource cleanup.

**Migration:** `reset()` returns `Promise<void>`; await it before restoring history
or submitting work. Existing terminal controllers do not construct execution loops
or perform provider disposal.

Hook registrations use one registry for ordinary handlers and policy bundles.
Each invocation snapshots membership. New registrations wait for the next
invocation; removed entries are skipped before execution. A stale unsubscribe
cannot remove a replacement with the same ID. Invocation metadata travels with
the registration instead of being rediscovered by scanning all hook lists.
Public HookBus imports and reducer contracts remain available.

## Regression evidence

Added coverage exercises immutable provider injection, independent thinking
settings, selection before startup, rejected provider changes, goal-provider
selection, configured compatibility hooks through the extracted adapter,
startup/reset/reload races, transition failure/recovery, and registration changes
during dispatch. Architecture checks prevent conversation ownership from
reintroducing compatibility or extension-registry dependencies.

The final CI, smoke, and documentation logs are
`/tmp/logician-harness-cleanup-verified-ci.log`,
`/tmp/logician-harness-cleanup-verified-smoke.log`, and
`/tmp/logician-harness-cleanup-docs.log`.

GitNexus change analysis was neither partial nor truncated and rates the combined
working tree CRITICAL. It includes pre-existing changes. The December 12 index and
degraded keyword search limit graph coverage of new files; current source and
behavioral regressions supply the verification for those changes.

This is an architectural improvement, not evidence of coding-quality superiority.
Native provider protocols, a remote client transport, and live held-out trials
remain independent work.
