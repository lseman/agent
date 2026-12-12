---
title: Modernization Status
description: Implemented modernization work, evidence limits, and remaining verification.
---

# Modernization Status

Updated 2026-12-12. This page tracks the full organization, harness,
responsiveness, sandbox, Auto, and `/goal` scope. The goal is unfinished. Intel
endpoint access was restored on 2026-12-12; matched live trials have finished,
and continuation/evaluator calibration remain unverified.
It is an index of recorded evidence, not a fresh verification of every historical
claim. Latest full CI: **2,361 passing tests** (2,308 Bun and 53 Node workflow tests).
The count includes new behavior regressions and excludes tests retired with the
unused legacy EoH session implementation.

The default coding application now leaves memory, document retrieval, advanced
reasoning, separate model experiments, heuristic evolution, and autoresearch behind explicit extension
activation. Their implementations still ship in this workspace; independent
distribution is not established. Help reads the live command catalog so activated
extensions remain discoverable. See the [extension guide](../guides/plugins.md)
for activation and lifecycle limits.

Read the [runtime design decisions](./modernization.md) for architectural
invariants, the [chronological evidence log](../design/harness-improvements.md)
for individual changes and validation limits, and the
[agent evaluation guide](../guides/agent-evaluation.md) for the distinction
between scripted reliability, runtime performance, and live task quality.

## Evidence and remaining work

The full modernization goal remains unfinished. The evidence below covers
implemented behavior; it does not establish live-model quality or universal
performance. Both global and project endpoint configuration were rechecked on 2026-12-12;
neither configured localhost origin was reachable. The user subsequently supplied
Intel at `100.102.123.74:8080`; its authenticated model catalog and inference
smoke passed, followed by a real CLI calculator trial passing both graders in
8.5 seconds on `qwen3.8-flash-next-iq3_xxs`. The real CLI scripted smoke suite was
also rerun on the current source and matched all ten expected outcomes.

The runtime output audit bounds command previews, pending capture writes,
minimization input, and local artifact selections. The follow-up adds aggregate
capture and workspace-artifact budgets, bounded task history, task/shell
admission, runtime-scoped task registries, and bounded ordinary file reads.
Fast 4 MiB regressions and a 16 MiB real command preserve full output with
bounded previews. Conversation archives and total process memory remain
separate verification work. See the evidence log for contracts and limits.

| Resource | Default limit | At capacity |
| --- | --- | --- |
| Background tasks | 16 per runtime, 64 per process, including pending launches/finalization | Reject new background admission |
| Completed task records | 64 per runtime | Evict oldest completed metadata; preserve files |
| Persistent shells | 16 per runtime, 64 per process | Reject new shell names; preserve existing sessions |
| Process-owned captures and background logs | 256 MiB / 4,096 files; 64 MiB per file | Fail retention explicitly |
| Workspace artifacts | 512 MiB / 4,096 filesystem entries across sessions | Reject new retention; preserve existing artifacts |
| Pending artifact persistence | 16 writes / 64 MiB of payloads per process | Reject new writes |
| Ordinary file reads | 8 MiB per read | Reject; direct callers to bounded bash inspection |

Workspace accounting serializes writes within one process; it is not an OS
quota against concurrent external writers. Capture reservations cover this
process's generated files and are released after explicit removal or verified
artifact transfer, not by polling for arbitrary external deletions.

The recorded sustained observation verified 1,000 mixed scripted turns in
523.8 seconds, with 2,000 requests, 333 background jobs, 325 MiB of verified
retained output, 25 process cancellations, and three exact disk-history restores.
Restored evidence reached subsequent provider requests. Two manual compactions
saved tokens; the third was a recorded no-op. Cancellation p95 was 0.68 ms and
event-loop lag p95 was 0.60 ms. Descriptors ranged from 17–21 and fell to 14 after
shutdown. Task metadata stayed at 64 records with 77 recorded evictions.

Sampled JS heap ranged from 9.8–42.8 MiB; RSS ranged from 117.3–180.0 MiB, with
250-turn block medians of 148.9 → 160.8 → 163.7 → 163.1 MiB. RSS flattened late
in this finite fixture, which does not establish leak freedom or a universal
process-memory bound. The fixture now supplies its own base prompt and explicit
artifact ownership, so its measurements are not a controlled comparison with
older runs that inherited ancestor instructions. Scoped start/end source hashes
match. A separate pre-consolidation recovery run passed 1,000 checks in 219.59 seconds:
500 orderly restores and 500 SIGKILL/fresh-process restores, with matching scoped
source fingerprints. These repeat short fixtures rather than proving prolonged
goal recovery. A separate reproducible real-PTY component benchmark measured input-to-render-write
p95 of 2.15 / 2.30 / 2.32 ms at 0 / 600 / 2,500 synthetic turns, with 300
measured keys passing state/render assertions. It excludes initial transcript
rendering and terminal-emulator painting; see the evaluation guide for command
and provenance. These measurements are not a controlled speedup.

| Requested outcome | Current evidence | Remaining verification |
| --- | --- | --- |
| Better organization and modularity | Package ownership checks; extracted runtime/delegation/eval modules; single-source prompts; two workspace packages; explicit product exports; current source-path checks; latest full CI recorded above | Core/optional ownership and major facade/input responsibilities audited; literal-path checks alone do not establish architecture or external-package compatibility |
| Stronger harness | Refreshed 10/10 real CLI scripted outcomes (four positives, six controls); bounded process/interaction/kernel lifecycle; Recorded pre-consolidation mixed soak: 1,000 turns, 2,000 requests, three disk-history restores, matching 952-file source fingerprints; SIGKILL goal recovery in a fresh process; first paired live task-level runs 2026-12-11 (Auto 9/9, Minimal 8/9) | Longer-duration goal recovery and broader live task coverage; shared evaluation admission now has bounded FIFO/deadline/shutdown regressions |
| More responsive agent | Measured render/Git/tool-discovery work; asynchronous sandbox/tmux probes; bounded kernel protocol/diagnostics; cancellation of tool hooks, approvals, and Python | Representative live end-to-end latency; current 523.8-second mixed soak and reproducible PTY observations remain bounded fixtures, not leak proofs |
| Better sandbox option | Session-owned policy, fail-closed isolation, real Bubblewrap filesystem/environment/timeout/capture tests; host eval/direct commands explicitly distinguished | Host `/run` sockets and process signalling are closed; Unix sockets elsewhere on the readable host filesystem and ordinary host tools remain outside the sandbox profile |
| Better Auto option | Runtime profile/status/settings checks; active-turn snapshot and next-turn continuation transitions, live cfg/UI reconciliation, real CLI truncated-response controls, and a paired live Auto-vs-Minimal task comparison (2026-12-11, continuation disabled in both arms) | Live continuation calibration. The settings-application audit found no unread keys by name; it does not prove each key's behavior |
| `/goal` support | Immediate work, independent evaluation, admitted-attempt persistence, bounded attempts, cancellation, disk checkpoints, storage-failure handling, and 500 repeated orderly plus 500 SIGKILL/process-restart checks (2026-12-11) | Live evaluator calibration and longer-duration goal recovery; orderly conversation-history soak is a distinct claim |
| Up-to-date design | Checked-out pi/oh-my-pi comparison plus refreshed primary harness/evaluation sources | No state-of-the-art task-performance claim without controlled task-level evidence |

Both globally configured endpoint origins (`127.0.0.1:8080` and
`127.0.0.1:8787`) were unreachable in bounded model-catalog checks on 2026-12-12.
The alternate headroom/legroom model entries use the second origin; they do not
provide a currently working alternative. The user subsequently supplied a working Intel service. Eighteen matched live
trials completed: Minimal 7/9 and Auto 8/9 after a separately recorded grader-only
reassessment corrected one naming-dependent false negative; all remaining
failures are source-scope escapes. See [Intel live validation](../design/intel-live-validation-2026-12.md). Earlier paired live results remain historical evidence:
Auto 9/9 and Minimal 8/9, with the single failure traced to scope measurement
counting the harness's own `graphician.db` as an unexpected change. Excluding
tool infrastructure corrected that measurement. Those runs predate the optional
workflow and prompt simplification changes. Current-source continuation and
goal-evaluator calibration remain open.

## Simplification acceptance audit

The active user direction is a small coding workflow, with research, memory, and
advanced reasoning behind explicit extensions. Current evidence establishes:

| Requirement | Authoritative evidence | Result and limit |
| --- | --- | --- |
| Default coding runtime excludes optional implementations | Runtime import-graph regression and default tool/catalog tests | Memory, retrieval, advanced reasoning, EoH, autoresearch, completion/wait excluded from default composition; coding eval/workpool remain |
| Optional activation works | Real native project loader fixture | All six workflows register 13 tools/four commands; untrusted project registers none |
| Extension lifecycle remains usable | Native loader/runtime/TUI regressions | Add/remove/entry-edit reload, rollback, cancellation boundaries, read-only metadata, and notice routing checked; helper-module edits still need restart |
| Smaller prompt and startup surface | Bundled/default prompt tests, startup formatter tests, real-PTY CLI checks | Shared concise prompt modules, compact startup, no rendering demo commands, specialized schema discovery retained |
| Coding workflow still executes and recovers | Full CI, real CLI smoke, mixed HTTP soak, repeated goal recovery | 2,361 full-suite tests and refreshed 10/10 smoke outcomes; historical 1,000-turn mixed soak and 1,000 recovery cases have their original source fingerprints; scripted rather than live task quality |
| Current responsiveness is measured reproducibly | Real-PTY benchmark with raw samples/provenance | 300 key checks at three transcript sizes; excludes initial rendering, emulator painting, and model latency |
| State-of-the-art task performance or better live continuation/evaluation | Requires controlled model trials and independent graders | Unproven; Intel model access is restored, but the remaining calibration has not been run |

The largest remaining application files are composition and input-routing owners:
AgentRuntime, the input controller, and TUI composition.
Their responsibilities and call seams remain separate from optional feature
execution, provider retry, goals, and storage. The audit does not justify splitting
metadata/forwarding merely to reduce file size. Package/import-cycle checks and
runtime boundaries are executable; standalone extension distribution and clean-clone
reproducibility of independently dirty ecosystem worktrees are not established.

## Current simplification evidence

| Area | Current implementation and checks | Practical limit |
| --- | --- | --- |
| Package structure | Two packages: the TypeScript application/tooling and the native build. Engine, CLI, TUI, retrieval and evaluation are internal modules; module ownership checks pass. | The Rust compiler/ABI justifies the remaining separate package; external distribution compatibility has not been established. |
| Package interfaces | The product uses explicit exports and internal relative imports; a workspace contract checks production, test, benchmark, type and literal dynamic imports. Legacy EoH session/dashboard/persistence/compaction code was retired. | Extension integration tests may deliberately import implementation files; this does not publish them. |
| Default tool cost and discovery | Stable default identities, bounded lexical selection, focused imports and lazy storage initialization have offline benchmarks and import checks. Replacement/removal retire cached observations and discovery promotion; late retired calls cannot update the current cache. | Synthetic retrieval and import measurements do not establish live task success or model latency. |
| Interactive steering | A real HTTP session test verifies the instruction on the next provider request; tool-batch tests check pairing, skipped admission and running nested composition. | This proves request and execution behavior under controlled responses, not a model's compliance with the instruction. |
| Search tools | Shared target resolution, raw backend pages, global pagination/output bounds, distinct resource labels, context preservation and oversized-prefix fallback have focused regressions. | Filesystem-only multi-path order remains ripgrep traversal order; mixed sources follow input order. |
| Current CLI behavior | `bun run eval:smoke` matched four positive scenarios and six negative controls on 2026-12-12. | Provider responses are scripted; this is harness reliability rather than live coding quality. |

Current source CI log: `/tmp/logician-unify-ci-final.log`. Refreshed smoke
report: `/tmp/logician-harness-smoke-o7vuFu/smoke-report.json`. Source changes and
measurements are detailed in the chronological evidence log. Earlier soak,
recovery, PTY, live-task and benchmark observations keep their recorded dates and
source fingerprints; this update does not rerun or relabel them as current.

## Next verification priorities

1. Preserve the verified core/optional boundaries, command lifecycle, and source
   ownership checks. The major facade/input owners and architecture prose have
   been audited; arbitrary file-size reductions are not an outstanding gate.
2. Preserve sandbox claims within their documented boundary. Hiding readable
   home-directory files/sockets is an unresolved policy option, not an existing
   isolation guarantee; ordinary host tools remain outside sandbox profiles.
3. Extend goal recovery and end-to-end latency under a representative live model.
   Current evidence covers the 523.8-second mixed scripted run and 1,000 repeated
   short recovery cases; it does not establish prolonged live-goal behavior.
4. Repeat matched task-level comparisons on the simplified source, then calibrate
   Auto continuation and the goal evaluator using independent graders and fixed
   model/task/budget provenance. Historical paired results predate this source.

Items 3–4 require live model work. Localhost ports 8080 and 8787 remain
unavailable, but Intel now supplies model access at `100.102.123.74:8080`.
The three-task comparison is complete; it does not establish a reliable profile
advantage, and continuation/evaluator calibration remains open. Additional scripted passes alone would not
prove live continuation or evaluator calibration.

Source ownership starts at
`packages/logician/src/application/agent-runtime.ts` for runtime composition,
`packages/logician/src/engine/execution/provider/turn.ts` for provider retry policy,
and `packages/logician/src/application/goals/goal-controller.ts` for goal
execution and recovery. The [system overview](./overview.md) maps the concern
directories behind the facade.
