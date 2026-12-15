# Architecture review: ownership before restructuring

Reviewed 2026-12-13, HEAD `35978dec`, including the existing uncommitted hook
implementation. This is a source and interface review, not a live-model benchmark.
The initial review changed no production code. The subsequently authorized
implementation is recorded below; the findings describe the pre-refactor source.

## Decision

Keep the two workspace packages, the engine/application/presentation separation,
the phased agent loop, and explicit optional extensions. The architecture checks
pass. The highest-value changes concern runtime ownership and lifecycle, rather
than package splitting or replacing orchestration.

## Implementation

The four proposed changes are implemented in the working tree:

- Runtime URL handlers capture their own MCP registry. Bound plugin operations
  carry an environment snapshot through lifecycle hooks and resource discovery.
  Standalone compatibility defaults no longer receive runtime construction writes.
- Extension initialization is lazy and shared. Construction and status reads do
  not initiate MCP discovery; lifecycle initialization and first submission keep
  discovery nonblocking. Extension disposal invalidates late registrations.
- The capability registration Map, slot IDs, mount order, and runtime slot checks
  are replaced by a readonly typed object returned by the existing factory.
- Next-turn configuration has an explicit key projection applied at the refresh
  seam. Run limits/controllers and settlement callbacks cannot be overwritten by
  structurally wider host objects. Model refresh updates the tokenizer family.

Regression coverage exercises MCP/GitHub resource isolation after a second runtime
starts and stops, plugin environment snapshots through real shell hooks, idle
construction/status reads, shared nonblocking startup, late extension registration
after disposal, and request refresh without replacing run-owned configuration.

Final implementation validation: `bun run ci` passed type checks, lint and warning
ratchet, formatting, dependency/cycle checks, documented source paths, 2,333 Bun
tests, and 53 Node workflow tests. `bun run eval:smoke` matched all ten expected
outcomes. Logs: `/tmp/logician-modern-ci-final.log` and
`/tmp/logician-modern-smoke.log`. Six new behavioral regressions passed.
GitNexus change analysis returned neither partial nor truncated results; its
CRITICAL risk includes the pre-existing hook changes and shared runtime paths.
New untracked code and dynamic dispatch still require source/test inspection;
the indexed change analysis is not a complete proof of behavior.

## 1. Inject runtime-owned MCP and plugin dependencies

Priority: first. This addresses demonstrated incorrect behavior.

`application/support/tool-router.ts` creates a registry per router, but installs
it through `setMcpRegistryInstance`. `resources/mcp-protocol.ts` and
`resources/github-client.ts` resolve that mutable process-global registry at call
time. A fresh internal URL router therefore does not isolate its backend lookup.

An isolated Bun process reproduced this with in-memory registry doubles:

1. Register A and construct router A.
2. Resolve `mcp://` through router A: its content identifies A.
3. Register B, then resolve the same URL through router A: its content identifies B.

Observed result: `{beforeA:true, afterA:false, afterB:true}`. No MCP subprocesses,
network requests, or real account changes were involved.

The plugin path has analogous ownership: AgentRuntime calls
`configurePluginRuntimeEnv`, which replaces a module variable; later
`runPluginBackend` calls construct registries from its current value.
`PluginLifecycle` invokes that function without supplying a runtime-owned
environment. This is source evidence of shared state, not a separately executed
plugin cross-runtime reproduction.

Change: pass a registry accessor into the MCP/GitHub resource handlers through
`createInternalUrlRouter`. Pass an immutable environment snapshot or bound plugin
operations into PluginLifecycle. Keep any standalone compatibility defaults
outside the runtime-owned path; do not add another global registry or container.

Acceptance: two runtimes retain their own MCP resources, GitHub clients, and
plugin environments under interleaved operations; stopping one does not redirect
or invalidate the other's lookups. Retain absent-registry and standalone behavior
where it is an intentional supported interface.

## 2. Make startup effects explicit

Priority: second. This improves lifecycle locality and test setup.

AgentRuntime starts extension initialization in its constructor.
ToolRouter supports constructor-triggered MCP discovery, although AgentRuntime
correctly disables that option for its own router. AgentRuntime.getState can also
start MCP discovery. These are distinct entry points into startup behavior;
this review does not establish a resource leak or duplicate connection bug.

Change: use the existing runtime initialization/lifecycle owner for extension
startup and background MCP discovery. Preserve nonblocking discovery and
first-turn lazy initialization for callers that submit without explicit init.
Make status projection free of startup effects. Do not introduce a second
lifecycle framework or require new client call ordering unnecessarily.

Acceptance: initialization is shared and idempotent, stop prevents late admission,
partial startup is cleaned up, status reads do not launch processes, and the
interactive first request does not wait for unrelated MCP discovery.

## 3. Simplify fixed capability construction

Priority: third. A bounded simplification, not an urgent correctness repair.

`application/capability-context.ts` stores four statically known capabilities in
a Map, with registration IDs, runtime duplicate/missing-slot checks, generic
entries, getters, and mount order. Production constructs one fixed table;
there is no demonstrated need for runtime capability registration here.
Native extension registration is a different interface and should remain.

Change: retain `createRuntimeContext`, but return a typed object containing the
repository map, LSP pool, extension registry, and interaction gateway. Construct
those values directly. Preserve the factory's notice routing and existing tests.
Avoid moving unrelated responsibilities out of AgentRuntime just to shorten it.

Acceptance: existing capability behavior, optional repository map, trust handling,
extension notices, and shutdown ownership remain intact. Registration-only
machinery disappears without replacement wrappers.

## 4. Narrow the next-turn configuration interface

Priority: alongside the next engine configuration change.

`execution/config.ts` permits `refreshNextTurnConfig` to return
`Partial<AgentLoopConfig>`. Preparation assigns that patch and recomputes settings,
while max iterations, execution policy, tokenizer, budget controller, and other
run-owned values were captured when the run began. Consequently, the type offers
more mutation freedom than the mechanism consistently applies.

Some values should intentionally stay fixed for a run. This is an interface
ambiguity, not proof that execution-profile snapshots are incorrect.

Change: declare the supported next-turn patch explicitly. Separate run-fixed
limits/policy from request settings and refreshable tool/permission wiring.
Document when model, tokenizer, and context-budget changes become effective.
Preserve intentional active-run versus next-run behavior.

Acceptance: unsupported refresh keys fail type checking, supported keys affect
the next request consistently, and cancellation discards late refresh results.
Extend existing run-snapshot tests rather than creating a parallel test harness.

## Keep or defer

- Keep LLMBackend: the engine already consumes an interface. ProviderAdapter is
  specifically an OpenAI chat wire-format seam. Add a separate LLMBackend adapter
  when implementing another real protocol; do not grow a generic provider
  framework before that requirement exists.
- Keep the loop phases and settlement owner. The shared TurnContext is broad,
  but preparation already narrows its input with Pick. Apply that technique when
  changing a phase; there is no evidence here justifying a new state-machine
  framework or a wholesale policy rewrite.
- Treat session-wide sandboxing as a separate behavior/product decision. Routing
  ordinary execution through isolation changes tool semantics and platform
  support; it is not a behavior-preserving cleanup.
- Preserve the current hook work. This review does not justify replacing it with
  another extension framework or claiming its new reducers are duplicate owners.

## Impact and verification

Repository/worktree: `logician`, `/home/seman/logician`. GitNexus index:
2026-12-12, commit `35978dec`; existing dirty/untracked changes require current
source inspection. Keyword search was unavailable because FTS could not load.
Named-symbol context and upstream impact queries worked.

| Target | Graph risk | Direct dependents | Reach | Relevant flows |
| --- | --- | --- | --- | --- |
| getMcpRegistryInstance | LOW | 2 | 4 symbols | MCP and GitHub resources |
| configurePluginRuntimeEnv | LOW | 1 | 1 symbol | Runtime construction |
| ToolRouter | CRITICAL | 30 | 64 symbols | Startup, status, TUI completion |
| RuntimeContext | CRITICAL | 9 | 44 symbols | Runtime construction and input |
| LLMBackend | CRITICAL | 30 | At least 240 symbols | Execution, compaction, delegation, reasoning |

CRITICAL results are change-risk warnings, not vulnerability classifications.
The backend count is a lower bound because interface dispatch limits the graph.
The continuation phase returned UNKNOWN with zero callers; text inspection
confirmed registration in TURN_PHASES and execution by runPhaseSequence, so it
must not be interpreted as unused. Re-run impact for the exact functions before
implementing each change; these broad counts do not authorize arbitrary edits.

Fresh architecture verification: 18 tests passed across workspace/module,
engine-layer, and TUI contracts. The preceding current-tree review also passed
type checks, 2,327 Bun tests, 53 Node workflow tests, and 10 scripted smoke
outcomes. Those do not prove runtime isolation: the reproduction above exposes
an interaction absent from the structural checks. No fresh live-model evaluation
or external harness comparison was performed for this architecture review.
