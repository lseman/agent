---
title: Modernization Status
description: Implemented modernization work, evidence limits, and remaining verification.
---

# Modernization Status

Updated 2026-12-11. This page tracks the full organization, harness,
responsiveness, sandbox, Auto, and `/goal` scope. The goal remains active.
It is an index of recorded evidence, not a fresh verification of every historical
claim. Latest full CI: **2,284 passing tests** (2,213 Bun and 71 EoH).

Read the [runtime design decisions](./modernization.md) for architectural
invariants, the [chronological evidence log](../design/harness-improvements.md)
for individual changes and validation limits, and the
[agent evaluation guide](../guides/agent-evaluation.md) for the distinction
between scripted reliability, runtime performance, and live task quality.

## Evidence and remaining work

The full modernization goal remains active. The evidence below covers implemented
behavior; it does not establish live-model quality or universal performance.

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

The latest sustained observation verified 600 mixed scripted turns in 316
seconds, including 200 background jobs, 195 MiB of retained large output,
15 direct-process cancellations, and two history restores. Cancellation p95
was 2.63 ms; descriptors ranged from 17–21 and fell to 14 after shutdown.
Late JS heap medians stayed near 30 MiB, while RSS block medians rose from
160.6 to 175.7 MiB. RSS retention still needs profiling. Separately, 200 goal
recovery checks passed, and real-PTY input-to-render-write p95 remained about
1.42 ms with 2,500 synthetic transcript turns. These are bounded scripted
observations, not leak proofs or live-model quality measurements.

| Requested outcome | Current evidence | Remaining verification |
| --- | --- | --- |
| Better organization and modularity | Package ownership checks; extracted runtime/delegation/eval modules; single-source prompts; 76 literal source references checked across 30 pages; latest full CI: 2,237 checks | Remaining large-module and prose-level documentation audit; literal-path checks do not prove architectural clarity |
| Stronger harness | Refreshed 9/9 real CLI scripted outcomes (three positives, six controls); bounded process/interaction/kernel lifecycle; 2026-11-10 HTTP soak after observer fixes: 500 turns, 1,000 requests, nine disk-history restores, matching 899-file source fingerprints; SIGKILL goal recovery in a fresh process; first paired live task-level runs 2026-12-11 (Auto 9/9, Minimal 8/9) | Longer-duration goal recovery and broader live task coverage; shared evaluation admission now has bounded FIFO/deadline/shutdown regressions |
| More responsive agent | Measured render/Git/tool-discovery work; asynchronous sandbox/tmux probes; bounded kernel protocol/diagnostics; cancellation of tool hooks, approvals, and Python | Representative live end-to-end latency and sustained-duration observations; bounded fixtures do not prove leak freedom |
| Better sandbox option | Session-owned policy, fail-closed isolation, real Bubblewrap filesystem/environment/timeout/capture tests; host eval/direct commands explicitly distinguished | Host `/run` sockets and process signalling are closed; Unix sockets elsewhere on the readable host filesystem and ordinary host tools remain outside the sandbox profile |
| Better Auto option | Runtime profile/status/settings checks; active-turn snapshot and next-turn continuation transitions, live cfg/UI reconciliation, real CLI truncated-response controls, and a paired live Auto-vs-Minimal task comparison (2026-12-11, continuation disabled in both arms) | Live continuation calibration. The settings-application audit found no unread keys by name; it does not prove each key's behavior |
| `/goal` support | Immediate work, independent evaluation, admitted-attempt persistence, bounded attempts, cancellation, disk checkpoints, storage-failure handling, and 50 repeated orderly plus 50 SIGKILL/process-restart checks (2026-11-10) | Live evaluator calibration and longer-duration goal recovery; orderly conversation-history soak is a distinct claim |
| Up-to-date design | Checked-out pi/oh-my-pi comparison plus refreshed primary harness/evaluation sources | No state-of-the-art task-performance claim without controlled task-level evidence |

The local endpoint (`127.0.0.1:8080`, model `default-model`) was reachable on
2026-12-11 and produced the first paired live task-level results recorded in the
evidence log: Auto 9/9, Minimal 8/9 (the single failure was a scope-measurement
artifact — the harness's own `graphician.db` counted as an unexpected changed
file — fixed by excluding tool infrastructure from scope measurement). Continuation
calibration and goal-evaluator calibration against this endpoint remain open.

## Next verification priorities

1. Audit remaining large modules and current documentation against actual
   ownership and imports. File moves and passing path checks alone do not prove
   that responsibilities are well organized.
2. Decide whether sandbox profiles should hide the home directory, which still
   exposes readable files and Unix sockets. Preserve the distinction between
   sandbox commands and ordinary host tools.
3. Run longer goal-recovery evaluations and representative sustained runtime
   observations. Retain completed development units as regression obligations.
4. Controlled task-level comparison is recorded for three tasks against the live
   endpoint (2026-12-11: Auto 9/9 vs Minimal 8/9; per-trial profile, model, and
   workspace-hash provenance). Extend task coverage and run Auto continuation
   calibration and goal-evaluator calibration with independent graders, following
   the agent evaluation guide. Preserve model, task, and budget provenance.

Source ownership starts at
`packages/log-runtime/src/application/agent-runtime.ts` for runtime composition,
`packages/log-core/src/execution/provider/turn.ts` for provider retry policy,
and `packages/log-runtime/src/application/goals/goal-controller.ts` for goal
execution and recovery. The [system overview](./overview.md) maps the concern
directories behind the facade.
