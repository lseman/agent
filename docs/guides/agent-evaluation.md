---
title: Agent evaluation
description: Run executable harness checks and independently graded coding-task trials.
---

# Agent evaluation

`@logician/logician/evaluation` separates an agent's completion claim from the resulting
workspace state. A trial passes only when the process succeeds without a timeout
or artifact-capture failure and every independent grader passes.

## Offline harness regression suite

```sh
bun run eval:smoke
```

This command launches a scripted loopback provider and the real headless
Logician CLI. It exercises provider streaming, tools, file edits, verification,
and JSONL receipts in isolated workspaces. It makes no live-model API calls.

Five positive scenarios cover calculator repair, slug implementation, recovery
after a failed verification command, recovery after an empty reply, and AST-tool discovery followed
by repair. The discovery case checks that the initial request omits the AST
schema, the next request includes it after `search_tools`, and execution succeeds.
Three negative controls claim
completion while leaving a bug, adding an out-of-scope file, or changing the
fixture's tests. A fourth control hits the core turn limit and must emit a non-success
receipt. Two more controls check that length-truncated responses continue in
Auto and stop in Minimal when continuation is configured. Neither control edits
the fixture, so independent tests must still reject its completion claim.
A seventh control returns three empty replies. The run must fail after two retries,
with no blank assistant messages added to the requests.
The suite succeeds only when all positive cases pass and every
negative control is rejected for the expected reason. It also checks actual tool
counts, verification results, and complete terminal artifacts.

The command prints the temporary report location. To choose one:

```sh
bun packages/logician/tools/evaluation/smoke/run.ts /tmp/logician-harness-evaluation
```

The report labels these results `scripted-harness-reliability`. Positive trials
and negative controls are reported separately. A 12/12 result means the harness behaved as
expected in all twelve scenarios. This suite measures harness reliability.

To compare input cost across runs, check `taskCost` in `smoke-report.json`.
It totals provider requests and estimated input tokens across the five positive
scenarios, including retries. Each scenario lists `inputTokensByRequest` in
request order. Compare the same scenario across runs to see where context grows.
The evaluator uses the o200k_base tokenizer on serialized messages and tool
definitions. These counts exclude output tokens and provider-specific framing.
The scripted provider's usage fields are fixed placeholders.

## Contract-check coverage and external comparison

Research refresh, 2026-11-10: the abstract of
[Doc2Harness](https://arxiv.org/abs/2610.20344v1), submitted October 14, describes
freezing a candidate harness and testing it with scripted models in separate
containers. It checks model requests, disk changes, exit status, and command
output, with positive controls to reject vacuous passes. Only the abstract was
reviewed; its benchmark was not reproduced, and its scores do not evaluate
Logician.

A source audit of `packages/logician/tools/evaluation/smoke/suite.ts` and
`packages/logician/tools/evaluation/smoke/scenarios.ts` maps our current coverage as follows:

| Observable channel | Current smoke checks | Limit |
| --- | --- | --- |
| Model requests | Expected model/streaming mode, message roles/content, tool-call/result correlation, call count and selected continuation fields | Not a complete request-schema or cross-provider contract suite |
| Workspace state | Independent fixture tests and allowed-path grading | Small development fixtures; not held-out coding quality |
| Process result | Trial exit/timeout handling and terminal completion receipt | Does not establish behavior under every process failure |
| Output | JSONL metadata, terminal receipt, tool accounting, verification and recovery status | Not exhaustive assertions on every command's output text |
| Isolation | Fresh fixture workspace and scoped runtime settings | Host processes; not per-case container isolation or a frozen harness artifact |

The fixture-specific validator in
`packages/logician/tools/evaluation/smoke/request-contract.ts` contributes a requestContract
check and requestErrors diagnostics to each scenario. It permits parallel tool
results in either order, requires matching results for every call, and accepts
omitted content on tool-only assistant messages. It does not validate all content
part schemas, tool argument semantics, or arbitrary cross-provider replay rules.

## Runtime diagnostics

Subscribe to Node’s `diagnostics_channel` before starting the agent loop.
These channels are local to the process and omit prompt and tool argument contents.

| Channel | Payload |
| --- | --- |
| `logician.agent.phase` | Phase name, duration in milliseconds, outcome, turn ID and iteration. Provider time includes any retries. |
| `logician.agent.tools` | Turn ID and the names of tools added to or removed from the provider schema. The first observed set counts as additions. |

```ts
import { channel } from "node:diagnostics_channel";

const topic = channel("logician.agent.phase");
const record = (sample: unknown) => console.log(sample);
topic.subscribe(record);
try {
  await runTrial();
} finally {
  topic.unsubscribe(record);
}
```

## Goal recovery integration

```sh
bun test packages/logician/src/__tests__/application/goal-http-recovery.test.ts
```

These isolated subprocess tests use the real configured HTTP provider adapter
and public runtime interfaces. Both write a fixture, receive an unmet evaluation,
and interrupt an in-flight request. One cancels and flushes normally; the other
checks the admitted attempt on disk and kills the worker with `SIGKILL`, without
runtime cleanup or an explicit flush. A fresh process restores the crashed goal
paused, preserves its budget and checkpoint, and resumes only on explicit request.
Both check actual tool-result evidence, filesystem outcomes, upstream disconnect,
and the final saved objective/attempt count. The crash case covers process death
after attempt persistence, not power loss, interruption during an atomic rename,
or exactly-once external tool effects.
It makes no live-model calls and does not measure evaluator calibration or
sustained-duration reliability.

### Repeated recovery check

```sh
bun test --rerun-each 500 packages/logician/src/__tests__/application/goal-http-recovery.test.ts
```

The 2026-12-11 current-source run passed 1,000/1,000 cases in 219.59 seconds:
500 orderly interruption/disk-restore cases and 500 fresh-process SIGKILL cases.
Its log is `/home/seman/.cache/logician-validation/simplified-goal-recovery-1000.log`.
Assertions cover admitted attempt counts, restored checkpoints reaching the
scripted provider, final workspace files, persisted achieved state, and upstream
blocked-request cancellation. Scoped fingerprints from the preceding soak,
in-run observation, and post-run observation match across 952 source/manifest
files. They exclude native artifacts, external dependencies, non-src assets, and
symlinks; matching observations do not exclude a transient reverted edit.

This is repeated short-fixture evidence, not a sustained-duration or power-loss
experiment, live evaluator calibration, or a general guarantee against crashes.
The fixtures remove their temporary workspaces after each case.


## Sustained HTTP harness check

```sh
bun run bench:harness-soak -- 120 250
# Compact and recreate the runtime from disk history every 50 turns:
bun run bench:harness-soak -- 500 20 50
```

The optional arguments select turns (2–1000) and scripted provider delay in
milliseconds (0–10000). The default run takes about a minute. An isolated runtime
uses a loopback HTTP provider, executes one evidence-producing tool per turn,
and checks completion and idle state after each turn. It independently checks
the resulting step journal before reporting success.

An optional third argument enables compaction and disk-history restore at that
turn interval (zero disables it). At each boundary before the final turn, the
benchmark requests shake compaction, saves conversation history, stops the
runtime, and recreates it. The restored conversation must exactly match the
saved history, and the next HTTP request must contain the preceding step’s
completion evidence. System instructions come from the new runtime configuration.
The report records history hashes, recovery duration, token savings (including
no-op attempts), and provider confirmation. A recovery run with boundaries must
exercise at least one token-reducing compaction to pass. This tests orderly
runtime recreation; it does not simulate a process crash or restore a durable goal.

The printed temporary directory contains `soak-report.json` with request counts,
maximum serialized request size, compaction events, memory samples, file descriptor
counts where available, and event-loop lag. These measurements have no fixed
performance thresholds. Scripted delays do not measure model latency or quality;
a passing bounded run does not establish long-term memory stability or goal
recovery under prolonged use.

The soak sets an explicit fixture base prompt to avoid inheriting unrelated
ancestor instruction files from the temporary directory location. Plugin/session
context follows the fixture options recorded in the report. Resource commands
use an explicit fixture-owned artifact store. This is not a measurement of the
default coding prompt or its live-model quality.

The soak uses a scripted provider and the Minimal execution profile, with Auto
inference, todo policy, and optional capability services disabled. It exercises
normal HTTP/tool execution, compaction, orderly runtime recreation, and history
restoration. It does not directly exercise live goal grading, sandbox enforcement,
or the task-store and cache-specific behaviors covered by separate regressions.

Reports also record Bun/platform versions, Git commit/dirty status, and the
fixture’s actual runtime options. `source-manifest.json` lists SHA-256 hashes of
selected text sources under package `src` trees plus package/root manifests,
including untracked files. The report records aggregate start/end hashes and
fails if they differ. Symlinks, external dependency contents, native artifacts,
and non-`src` assets are excluded; this is a scoped source fingerprint rather
than a complete environment archive. Matching endpoint hashes cannot prove that
no transient edit occurred and was reverted during the run. Git metadata is
optional if its bounded read-only queries fail. Earlier reports predate these
provenance fields.

The latest 500-turn recovery run on 2026-11-10 passed 500 tool steps,
1,000 scripted HTTP requests, and nine provider-confirmed disk-history restores
in 256.029 seconds. File descriptors remained at 17 during sampling and were 14
after shutdown; event-loop lag p95 was 0.773 ms. Its 899-file scoped source
manifest matched at start and end. Report:
`/home/seman/.cache/logician-validation/soak-current-zRLxNf/logician-harness-soak-uThBw0/soak-report.json`. This is bounded fixture
evidence, with the limitations above; it is not a controlled performance
comparison with older runs.

## Real PTY input responsiveness

On a POSIX host with Python 3 and Bun installed:

```sh
bun run bench:pty-input -- --output /path/to/new-report-directory
```

Omit `--output` to create a new temporary directory (honoring `TMPDIR`). This
runs the real TUI stdin/InputBar, frame scheduling, layout, and render writes
inside a 120×40 pseudo-terminal. It measures acknowledgement receipt after each
render write using 20 warmup and 100 measured keys at 20 ms arrival spacing for
0, 600, and 2,500 synthetic transcript turns. Initial transcript rendering and
terminal-emulator painting are excluded. This is a component-level real-terminal
path, not a full application/model latency benchmark.

The report contains raw timing samples, Bun/Python/platform versions, driver and
probe hashes, and a scoped package-source/manifest fingerprint checked before
and after the run. Traces and `source-manifest.json` sit beside the JSON report.
Source scope excludes native artifacts, external dependency contents, non-src
assets, and symlinks; the driver/probe have separate hashes. Child shutdown has a
two-second grace period before SIGKILL. A missing acknowledgement, unexpected
input state, render crash, oversized trace, or changed source fails the run.
There is no universal latency threshold.

The 2026-12-11 observation measured p95 2.15 / 2.30 / 2.32 ms at
0 / 600 / 2,500 turns. All 300 measured keys passed state and render checks.
This is one local observation, not a controlled speedup over older measurements.
Report: `/home/seman/.cache/logician-validation/simplified-pty-input-final/pty-input-report.json`.

## Live model trials

Agent and command-grader `timeoutMs`, and trial `limits.wallTimeMs`, must be
integers from 1 to 2,147,483,647 milliseconds when supplied. Larger native-timer
delays can overflow; manifest validation and process launch reject them before
creating process output artifacts. Omitted deadlines retain their existing
runner defaults.

Configure the desired provider, model, and explicit permission policy, then run:

```sh
bun run eval:live
```

For a task selection, repeated trials, and explicit artifact paths:

```sh
bun packages/logician/tools/evaluation/cli.ts run \
  packages/logician/tools/evaluation/corpus/baseline.json \
  --trials 3 \
  --work-root /tmp/logician-live-workspaces \
  --output outputs/agent-eval-baseline.json
```

`corpus/smoke.json` is a one-task live-model sanity check; `corpus/baseline.json`
contains bug-fix, feature, and refactor tasks; `corpus/expansion.json`
(`logician-expansion-v1`) adds four medium tasks — pagination boundary bugs,
a quoted-field CSV parser, retry-loop deduplication, and a concurrency-pool
claim race. Each expansion task is digest-pinned, fails deterministically at
its fixture baseline, and was verified solvable within its `diff_scope`
allowed paths by a reference solution. A live run uses the configured
provider and can incur its normal inference costs. Headless execution does not
approve interactive permission requests: configure rules that allow the tools
required by these trusted fixtures. Blocked core outcomes produce non-success
terminal receipts and exit codes.

The current configured local endpoint was unavailable during the 2026-11-10
verification pass. No new live-model score is claimed. The toy baseline is
also too small to establish general coding quality; `corpus/expansion.json`
addresses part of that gap, but longer tasks and held-out acceptance checks
are still needed before drawing release conclusions.

## Compare harness policies without overstating results

Keep scripted reliability, runtime performance, and live task quality as separate
claims. A passing soak establishes its declared invariants for its recorded
fixture and duration; it cannot establish that Auto solves more tasks than Minimal.

Before a live comparison, freeze the source revision/fingerprint, provider model
and version where available, endpoint configuration, task fixtures, permissions,
tool inventory, and graders. Compare Auto and Minimal on the same tasks with the
same time, token, and attempt budgets; explicitly report any budget the runner
cannot enforce or measure. The current runner enforces wall time and rejects corpus token/cost limits
because it cannot enforce them.
Use fresh workspaces for every trial, repeat trials, retain terminal trajectories
and independent grader evidence, and report failures/timeouts as outcomes.

| Question | Evidence required | Current limitation |
| --- | --- | --- |
| Does the harness honor lifecycle contracts? | Scripted positive/negative controls and cancellation/recovery regressions | Does not establish model capability |
| Is the runtime responsive under sustained use? | Source-pinned soak, memory/FD/lag samples, bounded workload description | Minimal fixture omits optional feature policies |
| Does Auto improve outcomes over Minimal? | Paired repeated trials with matched budgets, frozen model and independent graders | No live comparison while the endpoint is unavailable |
| Does a policy generalize? | Acceptance tasks and graders held out from policy tuning, reported separately | The small public toy corpus is a development check |

Keep development tasks separate from release acceptance tasks. Do not tune a
policy against acceptance grader feedback and then count those tasks as held-out
evidence. Change one policy at a time when attributing a gain; include the simpler
baseline even when a more elaborate harness appears promising. This is an
evaluation protocol, not a claim that the current CLI automatically provisions
held-out graders or enforces all matched budgets.

This protocol is informed by the October 2026
[Apple research summary](https://machinelearning.apple.com/research/harness-autonomous-ml-engineering),
which reports no benefit from more elaborate harnesses on its MLE benchmarks
under equal time and backbone conditions, and the abstract of
[Rethinking the Evaluation of Harness Evolution for Agents, v4](https://arxiv.org/abs/2607.12227v4),
which motivates matched-budget baselines and held-out evaluation. These are
setting-specific findings, not measurements of Logician. Only the summary and
abstract were reviewed here; their full methods were not audited or replicated.
[Anthropic's interface design account](https://www.anthropic.com/research/managed-agents)
also motivates keeping durable session state, loop policy, and execution adapters
independently replaceable; that is an architectural inference for this project,
not evidence that a hosted-service performance result transfers to Logician.

## Fixtures and isolation

Validate corpus structure without executing an agent:

```sh
bun packages/logician/tools/evaluation/cli.ts validate packages/logician/tools/evaluation/corpus/baseline.json
```

Fixture paths are relative to the corpus file. Every CLI trial gets a fresh
workspace by default; `--workspace` overrides the **fixture source**, not the
execution directory. Provisioning preserves prior trials and source edits.
`--work-root` controls where fresh trial directories are created.

Git fixtures are exported from the recorded commit tree. Dirty and untracked
source edits do not become part of that fixture. `sha256:` fixtures are checked
against their content digest before execution. Each prepared directory gets a
clean local Git baseline. Wall-time limits terminate the subprocess group.
Token and cost limits are rejected until enforced implementations are available;
they must not silently imply a budget guarantee.

The task prompt is appended to the agent command. `{logicianEntry}` resolves to
the current TUI CLI entry point; `{logicianRoot}` resolves to the repository root.
Task and grader IDs, command arguments, timeouts, and scope limits are validated.

## Independent grading and artifacts

Command, literal file-content, file-absence, and diff-scope graders are supported.
File graders reject paths that escape through symlinks. Scope graders using
`baseRef: "HEAD"` compare host-owned snapshots taken before and immediately after
the agent, detecting untracked, ignored, committed, deleted, and mode changes.
Grader-generated files are not attributed to the agent. Runtime metadata and
dependency directories (`.git`, `.logician`, `node_modules`) are excluded; this
is evaluation evidence, not an operating-system security sandbox.

Reports keep `agentDeclaredComplete` separate from `environmentGradedPass`.
They include fixture digest, before/after file snapshots, grader digest, command,
metrics, and a best-effort settings snapshot. The terminal receipt supplies the
observed model and tool counters. A settings-file snapshot does not prove every
live setting when project or environment overrides exist.

The sibling `.artifacts` directory contains the complete emitted JSONL stdout
and a separate stderr log. In-memory previews stay bounded; they are not used as
a replacement for those full artifacts. Files are created privately and are not
overwritten by a later trial.

`replayTrial()` re-grades a post-run workspace and recorded stream without running
the agent again. Pass the saved `provenance.workspaceBefore` baseline (and, when
needed, `workspaceAfter`) for scope grading; missing baseline evidence fails that
grader. Replays are labeled separately from execution trials. They cannot prove
that a new model or harness version performed the original work.

This split between transcript, final environment state, and negative controls
follows [Anthropic's agent evaluation guidance](https://www.anthropic.com/research/demystifying-evals-for-ai-agents).

## Multi-file and conversation reliability trials

```sh
bun run eval:reliability
```

This opt-in live-model suite runs three independent trials per task using the
configured provider. One task repairs price parsing, order arithmetic, and receipt
formatting across three source files. Another uses the same harness for 25 user
turns and checks whether an acceptance requirement from the first turn survives
until implementation. Its JSONL metadata accumulates tool calls, permission
requests, compactions, and retries across the whole conversation. Failure on an
earlier turn ends the trial and releases the runtime.

The supplied tests cover examples; additional command graders check rounding,
validation, overflow, and the early requirement after the agent exits. These
grader programs stay in the host corpus rather than the copied fixture. This
separates supplied tests from grading, but does not provide a security boundary
against an agent that can read the host checkout. These are development tasks,
not an external held-out benchmark or evidence of general coding superiority.

To select a task, control repetition, or choose an artifact directory:

```sh
bun packages/logician/tools/evaluation/cli.ts run \
  packages/logician/tools/evaluation/corpus/reliability.json \
  --task order-totals-multifile --trials 5 --output outputs/reliability.json
```

Offline grader controls check the original broken fixture, a valid reference
implementation, a permissive-parser mutant, and a forgotten-requirement mutant.
Every `corpus/reliability.json` task pins its fixture with a `revision` content
hash that `fixtureDigest` recomputes over the whole fixture tree, so editing a
fixture file for any reason — including comments — requires re-pinning that
`revision` in the same change:

```sh
bun test packages/logician/tools/evaluation/__tests__/reliability-corpus.test.ts
```

## Performance regression gates

```sh
bun run perf:check
bun run perf:soak
```

The quick CI check limits the static workspace import graph (3 modules for the
truncation utility and 145 for default tools), fresh-process import p95 (500 ms),
and import process RSS p95 (256 MiB). Structural counts are deterministic; timing
and memory limits have headroom for shared CI runners. They catch large
regressions and do not establish an end-to-end startup target.

The scheduled Linux check adds 120 scripted HTTP turns with mixed resources and
compaction/restore every 20 turns. It requires every turn to verify and bounds
turn p95 (2 s), event-loop lag p95 (250 ms), stop time (5 s), retained heap growth
(96 MiB), retained RSS growth (256 MiB), and retained file descriptor growth (4).
Retained growth compares the first measured turn with the final stopped process;
heap/RSS use the existing final forced-GC sample. Conversation state legitimately
grows, so these limits are broad regression budgets rather than a leak proof.

Both commands write `outputs/performance-report.json`; CI uploads it even when a
budget fails. The scheduled workflow also supports manual dispatch. Neither
check contacts a live model provider.
