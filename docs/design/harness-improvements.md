# Harness improvements

## Sustained mixed runtime and input observations

The 2026-11-10 follow-up ran 600 verified Minimal-profile turns through a
scripted loopback HTTP provider in 316.309 seconds: 1,200 requests, 60 foreground
2 MiB captures, 75 persistent-shell captures of about 1 MiB, 200 background jobs,
15 direct-process cancellations, and two disk-history restores. Every tool and
recovery assertion passed. Restored evidence reached the provider, and manual
compaction saved tokens at both restores. Optional integrations remain disabled
as recorded in the report; this is not live-model task quality evidence.

| Observation | Measured result |
| --- | --- |
| Runtime event-loop delay | p95 0.60 ms; maximum 60.38 ms |
| Direct-process cancellation | 15 checks; p95/maximum 2.63 ms |
| Parent-process descriptors | 17–21 sampled during work; 14 after shutdown |
| Completed-task retention | Maximum 64 records; 8 metadata evictions across three runtime instances |
| Sampled runtime-reported JS heap | 10.9–39.0 MiB; middle/last block medians 31.0/30.0 MiB |
| Sampled RSS | 132.9–188.6 MiB; block medians 160.6 → 169.0 → 175.7 MiB |
| Workload files | 198.8 MiB, including 195.0 MiB of verified retained large output |

The JS heap cycled and descriptors did not show a growing trend, but RSS did
not demonstrate a clear plateau. A separate post-shutdown forced-GC diagnostic
is labeled in the report and is not part of the workload's normal-GC samples.
RSS retention remains a profiling target; these observations do not prove leak
freedom, a process-wide memory bound, or multi-hour stability. Disk growth here
is largely intentional retention rather than evidence of a leak.

Separately, 200 HTTP goal-recovery checks passed in 35.26 seconds: 100 orderly
interruptions/restores and 100 SIGKILL/fresh-process restores. These repeat the
canonical-evidence assertions; they are not a long-duration goal quality run.
A real Unix PTY drove the TUI's InputBar, render scheduling, layout, and frame
writes at 120×40 cells using 20 warmup and 100 measured keys per transcript
size, with 20 ms between keys. Input-to-render-write acknowledgement p95 was
1.65/1.43/1.42 ms at 0/600/2,500 synthetic turns. This excludes terminal-emulator
painting and uses synthetic transcript content rather than a full application
session. The separate synchronous input/layout benchmark also completed.

The existing Node/tsx keystroke command failed while importing the Bun-native
binding. Its package command and shebang now use Bun, and the canonical command
was rerun successfully. Those are the only source-manifest differences after
the main soak; runtime source files stayed unchanged. The measurement recorded
matching start/end scoped fingerprints across 914 inputs. Native binaries and
external dependency contents remain outside that fingerprint's coverage.

The first 40-turn pilot verified all turns but failed its manual-compaction
coverage requirement; the final 60-turn pilot passed with token reduction,
restoration, and cancellation. Both logs are preserved. The extended benchmark
now accepts a `mixed` workload argument and records memory, disk, descriptors,
turn/tool/cancellation latency, and separately labeled shutdown/GC observations.
Goal workers now keep temporary files inside their test-owned directory.

Artifacts are under `/home/seman/.cache/logician-validation`:
`sustained-resource-summary.json`, `sustained-resource-observations.png`,
`logician-harness-soak-vdfX3J/soak-report.json`,
`resource-pty-results/pty-input-report.json`, and
`resource-goal-recovery-100.log`. Full CI passes with 2,193 Bun plus 71 EoH tests
(2,264 total), zero failures. CI log: `sustained-resource-validation-ci.log`.

## Account for aggregate runtime resources

The follow-up audit adds admission and retention budgets around the output
limits below. Background registries admit at most 16 live or launching tasks
per runtime and keep 64 completed records. Pending launches reserve capacity
before bash starts; closed processes retain their admission slot until their
capture and log streams settle. Only completed records are evicted, and their
files remain intact. Task registries now follow the runtime's process scope,
preventing cross-runtime inspection through manage_task. Log directories use
unique names, task metadata is bounded, and stdin queues reject writes above
1 MiB. The list result includes resource counters and completed-record evictions.

Persistent shell pools admit 16 sessions per runtime, with a process-wide cap
of 64 shells. Background task admission has a separate process-wide cap of 64.
Existing shells remain usable at capacity; shell execution stays busy until
output persistence settles. Admission rejects extra work before launching it.

Process-owned capture files share reservations for 256 MiB and 4,096 files,
including background log copies, with a 64 MiB limit per file. Retention fails
explicitly at capacity. A successful artifact transfer updates the backing
path and removes the temporary duplicate before releasing its reservation.
Preserved paths remain charged; arbitrary external deletion does not
automatically reclaim process reservations. Historical temp files from earlier
processes are outside this process-lifetime budget.

Workspace artifact persistence accounts for existing files across sessions,
including temporary files left by interrupted writes. The default budget is
512 MiB and 4,096 filesystem entries, including directories. Writes serialize
admission and persistence within a process, with at most 16 pending writes and
64 MiB of reserved payloads. Copies read no more than their admitted source size,
failed writes remove their temporary files, and named local writes share the
same workspace policy. Existing artifacts are never deleted to make room;
quota failures preserve the command's capture and report the retention error.
This is application accounting, not an OS quota: concurrent other processes or
external writers can change workspace usage outside its admission lock.

Ordinary file reads now use a bounded binary reader with an 8 MiB limit,
including files that grow during reading. Oversized reads fail before edit
snapshots are recorded. Regression checks cover concurrent session writes,
restored usage, queue overload, failed-copy cleanup, byte/file reservations,
task finalization, runtime isolation, history eviction, shell admission,
stdin limits, and capture fallback. These limits do not bound conversation
archives, all caches, arbitrary host-tool effects, or total process RSS.
Full CI passes with 2,193 Bun tests plus 71 EoH tests (2,264 total), including
types, lint/formatting, dependency/cycle checks, and documentation source paths.
Log: `/home/seman/.cache/logician-validation/aggregate-resource-limits-final-ci.log`.

## Bound command output retention and artifact retrieval

The 2026-11-10 runtime-limit audit closed full-output reloads during bash
completion and background status inspection. Minimization now admits at most
1 MiB of input; larger captures bypass it. Truncated captures are copied into
artifact storage without decoding them into the JavaScript heap. Failed
original retention leaves the original output intact instead of replacing it
with a minimized result whose source is lost.

OutputAccumulator validates positive integer limits, decodes oversized incoming
chunks in 64 KiB slices, and caps pending disk writes at 1 MiB. Foreground,
background, sandbox, direct-command, and persistent-shell capture pause their
stdout/stderr sources while capture sinks drain. Background capture coordinates
both its log stream and accumulator before resuming. Unpausable overload and
disk errors fail capture explicitly rather than allowing unbounded queues or
unhandled stream errors. Background tasks close spill streams on completion and
expose retention errors; status uses bounded previews and full-stream counters
instead of loading logs or retaining a second newline-unbounded line buffer.

Numeric local artifact reads now enforce their 8 MiB selection limit before
materializing content. Raw reads share that limit; line selections scan skipped
data in 64 KiB chunks, honor cancellation, and reject oversized selections.
Inclusive line ranges no longer include an extra line. Named local resources
also use bounded reads, including when the file grows after its initial stat.

Regression checks cover fast 4 MiB foreground/background/persistent output,
continued shell usability, capture overload and early disk failures, intact
artifact copies, UTF-8 boundaries, newline-dense input, skipped 2 MiB lines,
and full/raw/selected reads of artifacts larger than 8 MiB. An additional real
bash check retained exactly 16,777,216 bytes with a 51,338-byte result preview.
Full CI passes with 2,178 Bun tests plus 71 EoH tests (2,249 total), including
types, formatting, lint, dependency/cycle checks, and documentation source paths.
The local log is `/home/seman/.cache/logician-validation/runtime-limits-backpressure-ci.log`.
These are per-capture bounds, not a process-wide memory bound or storage quota:
aggregate task/session counts, retained artifacts, ordinary filesystem/tool
reads, and longer-duration memory behavior require separate accounting.

## Share observer failure isolation with transcript notifications

Transcript change notifications now use core's shared notifyObserver helper.
The old local try/catch protected synchronous callbacks but left async
rejections unhandled. Invocation stays synchronous, listeners are not awaited,
and state updates and unsubscribe semantics retain their contracts. Observers
still own their ongoing work and cancellation.

The new regression failed before the fix and covers synchronous and async
failures, immediate healthy-listener updates, unsubscribe, and retained turns.
All 39 transcript tests pass. Full CI passes with 2,150 Bun plus 71 EoH tests
(2,221 total), including type, dependency, cycle, and documentation gates.
The passive-observer architecture section now includes transcript listeners.

## Refresh real-CLI smoke and repeated goal recovery on current source

The refreshed scripted smoke run matched 9/9 expected outcomes: three positive
trials and six controls, 29 provider calls total. Every scenario's fixture
request-contract check passed with no request errors; Auto continued its
truncated response and Minimal stopped. Report and individual trajectories:
`/home/seman/.cache/logician-validation/smoke-current-d2x7Gm/smoke-report.json`.
This remains a small host-process fixture suite, not a model capability score
or frozen/containerized benchmark. Source was held unchanged during the run.

The goal HTTP recovery fixture then passed 100/100 checks in 19.27 seconds:
50 orderly interruption/disk restores and 50 SIGKILL/fresh-process restores.
Log: `/home/seman/.cache/logician-validation/goal-recovery-repeat-current.log`.
This covers admitted-attempt persistence and canonical evidence; it does not
establish long-duration reliability, power-loss safety, exactly-once external
effects, or live evaluator calibration. The local model endpoint at 127.0.0.1:8080
still refused connections. Local reference revisions remain pi ea1cfcc4c and
oh-my-pi 21f1188cf8; no upstream freshness claim is made. Latest full CI remains
2,220 passing tests; this turn changes evidence documentation only.

## Settle bash completion when asynchronous result preparation rejects

Bash's one-settlement owner now observes synchronous and asynchronous callback
failures. Previously its void callback interface accepted an async output
preparation function but ignored the returned promise, allowing rejection to
leave the tool call unresolved. The failure path now returns isError with a
preparation diagnostic, retaining the known exit code and signal. Successful
commands, timeout/abort messages, and background handoff retain their contracts.

A fresh subprocess injects a rejected capture flush without mutating the host
test process. Before the fix it reached the three-second observation deadline;
afterward it exits normally with the expected failed tool result and actual
command exit code 0. All 19 focused bash tests pass. Full CI passes with 2,149
Bun plus 71 EoH tests (2,220 total). The failure receipt does not promise partial
output recovery when output preparation itself has failed.

## Preserve bash results when artifact retention fails asynchronously

The truncated-output artifact helper now awaits registry.save inside its
try/catch. Returning the promise previously let asynchronous storage rejection
escape the intended null fallback. Failed artifact copying now leaves the
completed capture path in the model-visible truncation notice instead of
discarding the command result or advertising an unavailable local artifact.

A real filesystem fixture places a file where the artifact directory belongs.
The output-preparation regression failed with ENOTDIR before the fix. It now
checks nonzero status text, retained tail, and the complete readable capture;
the same fixture exercises a successful real bash command through truncation
and verifies completed status and its fallback path. All 18 focused bash tests
pass. Full CI passes: 2,148 Bun and 71 EoH tests (2,219 total). This covers
artifact-copy failure, not arbitrary output-preparation failures or bounded
memory for full-output reads.

## Give bash output preparation one owner

Bash's completed-output pipeline now lives in tools/bash/output.ts: capture
flush, minimization, original-output artifact retention, truncation references,
exit-status formatting, and BashDetails. Execution crosses one prepareBashOutput
interface; process tracking, background handoff, persistent terminals, and batch
scheduling retain their existing owner. The public BashDetails export remains
compatible. This is responsibility extraction, not a throughput improvement.

All 17 bash/minimizer tests passed after extraction. The first full CI run read
empty PID files in two verification process-tree fixtures. Those fixtures
hardcoded /tmp; they now honor node:os tmpdir and the configured private TMPDIR.
A subsequent small /tmp write succeeded, so quota exhaustion is not established
as the exact cause of those failures. Both CI logs are retained. All 22 affected
bash/minimizer/verification tests and the final full CI pass: 2,147 Bun plus
71 EoH tests (2,218 total), including dependency and cycle gates. The architecture
guide records output ownership; documentation checks cover 76 references across
30 pages and 875 source files.

## Validate SDK deadlines at configuration and construction

Legroom and Memoriam deadline schemas now require integer milliseconds from
1 to 2,147,483,647. JsonlWorker validates that same range before lazy process
startup and retains the validated timeout instead of rereading caller-owned
options. Omitted values retain the 30-second default. Invalid file configuration
is ignored through existing config validation; invalid direct construction
throws. This prevents native-timer overflow from silently changing the deadline.

The constructor regression failed before the fix. Twenty-eight focused schema
and SDK tests pass, including invalid fractional/nonfinite/out-of-range values
and accepted endpoints. Existing config handling can silently ignore nonfinite
values; this change does not alter that diagnostic policy. Full CI passes with
2,147 Bun plus 71 EoH tests (2,218 total). Configuration documentation records
the accepted range and distinct config-loader/direct-constructor behavior.

## Unify core settings propagation after auditing Auto routes

The current RuntimeConfiguration audit found all eight ordinary core toggles
already propagated: guards, duplicate/failure guards, progress stop,
continuation, retry, RTK proxy, and proactive compaction. A second handwritten
allowlist duplicated the accepted toggle contract. That list is removed; after
capability-owned branches return, remaining settings use patchCore to update
runtime config and the live session together. Temperature now uses that same
owner. Compaction retains its additional controller and replacement-session
snapshot updates; tool availability and SDK enablement retain their own owners.

Fourteen existing runtime-settings/configuration and execution-profile tests
pass, including live RTK changes, compaction snapshots, steering retention,
invalid-patch admission, and active-turn versus next-turn continuation behavior.
Full CI passes unchanged at 2,145 Bun plus 71 EoH tests (2,216 total). No new
setting or behavior is introduced. This routing audit does not complete the
broader capability integration audit or establish live Auto calibration.

## Escalate SDK worker disposal after the grace period

SDK generation disposal is now idempotent and sends SIGKILL after a two-second
grace period if its child remains running after SIGTERM. Child closure clears
the unreferenced escalation timer. Repeated error/close events do not repeat
settlement or install duplicate timers. This applies to explicit close and
timeout retirement through the existing shared disposal owner.

A real worker ignores SIGTERM and holds its event loop open after stdin closes.
The regression failed before the change and now verifies that child exits.
All 12 focused SDK tests pass, and full CI passes with 2,145 Bun plus 71 EoH
tests (2,216 total). This targets the worker child, not arbitrary descendants;
the synchronous close interface still does not await exit. The architecture
guide now states those limits alongside the escalation contract.

## Recover from blocked SDK generations and keep transport tests offline

JsonlWorker request timeouts now dispose their process generation and reject
all pending requests on it. Previously the timed-out request was removed but
the serial SDK process could remain blocked and accept later requests that
could never execute. New requests now start a fresh generation; operations are
not automatically replayed. Existing initialization and late-exit isolation
contracts remain in place. Disposal sends SIGTERM; this change does not add a
drained shutdown or escalation guarantee for a process that ignores it.

A real blocked JavaScript worker regression failed before the change and now
verifies pending failures followed by a successful request from a different PID.
All 11 focused SDK tests pass. The first full CI again hit the existing real
Legroom passthrough test's five-second timeout. Inspection found that passthrough
still counts tokens, and tiktoken's default cache lives under TMPDIR: fresh CI
temporary directories can cause a network vocabulary download. This explains a
test dependency; it does not prove the precise cause of each earlier timeout.

That transport test now uses an explicit real byte-tokenizer fixture and forbids
tokenizer file downloads. It retains the real Python SDK, token-counting path,
Unicode passthrough, and empty-message checks; it does not verify model-specific
token counts. Final full CI passes: 2,144 Bun and 71 EoH tests (2,215 total).
Both CI logs remain in the validation cache. The worker ownership guide records
the timeout recovery contract.

## Release evaluation artifacts when process launch throws

Evaluation process capture now closes artifact descriptors from one outer
finally block. Previously a synchronous child-process spawn error rejected the
promise before its close handler existed, leaking both already-open artifacts.
The same cleanup covers second-artifact open failure and ordinary completion;
both closes are attempted even if the first throws.

A Linux regression inspects only descriptors pointing to its own temporary
artifact directory. It failed with two leaked descriptors before the change.
It now covers invalid command/argument spawn errors, second-open failure, and
an asynchronous missing-executable error. Fourteen process/integrity tests pass.
The first full CI run hit the existing Legroom worker's five-second timeout;
the focused combination passed, followed by a full unchanged-source rerun with
2,143 Bun and 71 EoH tests (2,214 total), zero failures. Both CI logs are retained
under the private validation cache. The observed timeout remains an intermittent
test-reliability issue, not a resolved defect or evidence of a model-quality gain.

## Reject evaluation deadlines that overflow native timers

Refreshed primary guidance on 2026-11-10: Google's September 9 article
[The Anatomy of Harness Engineering](https://developers.googleblog.com/the-anatomy-of-harness-engineering-how-to-evaluate-iterate-and-guard-ai-coding-agents/)
describes behavioral checks of observable execution alongside end-to-end
evaluations. Applying that distinction here prompted an audit of evaluation
budget enforcement; this is an engineering inference, not replication of a
reported performance result.

Evaluation manifests previously accepted positive safe integers beyond native
timer capacity. Those delays could overflow into near-immediate timeouts.
Agent/grader timeoutMs and wallTimeMs now share the same 1–2,147,483,647 ms
contract with direct process execution. Validation precedes process artifacts
and launch, and omitted values retain existing runner defaults.

Thirteen focused process/integrity tests pass: all three manifest deadline
locations reject invalid ranges, valid endpoints are accepted, and an invalid
direct-process budget creates no output artifact. Full CI passes with 2,142 Bun
and 71 EoH tests (2,213 total). No live task-quality improvement is claimed.

## Wait for the paused goal checkpoint before completing its command

The explicit /goal pause command now waits for its queued save after draining
goal work. Previously it could return while the paused snapshot was still
pending, unlike the clear command's persistence acknowledgment. Synchronous
interrupt/pause callers retain their existing behavior and explicit flush path.
Save failures retain the existing persistence-warning handling.

A gated store regression verifies the command stays pending while storage still
holds active state, then completes after paused state is saved. It failed before
the fix. All 22 goal-controller tests pass, and full CI passes with 2,140 Bun
plus 71 EoH tests (2,211 total). This acknowledges queued-save completion, not a
new power-loss durability guarantee.

## Separate sandbox isolation policy, execution, and tool adaptation

Sandbox internals now have concrete owners: isolation.ts owns profile validation,
Bubblewrap mounts/namespaces, and environment filtering; execution.ts owns host
versus isolated dispatch, temporary-home lifetime, and cleanup. sandbox.ts owns
arguments, user defaults, timeout admission, and result formatting. Existing
profile, builder, detection, and result exports remain available from the public
tool module. Internal modules do not import that adapter back.

All 33 existing sandbox tests pass through the preserved public interface,
including real process cancellation, isolated timeout, output capture, workspace
mounts, credential filtering, policy enforcement, and status lifecycle checks.
Full CI passes: 2,139 Bun and 71 EoH tests (2,210 total), including dependency
and cycle checks. No new behavior or isolation guarantee is claimed. The runtime
architecture guide now records ownership and source locations.

## Track sandbox status work through cancellation

SandboxCommand now shares one tracked execution helper for status checks and
command runs. Status refresh passes its controller signal to the shared bounded
Bubblewrap probe; cancelling a status waiter does not terminate another caller's
probe. Status work contributes to isActive, cancellation drains its waiter, and
cancelled checks cannot publish a late notice. Admission after shutdown remains
closed. The shared probe itself retains its existing five-second bound.

New tests cover cancellation during a probe that returns after abort, immediate
cancellation before probing, a later successful check, and closed admission.
All 11 command/detection tests pass, including real shared-probe cancellation
coverage. Full CI passes with 2,139 Bun and 71 EoH tests (2,210 total). This
change does not claim cancellation of an uncooperative injected detector or alter
sandbox isolation policy.

## Explain sandbox signal termination

Sandbox results now include a model-visible signal diagnostic when a command
terminates by signal. Previously the structured details recorded SIGTERM while
the visible content could contain only partial output. Timeout and user-abort
messages retain precedence over the signal used to terminate those processes.

A real host command prints a marker and terminates itself with SIGTERM. Its
regression failed before the change and now passes. Existing real cancellation
and isolated timeout tests also assert their specific messages take precedence.
All 31 focused sandbox tests pass. Full CI passes with 2,137 Bun and 71 EoH
tests (2,208 total), including static gates. Isolation policy is unchanged.

## Expose sandbox command exit codes to the model

Nonzero sandbox exits already set isError and structured exitCode, but the
model-visible status suffix was unreachable because all nonzero exits have
failed status. The suffix now includes the exit code for these failures while
preserving command output and existing timeout/abort messages.

A real host-profile regression covers both silent exit 7 and diagnostic output
followed by exit 7. It failed before the fix. All 30 focused sandbox tests pass;
full CI passes with 2,136 Bun and 71 EoH tests (2,207 total). This reporting fix
does not change sandbox isolation or execution policy.

## Repeat sustained HTTP recovery after observer fixes

The 500-turn soak passed after the passive-observer changes, with source held
unchanged throughout the run. It verified 500 tool steps and 1,000 scripted HTTP
requests in 256.029 seconds, including nine provider-confirmed disk-history
restores. The 899-file scoped source manifest matched at both endpoints:
`fdc8538f452c51b05261b9d6f2e216f4d5bddf4a96e05b86ffdacd40504ab8a1`.

All 51 FD samples were 17, falling to 14 after shutdown. Heap samples started
at 6.18 MiB, ended at 14.93 MiB, and peaked at 25.88 MiB. Event-loop lag p95
was 0.773 ms and maximum 25.992 ms; maximum request size was 73,319 characters.
The report recorded 183 compaction notifications. Three manual maintenance
compactions saved tokens; six were no-ops. Bun 1.4.4 ran on Linux x64.

Report and source manifest are retained at
`/home/seman/.cache/logician-validation/soak-current-zRLxNf/logician-harness-soak-uThBw0/`.
This scripted Minimal workload disables optional feature policies and does not
establish live model quality, sandbox isolation, Auto quality, goal calibration,
or a controlled performance improvement. Latest full CI remains 2,206 passing
tests; this evidence update changes documentation only.

## Preserve task commits and diagnostics across asynchronous observer failures

Task-store notifications now use the shared passive-observer helper. It accepts
an optional error sink, invoked under the same isolation rule, so task listener
failures retain their existing console diagnostic. Listener-specific phase and
transition copies remain inside the protected invocation. Mutation/storage
failures retain their own behavior; only post-commit observers use this path.

A regression failed before the fix and now verifies async rejection leaves the
task committed, allows the next listener to run, and records the original error.
All 42 focused task, goal, and event tests pass, including existing snapshot-copy
checks. Full CI passed with private TMPDIR: 2,135 Bun tests plus 71 EoH tests
(2,206 total), zero failures, including static and documentation gates. Scratch
was removed; callback work itself is still owned by each observer.

## Share passive-observer isolation with goal state

Core now owns notifyObserver for passive one-payload callbacks. It catches
synchronous exceptions and observes promise/thenable rejections without awaiting
completion. Runtime event delivery and GoalTracker use that one implementation.
A narrow observers package entry avoids requiring the full core barrel at those
call sites. Active hooks and decision-bearing callbacks retain their contracts.

The new goal test covers asynchronous failures in both legacy and subscribed
observers through set, pause, resume, and achievement, while a healthy observer
sees all four transitions. All 35 focused goal/event-bus tests pass. Full CI
passed with private TMPDIR: 2,134 Bun tests plus 71 EoH tests (2,205 total), zero
failures, including type, dependency, cycle, and docs gates. Task scratch was
removed; passive observers still own cancellation of their own ongoing work.

## Isolate asynchronous runtime observer failures

The runtime event bus now observes promise/thenable results returned by passive
subscribers and handles rejection under its existing client-fault isolation
policy. Replay and live delivery still invoke callbacks synchronously and do not
await observer completion. Active extension hooks retain their own contracts.

The checked-out pi and oh-my-pi references remain at ea1cfcc4c and 21f1188cf8;
their extension runners await handlers and catch failures. That comparison led
to this separate passive-observer audit, not a claim that their active-hook
semantics should be copied to runtime notifications.

A regression fails on the original bus and passes with the change, covering
replay, live rejection, healthy subscriber order, and subsequent delivery. All
14 event-bus tests pass. Full CI passed with private TMPDIR: 2,133 Bun tests plus
71 EoH tests (2,204 total), zero failures, including static and docs gates. The
fresh scratch directory was removed; logs remain under the task validation cache.

## Verify active-turn Auto snapshots and next-turn policy updates

A real AgentSession test now gates the first provider response while changing
Auto to Minimal. The current turn retains Auto continuation and finishes its
second request; the next truncated response stops in Minimal. A later Auto turn
with continuation explicitly disabled stops after one request. Assertions check
provider counts and final message contents across the same session. Existing
production snapshot logic passes without changes.

Full CI initially failed only when the bundled-prompt executable test hit EDQUOT
under /tmp. The test had already cleaned its failed artifact. Final CI ran with
a fresh private TMPDIR on the workspace filesystem and passed: 2,132 Bun tests
plus 71 EoH tests (2,203 total), zero failures, including static and documentation
gates. The fresh scratch directory was removed afterward; older reports and
unrelated temporary artifacts were preserved. Log:
/home/seman/.cache/logician-validation/auto-snapshot-ci.log.

This verifies profile/continuation snapshot behavior, not every mutable setting
or live Auto task quality. The broader settings audit remains open.

## Verify completion prompt messages across the real kernel boundary

A focused integration file now checks explicit system/user/assistant prefixes,
multiline content within a role, plain multiline user content, literal newline
escape text, and dollar sequences against the actual HTTP request body. Existing
production parsing passes without modification. The evaluation-kernel page now
shows the message-boundary contract and keeps model instruction-following outside
that claim.

Full CI passed: 2,131 Bun tests plus 71 EoH tests (2,202 total), zero failures,
including static and documentation gates. The local model endpoint was also
rechecked and still refused connection, so live quality/calibration remains
unavailable; the passing loopback fixture is not a live-model result.

## Give provider and evaluation architecture dedicated homes

Provider request contracts and evaluation-kernel behavior now have separate
architecture pages and sidebar entries. The durability page retains its provider
section anchor as a pointer and adds a kernel pointer, while the overview links
to both homes. Existing deadline, framing, cancellation, parse-status, consumption,
and live-config claims moved into grouped sections without changing runtime code.
The evaluation page keeps host-execution, reset, retention, and schema limits
explicit alongside ownership.

The production VitePress build passed with page rendering and link checks. Biome
checks the changed navigation config. The documentation source audit now verifies
71 references across 30 current pages against 868 source files. Latest full runtime
CI remains the preceding 2,201-test run; no runtime suite was rerun for the prose
and navigation changes.

## Wire default completions to live runtime model configuration

Default completion construction previously supplied only a kernel manager, leaving
its endpoint empty and model fallback disconnected from the running agent.
AgentRuntime now supplies a configuration getter through ToolRouter and the
default-tool factory. Completion snapshots it at invocation, and the builder uses
the selected runtime model unless the request overrides it. Static standalone
configuration remains supported. The config type lives with the completion
request contract, avoiding a reverse dependency from programs into tool adapters.

The real AgentRuntime regression failed before the fix. It retains one default
completion tool instance, calls a first loopback endpoint/model, switches the
runtime selection, and verifies a second endpoint/model receives the next request.
All nine focused tests pass. Full CI passed: 2,130 Bun tests plus 71 EoH tests
(2,201 total), zero failures, including type, cycle, dependency, and docs gates.
This verifies endpoint/model wiring, not authentication support or live quality.

## Add explicit release of retrieved completion results

Wait now accepts a validated optional consume boolean, default false. With true,
it collects results in input order, prints their serialized output, and removes
only requested handles from the persistent kernel registry. Duplicate requested
handles are collected before deletion. Tool metadata explains when to consume;
ordinary waits preserve their previous retention behavior. The literal serializer
now includes consume in its single-pass replacement map.

A real two-completion regression failed before the feature and now verifies
consumed duplicates return completed results, consumed handles disappear, and
unrelated/default-wait handles remain readable. Invalid non-boolean consume is
also checked before admission. All eight focused tests pass. Final full CI passed:
2,129 Bun tests plus 71 EoH tests (2,200 total), zero failures, including static
and documentation gates. This provides caller-directed registry release, not a
byte/RSS cap, automatic eviction, or transactional host-delivery guarantee.

## Align completion JSON hints with observable parse behavior

Completion tool metadata no longer promises JSON Schema validation that its
program does not perform. The schema option enables JSON parsing and wait
reports parsed/parse_failed while preserving original text. The program comment
and architecture explanation now state that scope. No validation engine or new
provider structured-output protocol was added, and schema enforcement remains
unsupported rather than silently claimed.

A real-kernel completion/wait test verifies a numeric JSON response reports parsed
even with an object-schema hint, while malformed JSON reports parse_failed. Both
retain their original text. All seven focused tests pass. Full CI passed: 2,128
Bun tests plus 71 EoH tests (2,199 total), zero failures, including static and docs
gates. This establishes the parse-status contract, not schema conformance.

## Separate completion/wait programs from tool adapters

Completion and wait program strings and single-pass serializers now live together
in completion-kernel.ts. Its two builders accept validated request/config/handle
data and return generated code. Tool modules retain metadata, admission, manager
invocation, and result formatting. This keeps registry/program behavior in one
home without a generic templating framework or forwarding modules.

The completion adapter is now 106 lines, wait 101, and shared programs/builders
180. Existing six real-kernel tests pass with the same literal-input, route,
cancellation, retrieval, admission, and polling behavior; no relocation-only
tests were added. Full CI passed unchanged: 2,127 Bun tests plus 71 EoH tests
(2,198 total), zero failures, including import/cycle/dependency gates. Architecture
navigation now names the program owner, and the source-path check includes it.

## Cap wait polling by remaining time

The completion wait loop now schedules min(100ms, remaining budget), skipping the
sleep when its budget is already exhausted. Previously even a 25ms request
scheduled a 100ms sleep. The existing manager grace remains available for result
formatting and delivery. This removes intentional polling overshoot; scheduler
latency and transport overhead are not strict wall-clock guarantees.

A real isolated JS kernel regression instruments its timer, requests a short
missing-handle wait, and inspects scheduled delays rather than relying on a
fragile elapsed-time threshold. It failed before the fix and now verifies all
scheduled delays stay within the request budget while returning timeout status.
All six completion/wait tests pass. Full CI passed: 2,127 Bun tests plus 71 EoH
tests (2,198 total), zero failures, including static and documentation gates.

## Return completion handles through validated, cancellable wait admission

The wait tool now prints JSON registry results; its previous final expression
was discarded by the kernel, so successful retrieval returned empty text. Wait
uses manager admission with the tool signal, validates nonempty string handle
arrays and bounded integer timeouts without coercion, and rejects unknown keys.
Zero is an immediate lookup. Polling has a one-second manager grace, with the
input maximum reduced accordingly to keep the timer within its platform bound.
Template substitution is single-pass and literal for handle text.

A real completion-to-wait regression failed before the fix. It now verifies
stored response text, finite missing-handle timeout without wiping known handles,
and literal dollar/placeholder names. Another test covers eleven invalid inputs
with zero kernel entries. All five completion/wait tests pass. Final full CI
passed: 2,126 Bun tests plus 71 EoH tests (2,197 total), zero failures, including
static and documentation gates. This does not bound the persistent result map
or provide rollback of external completion effects.

## Validate completion requests before kernel admission

Completion argument parsing now has a focused completion-request module and
rejects unknown keys, missing/blank/non-string prompt/model values, non-finite
or out-of-range temperatures, invalid positive-integer token limits, and
non-object schema metadata. The tool returns its existing error-string form
before code generation or kernel admission. Temperature and token-limit schema
metadata now match those runtime bounds. Literal valid prompt text is preserved.
The schema field is checked for object shape only, not JSON Schema semantics.

A regression failed before the fix and now checks fourteen invalid payload shapes,
zero kernel entries, and retained pre-existing JS state. All three completion
integration/admission tests pass. Full CI passed: 2,124 Bun tests plus 71 EoH tests
(2,195 total), zero failures, including static and documentation gates. This does
not add provider-specific option validation or structured-output enforcement.

## Admit and cancel completion work through the kernel manager

The completion tool now calls KernelManager.eval with language js, its existing
30-second timeout, and ToolContext.signal. It previously used the raw JS kernel
and ignored the signal, bypassing shared admission/cancellation. The existing
manager now owns queueing, admitted-kernel stop, deadline, and restart behavior
for completion work as it does for regular eval requests.

A real kernel/HTTP regression failed before the fix and now verifies prompt
cancellation during an open incomplete JSON response, upstream disconnection,
and successful JS execution in a fresh kernel. Both completion integration tests
pass. Full CI passed: 2,123 Bun tests plus 71 EoH tests (2,194 total), zero failures,
including static, admission, lifecycle, and documentation gates. This does not
roll back external provider effects or preserve the cancelled kernel's state;
the established manager cancellation contract resets that state.

## Share normalized chat completion endpoint construction

The OpenAI chat adapter and kernel completion generator now use a shared
chatCompletionsEndpoint helper. Host roots and versioned /v1 API roots produce
one /v1/chat/completions suffix, trailing slashes are removed, and proxy prefixes
are preserved. The kernel receives the finished endpoint as serialized data,
removing its duplicate route construction. Other capability probes and provider
protocols retain their own endpoint contracts; this is not universal API-root
normalization.

The adapter root-matrix regression and the strict real-kernel server fixture both
failed before the fix. The server now rejects every route except the expected
chat endpoint, avoiding the previous permissive fixture. All five focused tests
pass. Full CI passed: 2,122 Bun tests plus 71 EoH tests (2,193 total), zero
failures, including static and documentation gates. No live-provider compatibility
or model-quality score is inferred from the loopback route check.

## Preserve literal hook/completion inputs and support asynchronous JS evaluations

Model-hook ARGUMENTS expansion now uses a callback, matching prompt/skill literal
substitution. Completion kernel generation now replaces all template placeholders
in one pass using JSON-serialized values. Dollar replacement sequences remain
literal, and placeholder-looking text introduced in a value cannot be processed
again by a later replacement stage.

The real completion regression additionally exposed that the JavaScript kernel
used a synchronous Function for code containing top-level await. It now uses an
async function constructor, awaits evaluation and cleanup, and awaits each
protocol request before reading another. Existing manager deadlines and process
ownership still govern stuck evaluations; this does not add cancellation to the
completion tool or validate arbitrary generated programs.

Both new regressions failed initially. All six focused hook/completion tests now
pass, including a real kernel and loopback HTTP request verifying prompt/model
text with dollar sequences and embedded placeholder names. Full CI passed:
2,121 Bun tests plus 71 EoH tests (2,192 total), zero failures, including kernel
lifecycle/deadline regressions and static/documentation gates. The architecture
document records serial asynchronous evaluation.

## Preserve literal arguments in prompt and skill expansion

Both invocation paths now replace ARGUMENTS placeholders with a replacement
callback. Passing the argument string directly to replaceAll interpreted dollar
replacement sequences, corrupting inputs containing match/prefix/suffix or dollar
escapes. Callback results are literal text and do not recursively expand a
placeholder appearing within the arguments. Stored prompt/skill templates retain
their existing per-invocation behavior.

A regression failed before the fix and now covers dollar replacement sequences,
multiple placeholders, arguments containing the placeholder itself, and subsequent
invocations for both prompts and skills. All three dispatcher tests pass. Full CI
passed: 2,119 Bun tests plus 71 EoH tests (2,190 total), zero failures, including
static and documentation gates. The configuration guide documents literal
argument expansion.

## Correct prompt discovery precedence

Prompt search directories now follow the loader's last-wins policy: ancestor
paths precede nearer project paths, and each .logician/prompts follows its plain
prompts directory. The previous nearest-first ordering allowed parents to replace
local prompts. Deduplication keeps the last position when the global home path
also occurs as a project ancestor, preserving local precedence in the home
working-directory case. Skill/rule ordering and project trust gates are unchanged.

A real temporary-filesystem regression failed before the initial fix; a second
home-path ordering regression caught the deduplication edge without reading or
writing home prompt files. All ten focused precedence/catalog tests pass. Final
full CI passed: 2,118 Bun tests plus 71 EoH tests (2,189 total), zero failures,
including static and documentation gates. The configuration guide documents
the resolved precedence.

## Verify late optional discovery failures after reset

Two adversarial catalog tests now hold an old plugin-listing or command-discovery
request open, reset the owner, and publish a fresh catalog before rejecting the
obsolete request. Both verify obsolete ensure callers have already settled, no
late warning is emitted, fresh skill content is retained, and publication occurs
once. This tests the interaction of cancellation-aware startup and optional
plugin fallback, rather than adding another production abstraction.

All eight catalog tests pass. Full CI passed: 2,116 Bun tests plus 71 EoH tests
(2,187 total), zero failures, including static and documentation gates. Production
logic was unchanged in this pass; the evidence closes the specific stale-failure
publication gap, not all resource discovery or sustained-runtime verification.

## Release obsolete startup waiters on reset

RuntimeStartupCoordinator now runs initialization through the existing core
CancellationScope, parented to its generation's signal. Reset therefore releases
old ensure callers even when an initializer ignores abort. Generation checks
still prevent stale readiness and preserve the new attempt's pending state.
Non-cancelled failures still reject and allow retry. Initializers retain their
original generation signal, including its reset notification after successful
startup; the scope owns only the wait, not arbitrary initializer resources.

A regression failed before the fix and now verifies two joined old callers settle
before the blocked initializer is released, a new attempt completes independently,
and late completion does not cause another initialization. All eleven focused
startup/catalog tests pass. Full CI passed: 2,114 Bun tests plus 71 EoH tests
(2,185 total), zero failures, including static and documentation gates. Underlying
initializer effects still require cooperative cancellation and publication guards.

## Keep local skills available during optional plugin discovery failures

ResourceCatalog now degrades plugin-listing and plugin-command discovery failures
to warnings while continuing local skill discovery. Cancellation/reset guards
still suppress stale publication. Explicit reload resets startup state and can
recover plugin discovery; local skill-loader failures retain their existing
reject-and-retry behavior. Project skills still require project trust.

The catalog and resource-directory discovery now live together under
application/resources instead of generic support. Runtime imports, the existing
resource tests, and the public resource-directory re-export point to those homes.
No references to the old paths remain in source, scripts, or docs.

A regression failed before the fix and now covers both optional failure sources,
local availability, warning publication, and successful reload. All six focused
catalog tests pass. Full CI passed: 2,113 Bun tests plus 71 EoH tests (2,184 total),
zero failures, including type, cycle, dependency, and docs checks. The architecture
overview documents the ownership and fallback policy.

## Reject conflicting guard aliases before applying runtime patches

Runtime settings validation now rejects contradictory guardMode/guardsEnabled
combinations, rather than silently letting update order decide which wins.
Matching on/true and off/false remain compatible; auto accepts an omitted or
undefined legacy flag. Validation runs before temperature, feature toggles, or
session configuration receive effects. Existing single-control callers retain
their behavior.

The contradiction regression failed before the fix and now covers both boolean
conflicts plus auto paired with either boolean, with unchanged runtime config and
no session patches. A positive test preserves redundant matching controls and
undefined handling. All ten runtime-configuration tests pass. Full CI passed:
2,112 Bun tests plus 71 EoH tests (2,183 total), zero failures, including static
and documentation gates. The configuration guide documents the alias contract.

## Avoid irrelevant Bubblewrap work in explicit host execution

The none profile now reaches host execution without awaiting detectBwrap. It
previously waited for the version probe even though no isolation was requested,
adding an unrelated subprocess and its possible deadline delay. Isolated profiles
still detect Bubblewrap and fail closed. SandboxDetails probe fields are optional
and omitted on host results, accurately indicating that no check ran; explicit
sandbox status remains the availability query.

A fresh subprocess fixture places an instrumented fake Bubblewrap first on PATH.
The regression failed before the fix and now verifies host output, selected none
profile, no probe marker, and absent probe metadata. All nine focused detection
and command tests pass. Full CI passed: 2,110 Bun tests plus 71 EoH tests (2,181
total), zero failures, including static and docs gates. This proves avoided probe
work, not a controlled end-to-end latency percentage. The terminal guide documents
the metadata distinction.

## Refresh sandbox availability explicitly and protect probe results

Sandbox status now requests a refreshed Bubblewrap probe. detectBwrap accepts an
optional third refresh flag; same-key pending probes are still shared, while a
settled result can be replaced explicitly. Ordinary tool callers retain cached
behavior. Every caller receives a copy, preventing mutation of the shared
availability/path object. The probe's existing five-second process bound and
per-waiter cancellation behavior are unchanged. Version detection is not proof
that host namespace setup will succeed; actual command execution remains the
fail-closed check.

A real executable fixture regression failed before the fix. It verifies cached
result isolation and explicit refresh across unsupported/supported replacements
at the same PATH. All eight focused detection/command tests pass. Full CI passed:
2,109 Bun tests plus 71 EoH tests (2,180 total), zero failures, including static
and documentation gates. The terminal guide documents status refresh scope.

## Repeat goal interruption and fresh-process recovery checks

Reviewed restore version guards and saved-checkpoint validation, then ran the
existing HTTP goal recovery file with Bun --rerun-each 20. All 40 cases passed
in 7.86 seconds: 20 orderly interruption/disk restores and 20 SIGKILL/new-process
recoveries. Existing assertions inspect admitted attempts before the kill,
restored checkpoint delivery, final file contents, achieved-state persistence,
and blocked-request cancellation. Log: /tmp/goal-recovery-repeat.log.

This adds repeated recovery evidence without changing goal execution policy.
It is neither a sustained-duration experiment nor live evaluator calibration;
those remain open on the status page. Latest full runtime CI remains the
preceding 2,179-test result. The evaluation guide includes the reproduction
command and explicit fixture limits.

## Remove unsupported token budgets from thinking-level descriptions

The thinking selector no longer labels levels with fixed approximate token counts
(1k through 32k). It describes the requested effort instead. Local provider-adapter
inspection shows effort labels for default/Qwen formats and an enable-thinking
flag for the chat-template format; it does not enforce the numeric budgets the
UI previously advertised. Selection IDs, persistence, and request construction
remain unchanged. The remaining selector module stays together because its
model/reasoning/theme dialogs share concrete open/close behavior; no split was
made solely to reduce its line count.

All workspace type checks and the changed-file Biome check pass. The eight
existing backend-thinking tests pass. No new text-mirroring test or full-suite
rerun was added for this label-only change. Latest full CI remains the preceding
2,179-test run; this validation does not re-establish that whole-suite result on
new source. The modernization goal and live evaluation gaps remain active.

## Correct file-listing cache identity and result ownership

The file-mention listing cache now keys its single retained entry by cwd and
limit, shares a matching in-flight walk, and returns array copies to callers.
Previously it keyed only by cwd and exposed the cached array directly, so small
listings could incorrectly satisfy larger requests and caller mutation could
corrupt subsequent suggestions. Limits must be positive safe integers before
cache reuse or native work. The 15-second expiry now starts after the walk
completes. Failed native walks retain their existing empty-result behavior.

Three regressions failed before the fix: changed limits, mutable returned results,
and invalid limit admission. All five file-listing tests pass with real temporary
directories and the native walker, including existing recursion/gitignore checks.
Full CI passed: 2,108 Bun tests plus 71 EoH tests (2,179 total), zero failures,
including static and documentation gates. Cache entry count remains one; this
is not a measured input-latency improvement or an overall memory bound.

## Group input completion and release completed file-listing promises

File, skill, and URL completion now live together in overlays/completion.ts,
separate from selector dialogs. The overlay barrel preserves the TUI wiring and
URL lifetime tests import the concrete completion module. Selectors now contains
357 lines; completion owns 91 lines, including lookup publication and file-list
coalescing. This co-locates asynchronous input suggestion behavior rather than
introducing a generic controller abstraction.

The TUI previously held its completed file-listing promise indefinitely for the
same working directory, bypassing the listing module's 15-second TTL. It now
retains only pending work and releases completed/failed promises by identity.
Concurrent requests still share the pending listing; a failure yields no
suggestions and permits another attempt. Directory and active-query checks
suppress results after navigation. The native listing cache/limit and underlying
lookup cancellation are unchanged.

Both new file-completion regressions failed before the fix. All five focused
file/URL lifetime tests pass. Full CI passed: 2,105 Bun tests plus 71 EoH tests
(2,176 total), zero failures, including static, cycle, dependency, and docs gates.

## Keep URL completion publication current

URL popup lookups now have per-context request identity in a WeakMap in addition
to the active-token check. Repeated tokens can no longer allow an older lookup
to replace a newer result. Failed lookups settle as unavailable suggestions,
without rejecting a fire-and-forget input callback; stale failures cannot clear
newer results. A current failed lookup clears its own suggestions. Underlying
completion work is not cancelled, and this is not a disposal-lifetime guarantee.

Two regressions failed before the change: same-token out-of-order completion and
an older lookup rejection. All three focused tests pass, including leaving the
active token before completion. Full CI passed: 2,103 Bun tests plus 71 EoH tests
(2,174 total), zero failures, including static and documentation gates. No input
latency percentage or backend cancellation improvement is claimed.

## Centralize inspection accounting for the rendered system zone

The context module now owns measureInspectionTokens, used by both inspectContext
and runtime status. Separately supplied system instructions are counted once,
embedded/stale system history is excluded, and an empty rendered system zone does
not count hidden old instructions. Source-map conversation rows likewise exclude
system messages. Previously totals measured only the message list and tools,
which omitted a separately rendered prompt before session creation and could
count stale system content while displaying the configured prompt.

Two initial regressions failed before the fix; a third covers the empty-prompt
case. All three focused tests pass. Final full CI passed: 2,100 Bun tests plus
71 EoH tests (2,171 total), zero failures, including static and docs gates. The
estimate remains heuristic and excludes separately injected request-time memory;
this does not establish exact provider token accounting or end-to-end speed.

## Enforce scripted provider request contracts in CLI smoke scenarios

The smoke suite now records requestContract and requestErrors for each scenario.
A fixture-specific validator checks the expected model/streaming mode, basic
message role/content shape, unique tool-call identifiers, and one result per call
before further conversational messages. It accepts parallel results in either
order and omitted content for tool-only assistant messages. An initial run
correctly exposed an overstrict missing-content assumption in the new validator;
the accepted tool-only form now has an explicit positive test.

Four validator tests cover accepted forms and missing/orphaned/repeated/interrupted
results, malformed payloads, duplicate calls, and empty observations. The real CLI
suite passes all nine expected outcomes with the new check. Saved report:
/tmp/logician-harness-smoke-izFONI/smoke-report.json. Full CI passed: 2,097 Bun tests
plus 71 EoH tests (2,168 total), zero failures, including static and docs gates.
This is not a full provider schema, multimodal compatibility suite, or semantic
argument validator. The evaluation guide records its scope and remaining gaps.

## Refresh harness research against actual smoke coverage

Reviewed the October 14 Doc2Harness abstract and mapped its observable channels
to current smoke source: model request counts/selected fields, independent disk
graders, process/receipt outcomes, and JSONL/tool status. The evaluation guide
now records both coverage and gaps, including partial payload assertions and
host-process workspace isolation rather than frozen per-case containers. No
external benchmark or reported score was reproduced or attributed to Logician.

The current tree passed eval:smoke with 9/9 expected outcomes: three positive
trials and six controls. Report: /tmp/logician-harness-smoke-XCceeE/smoke-report.json.
Latest full runtime CI remains 2,164 tests from the preceding code change; this
turn changes research/coverage documentation. The status page retains the full
active modernization scope and records the refreshed offline result.

## Synchronize model selection with runtime endpoint state

ModelSelector.cycle now copies the live controller's model and endpoint back to
runtime-owned configuration after cycling, retaining a clamped thinking level
when it differs. Previously only the session changed, leaving replacement-session
configuration and active-option reporting stale. Named selection now resolves
the model-specific endpoint through the core resolveModelUrl helper, including
before a live session exists, instead of changing only the runtime model name.

Two regressions failed before the fix. Tests use a real AgentSession model
controller with non-network fixture endpoints and verify forward/backward cycling,
active-option reporting, and named endpoint selection with and without a session.
Both pass. Full CI passed: 2,093 Bun tests plus 71 EoH tests (2,164 total), zero
failures, including static and documentation gates. This synchronizes runtime
state; it does not persist a new user configuration file or establish live-model
quality or endpoint availability.

## Retain steering interruption in runtime-owned settings

RuntimeConfiguration now applies steeringInterrupt through patchCore, updating
the runtime config and any live session together. The previous callback only
configured a live session, dropping changes before session creation and leaving
the public runtime accessor and replacement-session config stale. Other queue
modes and their lifetimes are unchanged.

The regression failed before the fix and now verifies true/false changes with
and without a live session, including forwarding to that session when present.
All eight runtime-configuration tests pass. Full CI passed: 2,091 Bun tests plus
71 EoH tests (2,162 total), zero failures, including static and docs gates. The
configuration guide and current modernization status reflect the result.

## Single settings-view contract and guard-precedence audit

AgentRuntime.getSettingsData now returns the RuntimeSettingsView owned by
SettingsGateway instead of repeating its entire field declaration. The facade
and projection owner therefore share one compile-time contract. The settings
view remains a preference view; this does not change guard policy or defaults.

The Auto audit traced those preferences through builtin-hooks: Minimal gates
embedded guards off; in Auto, umbrella on enables both tool guards, off disables
both, and auto uses each individual preference (duplicate on and failure off by
default). The configuration guide now documents that precedence and next-turn
application. Other settings-application auditing remains open.

Full CI passed unchanged at 2,090 Bun plus 71 EoH tests (2,161 total), zero
failures, including downstream type checking and existing settings/runtime
regressions. No implementation-mirroring test was added for a type deduplication.

## Make modernization status navigable

The current completion audit now lives on the architecture Modernization Status
page, linked from the architecture sidebar and Runtime Design Decisions. The
chronological log retains its original completion-audit anchor as a pointer and
keeps historical evidence intact. The status page explicitly preserves the full
scope, distinguishes recorded evidence from fresh verification, and lists the
remaining architecture, settings, sandbox, sustained-recovery, and live-quality
work. This does not mark the modernization goal complete.

The production VitePress build passed, including page rendering and link checks;
it reported a chunk-size warning. The source-path gate verifies 64 references
across 28 current documentation pages against 857 source files. Latest full
runtime CI remains 2,161 passing tests from the preceding source change; this
turn changes documentation and navigation only.

## Stop provider waits when streaming delivery fails

Provider attempts now connect EventDelivery's existing failure callback to an
attempt-owned AbortController, composed with caller/rule cancellation. A host
sink failure therefore releases the provider wait even when generate ignores
abort. The catch path still drains admitted deliveries first and propagates the
original host error, bypassing inference retry. Closed callbacks suppress work
emitted after that failure. Arbitrary provider work is not forcibly terminated.

The new uncooperative-provider regression failed before the fix and now verifies
prompt failure, original error identity, and one provider call. Full CI initially
exposed an older fixture that queued its pending delta after a synchronous sink
failure. That fixture now admits its pending delivery before the failure, keeping
its intended drain assertion meaningful under the new closed-callback behavior.
All 20 focused lifetime/delivery tests pass, including throwing and rejecting
sinks. Final full CI passed: 2,090 Bun tests plus 71 EoH tests (2,161 total), zero
failures, including static and documentation gates.

## Verify provider callback closure after normal completion

A new runAgentLoop integration regression covers the successful settlement case,
complementing cancellation coverage. A fake backend retains all eight streaming
callbacks, emits accepted text, and completes. Invoking those callbacks after
the turn finishes adds no events or history; pre-completion text remains present.
This verifies the previously implemented active-attempt boundary across callback
channels. No extra runtime behavior or mid-stream loop interruption was added.

All 16 hook-cancellation/provider-lifetime tests pass. Full CI passed: 2,089 Bun
tests plus 71 EoH tests (2,160 total), zero failures, including static and docs
gates. The configured local endpoint at 127.0.0.1:8080 was checked again and
refused connection, so live-model calibration remains unavailable. This does
not prevent independent architecture work and offline harness validation.

## Harness-owned provider cancellation and closed streaming publication

Each provider attempt now runs in a CancellationScope whose parent is the
request's composed user/rule signal. The scope supplies the provider's signal
and races the provider promise, so an implementation that ignores abort cannot
hold the harness turn open. The streaming callback builder accepts an active
predicate; rule-coordinator callbacks and event publication stop after abort or
attempt settlement. Normal built-in transport cleanup remains the backend's
responsibility. This releases the harness wait, not arbitrary provider compute;
already queued host-event delivery is still drained through its existing owner.

A real runAgentLoop regression failed before the fix. It aborts while a fake
provider ignores cancellation, requires the loop to finish before releasing that
provider, then releases late text/snapshot/response and verifies no new events or
history. Cancellation finishes once with cancelled status. All 18 focused hook
and streaming tests pass. Full CI passed: 2,088 Bun tests plus 71 EoH tests
(2,159 total), zero failures, including static and documentation gates.

## Correct bounded streaming text-loop checks

TextLoopDetector.push previously passed each delta to completed-message check,
missing exact cycles across chunks and feeding partial text into semantic history.
It now retains only a 3,072-code-unit suffix and checks exact cycles across deltas.
Reset clears that suffix. Semantic paragraph heuristics remain in check() for a
completed message, avoiding duplicate paragraph accounting when a caller checks
both deltas and the final message. The runtime currently uses completed-message
check only; this fixes the exported streaming API and does not add mid-generation
interruption to the runtime or claim earlier live-model loop termination.

The new tests exposed both original defects. Current tests cover four chunk
widths, reset isolation, and semantic history isolation. One initial test also
crossed the legitimate exact-cycle threshold while testing semantic isolation;
its repetition count was reduced to isolate the intended condition. All five
focused tests pass. Full CI passed: 2,087 Bun tests plus 71 EoH tests (2,158 total),
zero failures, including static and documentation gates.

## Bound exact text-loop detection to its required suffix

Exact suffix-cycle detection now scans at most 3,072 UTF-16 code units. This is
sufficient for every supported cycle: units of 2–60 require at least four copies
and 180 repeated characters; units of 61–1,024 require at least three copies and
1,024 characters. The maximum required suffix is therefore 3 × 1,024. Reporting
counts only copies observed within that suffix, not all copies in a long response.
The bounded Z-array cannot overflow its 16-bit entries. Previously it allocated
and reversed the whole response, and overflowing Z-values could cause rescanning.
Semantic paragraph processing remains separate and is not bounded by this change.

The million-character original implementation experiment was manually terminated
after it remained running beyond 17 seconds; this is not a completed benchmark
or a timeout assertion. A reduced baseline comparison failed the response-length
invariance regression (two other tests passed). The current three tests pass,
covering million-character repetition, the longest supported cycle at its exact
three-copy threshold, changed suffixes, and punctuation-only output.
Full CI passed: 2,085 Bun tests plus 71 EoH tests (2,156 total), zero failures,
including type, lint-ratchet, formatting, dependency, and documentation checks.
No end-to-end latency or live-model task-quality improvement is inferred.

## Suppress sandbox results after command cancellation

Direct /sandbox commands now recheck their owned AbortSignal after tool execution
and before publishing a notice. A tool that resolves while handling cancellation
can no longer append a stale result after the user aborts the command. Cancellation
still waits for owned tool work to settle and removes the command from active
membership. This adds a publication boundary, not forcible termination of arbitrary
injected tools; normal sandbox process cancellation remains separately owned.

A regression failed before the fix: its tool observes abort but resolves a result
rather than rejecting. It now verifies no notice and no remaining active command.
All five sandbox-command tests pass. Full CI passed: 2,082 Bun tests plus 71 EoH
tests (2,153 total), zero failures, including static and documentation gates.

## Preserve provenance when goal evidence is truncated

Oversized evidence records previously became raw suffixes of JSON, losing the
message role and leaving malformed records. Truncated records now use a valid
JSON envelope containing role, the explicit isError flag when present,
truncated=true, and a tail of the original serialized record. Escaping is counted
against the character budget; when even an empty envelope cannot fit, evidence
collection stops rather than emitting a broken fragment. Full records retain
their existing format. The tail remains partial, untrusted evidence; it is not a
complete tool result or proof of goal completion.

The regression failed before the fix and now verifies parseable records,
provenance, failure flags, and character bounds at four budgets with escaped
payload text. All 20 goal-controller tests pass. Full CI passed: 2,081 Bun tests
plus 71 EoH tests (2,152 total), zero failures, including static and docs gates.
The limit bounds evaluator input characters, not temporary serialization memory
or process RSS; live evaluator calibration remains outstanding.

## Co-locate runtime configuration and delegation owners

ModelSelector and SettingsGateway now live in application/configuration beside
RuntimeConfiguration and settings-patch parsing. SubagentCoordinator now lives
in application/delegation beside AgentCoordinator. The previous support paths
had separated concrete owners from their primary collaborators. Imports and
existing tests now use the concern directories directly, with no forwarding
modules. This is an internal source organization change; it does not reduce the
facade's size or change runtime behavior.

Full CI passed: 2,080 Bun tests plus 71 EoH tests (2,151 total), zero failures,
including type checking, import ordering, warning ratchet, formatting, dead-code,
unresolved-dependency and cycle checks. No new behavior-only-for-relocation tests
were added. Source, scripts, and docs have no references to the three old paths.
The architecture overview documents their new homes.

## Preserve diagnostic access after mutation failures

Failure-loop path buckets now use an encoded tool/path pair. Previously repeated
edit failures on a file also blocked reading that file, preventing a diagnostic
step; a successful read could conversely erase the edit's path failures. Reads
now remain available while the failing operation retains its own history.
Signature and category buckets were already tool-specific and remain unchanged.
Paths retain their existing lexical identity; this does not add filesystem alias
resolution. The guard is still opt-in through the existing failure policy.

A regression failed before the fix and now verifies diagnostic reads, retained
edit failures after a read, another path remaining available, and recovery after
a successful edit. All 27 focused guard tests pass. Full CI passed: 2,080 Bun
tests plus 71 EoH tests (2,151 total), zero failures, including static and docs
gates. This verifies recovery-path availability, not live-agent task quality.

## Independent duplicate and failure guard controls

Disabling duplicate detection previously returned early from checkToolCall,
which silently disabled the separately enabled failure guard. The duplicate
threshold now gates only duplicate accounting/blocking; signature, path, and
error-category failure checks still run when their own threshold is enabled.
Runtime configuration already passes these controls independently, so this
corrects the detector without changing defaults or the umbrella policy switch.

A regression failed before the change and now exercises all three failure
buckets with duplicateThreshold zero, then verifies successful recovery clears
the applicable stale state. All 26 focused guard tests pass. Full CI passed:
2,079 Bun tests plus 71 EoH tests (2,150 total), zero failures, including type,
lint-ratchet, formatting, dependency, and documentation checks. This verifies
configuration behavior; it does not claim a live-model quality improvement.

## Stable repeated-tool identity and malformed argument recovery

Batch-loop detection now shares one tolerant argument canonicalizer with the
pre-execution guard. Invalid JSON retains its raw identity instead of throwing
from post-turn detection; tool execution remains responsible for validation.
Batch identity sorts encoded name/argument pairs independently of provider IDs,
so reordering same-tool calls cannot hide a repeated batch. Duplicate counts
remain significant. Canonical JSON objects use a null prototype so an own
`__proto__` field is retained as data rather than disappearing from comparison.

Three regressions failed before the fix and pass afterward: malformed repeated
arguments with a corrected-call escape, reordered/new-ID batches with preserved
multiplicity, and prototype-named fields with different values. All 25 focused
guard tests pass. Full CI passed: 2,078 Bun tests plus 71 EoH tests (2,149 total),
zero failures, including type, warning-ratchet, format, dependency, and docs gates.
This establishes guard behavior, not an increase in live-model task success.

Research refresh (2026-11-10): the abstract of
[LoopsBench v2](https://arxiv.org/abs/2608.00267v2) describes long-horizon tasks
as separately testable dependency units and retains completed units as regression
obligations. Only the abstract was reviewed; no benchmark was run or result
replicated. The project inference is to extend future long-goal evaluations with
prerequisite and retained-success checks, rather than infer agent quality from
these guard tests. The abstract of the
[eleven-system harness source study](https://arxiv.org/abs/2609.00006)
also includes Pi among the systems examined; its implementation recommendations
have not been audited against Logician and are not adopted as requirements here.

## Bound retained SSE framing state

SseDataDecoder now limits retained data plus an unfinished line to 8 MiB of decoded
UTF-8 bytes by default, with a validated constructor override for direct decoder
users. It counts multibyte text and multiline separators, resets event accounting
at dispatch, and rejects oversized framing with a non-retryable client error.
The backend's existing reader-finally cleanup cancels the provider on rejection.
This bounds framing state, not total generated content, transport-buffer allocation,
or process RSS; body/output accumulation remains a separate concern.

Delimiter scanning now examines only newly decoded text rather than splitting
and rescanning an accumulated partial line. Byte accounting is incremental. CRLF
and UTF-8 boundary handling retain their existing framing tests.

Boundary tests cover long/fragmented lines, multibyte payloads, multiline retained
state, repeated completed events, and invalid constructor limits. A real loopback
stream exceeds the default while leaving its body open, verifies explicit failure,
and observes upstream cancellation. All nineteen focused framing/provider tests
pass. Full CI passed: 2,075 Bun tests plus 71 EoH tests (2,146 total), zero
failures, with type, lint-ratchet, formatting, dependency, and documentation checks.

## Decode complete SSE data events before provider JSON

The backend parsed only lines beginning with data followed by colon-space and
parsed each line independently. That dropped valid no-space fields, multiline
JSON events, and CR-only framing. A dedicated SseDataDecoder now owns incremental
UTF-8 decoding, line boundaries across reads, comment/metadata skipping, optional
single-space removal, and multiline data joining. The backend consumes complete
data payloads, then applies JSON/tool-call/callback handling and terminal markers.
Incomplete trailing events are not dispatched without a blank-line boundary.

The implementation follows the primary
[WHATWG SSE parsing rules](https://html.spec.whatwg.org/multipage/server-sent-events.html#parsing-an-event-stream),
refreshed 2026-11-10. This is a data-event decoder for an existing request, not a
browser EventSource implementation: it does not add reconnection or event-ID state.

A loopback regression failed before the fix and now reads pretty multiline JSON
with no-space data fields under LF/CRLF/CR line endings. Decoder tests split UTF-8
and CRLF at byte boundaries, preserve payload whitespace, ignore metadata-only
events, and require event termination. All seventeen focused framing/provider
lifecycle tests pass. Full CI passed: 2,073 Bun tests plus 71 EoH tests (2,144 total), zero
failures, including typecheck, lint, formatting, dead-code and documentation
gates.

## Accumulate streamed tool calls by validated provider identity

The backend previously indexed an array directly with provider-supplied tool-call
indexes. Invalid property keys could disappear from final filtering or address
array prototype properties, while a large numeric index created a huge sparse
array for subsequent scans. A dedicated StreamedToolCalls owner now validates
non-negative safe integer indexes and stores calls in a Map. Snapshots sort actual
entries without scanning absent indexes and return independent ToolCall objects.

Fallback IDs derive from original provider indexes in early events, snapshots,
and final results, fixing sparse-index renumbering at finalization. Final empty
arguments retain the existing {} fallback while partial snapshots retain empty
arguments. Debugger assembled events use a separate raw snapshot preserving
pre-normalization arguments/IDs and unnamed accumulators; full CI caught and
corrected an initial trace-normalization regression. Content assembly, early-event timing, and caller callback ownership
remain in the backend.

Real loopback regressions exercise index 2147483647, out-of-order tool chunks,
fragmented arguments, stable fallback IDs, and independent earlier snapshots.
Invalid negative/fractional/string/prototype/null/missing/unsafe indexes explicitly
fail as non-retryable client errors; array prototype arguments stay untouched.
All sixteen focused tool-call/provider-lifecycle tests pass. Full CI passed: 2,070 Bun tests plus 71 EoH tests (2,141 total), zero
failures, including typecheck, lint, formatting, dead-code and documentation
gates. This avoids sparse-index allocation/scanning, not a bound
on total generated response size or distinct tool-call count.

## Separate malformed SSE frames from host callback failures

The SSE parser caught an entire chunk-processing block, including host callbacks,
and treated every exception as skippable JSON parsing failure. Its catch now covers
JSON decoding only; non-object frames are explicitly skipped. Errors from delta,
snapshot, tool-start, and other host callbacks propagate through the surrounding
reader cleanup instead of silently dropping state and continuing generation.
Dynamic decoded field handling otherwise retains its existing contract.

Three real loopback regressions throw markers from onDelta/onSnapshot/onToolCallStart,
check original error identity, and verify upstream body cancellation. All three
failed before the fix and now pass. Another test verifies malformed JSON, null,
and array frames remain skippable before valid content. All fourteen focused
provider lifecycle tests pass. Full CI passed: 2,068 Bun tests plus 71 EoH tests (2,139 total), zero
failures, including typecheck, lint, formatting, dead-code and documentation
gates.

## Bound provider HTTP error-body capture and idle waiting

Streaming generation used response.text() for HTTP errors after releasing the
header deadline. An error body could remain open indefinitely or grow without a
diagnostic bound. A dedicated response-body module now captures at most 64 KiB
plus a bounded annotation, applies the configured stream-idle deadline between
reads, and cancels/releases its reader on exit. It also owns the existing idle
read helper shared with successful SSE consumption.

An idle-limited body retains captured text with an incomplete-body annotation,
then goes through the normal HTTP classifier. Thus a stalled 429 still produces
rate_limit and honors Retry-After rather than losing known status to an unrelated
timeout category. Caller/request aborts propagate instead of becoming truncated
HTTP diagnostics. Zero idle timeout retains its explicit disabled semantics.
This is a byte/idle bound, not a total elapsed-time bound on a continuously active
body; remote compaction retains its separate whole-request deadline.

Two real loopback tests cover a partial 429 body that never closes and an oversized
400 body that remains open. They verify category/header/text fidelity, capture
bounds, and upstream cancellation. All ten focused deadline/body tests pass.
Full CI passed: 2,064 Bun tests plus 71 EoH tests (2,135 total), zero
failures, including typecheck, lint, formatting, dead-code and documentation
gates.

## Finish SSE responses at the terminal marker and release their reader

The provider stream parser ignored [DONE] and waited for transport EOF. A provider
that sent a complete response but left its body open could therefore hold the
agent until the idle guard fired, turning completed work into a retryable timeout.
The terminal marker now exits the read loop. A finally block cancels and releases
the response reader on terminal completion, normal EOF, or read failure, preserving
all content/usage received before completion.

A real loopback SSE test sends completed text/usage and [DONE] but intentionally
keeps the body open. It failed at the idle timeout before the fix and now returns
the completed result and verifies upstream body cancellation. All eight focused
provider deadline/completion tests pass. Full CI passed: 2,062 Bun tests plus 71 EoH tests (2,133 total), zero
failures, including typecheck, lint, formatting, dead-code and documentation
gates. Stalled HTTP error-body handling remains a separate audit item discovered
alongside this terminal-stream issue.

## Release the provider header deadline when headers arrive

The initial-response guard used AbortSignal.timeout inside the signal passed to
fetch. That signal remained attached to the response body after headers arrived,
so a healthy stream could be aborted when the header deadline expired (30 seconds
by default), regardless of its separate idle timeout. The guard now uses a
clearable owned timer and releases it in fetch's finally path once headers arrive
or fetch fails. Caller/per-request cancellation signals remain attached to the
body; stream-idle handling is unchanged.

A real loopback SSE regression delivers immediate headers/content and completes
its healthy body after 250 ms with a 100 ms header deadline. It failed at the old
header deadline before the fix and now completes. A second test cancels from the
first delta and verifies caller cancellation still reaches a wedged body. Existing
no-header, idle-stream, healthy-stream, and deadline-option tests also pass (seven
focused tests). Full CI passed: 2,061 Bun tests plus 71 EoH tests (2,132 total), zero
failures, including typecheck, lint, formatting, dead-code and documentation
gates.

## Validate provider deadline options before timer construction

OpenAIBackend now validates initial-response and stream-idle timeout options as
finite numeric values in 0..2147483647 ms. Undefined retains the established
default; zero retains disabled behavior; positive fractions round upward before
reaching the runtime timer APIs. Negative/nonfinite/overflowing values and dynamic
strings/booleans/null reject at construction rather than overflowing into a short
timer, silently disabling a guard, or failing during a request.

The invalid-option table failed before the fix and now covers both deadline
fields. Accepted zero/default/fraction/max values also survive model cloning.
A real loopback request verifies a fractional initial deadline still becomes a
retryable BackendError timeout. Existing initial-response, idle-stream, and healthy
stream cases remain green (five focused tests). Full CI passed: 2,059 Bun tests plus 71 EoH tests (2,130 total), zero
failures, including typecheck, lint, formatting, dead-code and documentation
gates. Caller-supplied AbortSignals keep their own lifetime semantics.

## Share provider-message evidence with legacy error recovery

OutputGuard's untyped-Error fallback still matched generic context/too-long words
after typed HTTP classification was tightened. Moved poisoned-history and bounded
overflow message evidence into one classifier consumed by both paths. OutputGuard
now imports the error contract directly, without loading the HTTP implementation.
Typed BackendError categories remain authoritative; explicit legacy rate-limit/429
wording precedes overflow evidence, while poisoned-history evidence retains its
terminal handling.

Unrelated context-service/configuration and request-ID-length messages now use
unknown-error handling (one safety retry when enabled, then abort) rather than
compaction. Existing other legacy transient/retry keyword handling is unchanged.
Two regressions failed before the fix and now verify those bounded outcomes,
rate-limit precedence, and typed client authority. All 27 focused provider-error
and output-guard tests pass. Full CI passed: 2,057 Bun tests plus 71 EoH tests (2,128 total), zero
failures, including typecheck, lint, formatting, dead-code and documentation
gates.

## Classify provider recovery from status and explicit overflow evidence

HTTP error classification previously treated any context mention as context_full
before examining rate-limit/authentication status. It now gives 401/403 client
failure and 429 rate-limit/Retry-After semantics precedence over incidental body
text. Body-based overflow recognition uses bounded context/prompt/input capacity
phrases and normalized provider codes instead of the generic word context or an
unqualified too-long phrase. Unrelated context-service/configuration errors retain
their client/transient status semantics.

Two regression tables failed before the fix. They cover authentication wording,
rate limiting with Retry-After, unknown context fields, service unavailability,
invalid n_ctx, unrelated request-ID length, common overflow-shaped messages/codes,
and poisoned tool-call history. All 25 focused classifier/output-guard tests pass.
This changes typed HTTP error classification; OutputGuard's separate fallback for
untyped legacy Error messages is unchanged and remains an audit item. Full CI
passed: 2,055 Bun tests plus 71 EoH tests (2,126 total), zero failures,
including typecheck, lint, formatting, dead-code and documentation gates.

## Separate provider failure semantics from HTTP transport

Moved BackendError, its category contract, HTTP/network classifiers, and
Retry-After parsing into providers/backend-errors.ts. The HTTP backend imports
that owner and re-exports the existing public symbols, preserving import paths
and constructor identity for retries and context-full recovery. Request creation,
streaming, provider response normalization, and remote operations remain in the
backend module.

This is a behavior-preserving ownership extraction: classification ordering,
message matching, retry eligibility, and delay bounds are unchanged. The HTTP
backend is now 761 lines, with the 148-line error contract/classifier independently
navigable and reusable without requiring its HTTP implementation. No tests were
added merely to mirror moved code. All eighteen focused provider tests pass.
Full CI passed: 2,053 Bun tests plus 71 EoH tests (2,124 total), zero
failures, including typecheck, lint, formatting, dead-code and documentation
gates.

## Complete explicit outcome metadata for native editing

Native edit now returns ToolResult on every path. Replacement/hashline successes
and no-ops explicitly set isError:false, while argument/access/read/staleness
preconditions explicitly fail. Existing native/parse errors retain isError:true
and mutation receipts. Arbitrary error words in successful diffs no longer reach
Auto as an unclassified string or a result missing outcome metadata.

Registry-level regressions run real replacement and hashline edits whose diff
contains Error/traceback text, verify explicit success and applied/changed receipts,
and check unread/stale guards explicitly fail. Both new cases and all eleven
existing hashline/diagnostics cases pass (thirteen focused tests). Full CI passed: 2,053 Bun tests plus 71 EoH tests (2,124 total), zero
failures, including typecheck, lint, formatting, dead-code and documentation
gates. Read, write, and edit now agree on explicit native
outcomes, while legacy external string-tool compatibility remains in the core.

## Mark successful reads explicitly despite arbitrary diagnostic text

The read tool now returns explicit isError:false for successful files, directories,
container resources, internal resources, and conflict views, retaining display
content unchanged. Errors already returned isError:true. This prevents Auto's
legacy string classifier from treating error/traceback words in logs, documentation,
source text, or resource records as a failed read. Formatter exceptions such as
out-of-range pagination still reach the existing error result.

A registry-level regression reads failure words from a direct file, archive member,
and SQLite row, verifies explicit success, checks directory success, and verifies
explicit failure for a missing file, binary content, and out-of-range offset.
All 39 focused read-outcome, resource, and native-edit tests pass. Full CI passed: 2,051 Bun tests plus 71 EoH tests (2,122 total), zero
failures, including typecheck, lint, formatting, dead-code and documentation
gates. The core's existing explicit-outcome tests establish
that Auto honors these flags; this turn does not claim a new live-model score.

## Read file payloads asynchronously and retain their observed metadata

Direct resource reads previously used readFileSync for the whole payload. They
now use cancellable asynchronous file I/O, then verify size/mtime/inode/device
against the pre-read stat before presenting a snapshot. Payload bytes are still
read in full for native edit anchors; this is not bounded-memory pagination or a
claim that formatting/native snapshot CPU work is nonblocking.

Direct file results carry observed size/mtime metadata. Read tracking accepts
that snapshot rather than sampling fresh disk state after asynchronous native
store initialization. Thus a change during initialization cannot make old returned
content look freshly observed. Metadata checks are best-effort filesystem race
detection, not transactional snapshot guarantees. Container tracking retains its
existing behavior.

Cancellation is checked after native-store initialization and again before read
formatting/tracker publication. Controlled lifetime regressions hold native-store
initialization: an intervening external file change remains stale after the read,
and cancellation publishes neither native anchor nor read permission. Both new
tests and all 54 focused resource/native-edit/archive/SQLite tests pass. Full CI
passed: 2,050 Bun tests plus 71 EoH tests (2,121 total), zero failures,
including typecheck, lint, formatting, dead-code and documentation gates.

## Own async diagnostic refresh publication in bridge setup

MCP notices previously launched an unowned getState().then callback: a result could
update a disposed TUI, and rejection had no observer. Bridge setup now owns an MCP
refresh controller and disposes it with subscriptions and Git monitoring. Status
read failure is observed as best-effort diagnostics; late results cannot publish
after disposal. The underlying status API has no cancellation parameter, so this
suppresses publication rather than claiming to abort its internal work.

Extracted AsyncRefresh from GitStatusMonitor's tested coalescing lifecycle. It
owns one reader at a time, a dirty follow-up, the completion-microtask boundary,
abort signal, rejection handling, and disposal publication checks. GitStatusMonitor
retains its public adapter/interface; MCP uses the same owner. MCP status formatting
has one factory shared by setup and standalone event dispatch. Standalone dispatch
retains its existing unscoped lifetime while observing failures; production setup
supplies the owned refresh callback.

Three bridge integration regressions exercise a normal MCP status result,
close-before-completion, and a rejected read. Existing Git tests verify burst
coalescing, disposal, and the completion-boundary follow-up through the extracted
owner. All twelve focused bridge/Git lifecycle tests pass. Full CI passed: 2,048 Bun tests plus 71 EoH tests (2,119 total), zero
failures, including typecheck, lint, formatting, dead-code and documentation
gates.

## Keep delayed startup banners within the empty-transcript lifetime

Bridge setup checked whether history was empty before awaiting its Git version
read, then inserted the startup banner without rechecking. A user turn arriving
during that await could therefore receive a late startup banner in its transcript.
Setup now rechecks current turns after the read and before formatting/publication.
An owned AbortController also cancels the startup Git read on bridge disposal,
separately from the footer monitor's own cancellation lifetime.

Regressions hold Git completion and then either start a turn, dispose setup, or
leave the transcript empty. Before the fix, the turn case received a late banner
and the disposal case had no cancelled startup signal. Both now pass, while the
empty case still receives its normal banner. Tests initialize the real theme so
a formatter error cannot mask banner behavior. All five focused setup/version
checks pass. Full CI passed: 2,045 Bun tests plus 71 EoH tests (2,116 total), zero
failures, including typecheck, lint, formatting, dead-code and documentation
gates.

## Avoid full diff diagnostics for Git version labels

Startup/status version labels previously called the full footer reader, including
untracked-file enumeration and a separate git diff --numstat process whose output
was discarded. The shared reader now has an internal lightweight mode for version
labels: one porcelain status/branch read with --untracked-files=no, without diff
statistics. Full footer snapshots retain their existing detailed behavior.
Version label formatting and tracked-file dirty semantics are unchanged; optional
cwd/signal arguments also make their read scope explicit.

A subprocess regression runs the actual helper against an instrumented Git
executable, verifies the label, and records exact command arguments. It failed
before the change with the extra diff read and now verifies one lightweight
status command. This establishes avoided process/work scope, not a universal
startup-latency percentage. All six focused Git version/status tests pass. Full CI
passed: 2,042 Bun tests plus 71 EoH tests (2,113 total), zero failures,
including typecheck, lint, formatting, dead-code and documentation gates.

## Drain Git footer refreshes requested at completion boundaries

GitStatusMonitor coalesced refreshes during a read, but a publication callback could
queue a microtask after flush's loop finished and before its finally callback
cleared running. That refresh set dirty while seeing the old promise, then lost
its request when running was cleared. The completion callback now starts and
awaits a dirty follow-up unless disposed, preserving one reader at a time and the
original refresh promise's drain semantics.

A deterministic regression queues refresh from the publication microtask boundary;
it failed before the fix with only the first read published, and now observes both
reads before the original promise settles. Another regression requests refresh
and disposes at the same boundary, verifying no follow-up reader starts. Existing
burst coalescing and abort/publication suppression checks remain green. All five
focused Git status tests pass. Full CI passed: 2,041 Bun tests plus 71 EoH tests (2,112 total), zero
failures, including typecheck, lint, formatting, dead-code and documentation
gates.

## Settle failed MCP loading and observe background rejection

MCP discovery inferred loading from a memoized promise and loaded:false. After a
rejection that combination persisted forever. It now tracks settlement separately
and exposes attempted state, so transport or publication failure stops the loading
indicator without misreporting success. The same memoized rejection remains
available to explicit callers; this does not introduce automatic retries.

ToolRouter constructor prewarming now observes rejection and emits a warning while
alive, rather than leaving the rejected promise unhandled. Runtime status reads
use attempted state to decide whether to initiate lazy loading, avoiding repeated
error reporting of an already-attempted one-shot failure on each status request.

Three owner regressions fail transport loading, tool publication, and context
publication, then verify settled/unsuccessful state, original error identity,
shared promise, and one load attempt. A router-level constructor-prewarm regression
verifies failure observation, warning content, status getters, and cached explicit
rejection. All thirteen discovery-owner tests pass; all 37 focused owner/runtime
checks passed before adding the constructor regression. Full CI passed: 2,039 Bun tests plus 71 EoH tests (2,110 total), zero
failures, including typecheck, lint, formatting, dead-code and documentation
gates.

## Stop MCP publication at reentrant shutdown boundaries

Discovery already suppressed an asynchronous load result after close, but its
synchronous publication callbacks could themselves close/dispose the owner. It
would then continue adding tools, refresh context, set loaded, and emit a completion
notice. Lifetime is now rechecked after reading current names, after each tool
addition, and after context refresh. Tools published before shutdown are not
rolled back; no subsequent callback or completion notice is dispatched.
Duplicate names within a discovered batch are also tracked as they are added.

Close immediately ends admission and memoizes one cleanup promise, so concurrent
or repeated closes share registry cleanup and its outcome. Cleanup starts through
the memoized promise, preserving identity before callbacks can reenter it.

Six regressions close/dispose from each publication callback boundary. All six
failed before the fix and now pass, checking exact added-tool prefixes, context
callback counts, absent completion notices, and unset loaded state. Another test
verifies shared cleanup identity, one close operation, and immediate rejection of
new load admission. All 34 focused discovery/runtime-delivery tests pass. Full CI
passed: 2,035 Bun tests plus 71 EoH tests (2,106 total), zero failures,
including typecheck, lint, formatting, dead-code and documentation gates.

## Give MCP tool discovery a concrete lifecycle owner

Extracted McpToolDiscovery from ToolRouter. It owns one-shot load coalescing,
loading/loaded status, server/error/context snapshots, tool/context publication,
completion notice, and suppression after shutdown. ToolRouter supplies registry,
current tool names, and publication callbacks while retaining routing, device
mounting, registry configuration commands, and resource-catalog composition.
Removed the unused generic ToolProvider abstraction: no other provider implemented
or consumed it, and the concrete owner expresses the actual lifecycle.

Closing MCP discovery now marks its publication lifetime closed even when callers
invoke closeMcp separately from closing the whole router. A pending registry load
can finish, but cannot add tools, refresh context, update counts, or emit a loaded
notice afterward. Existing process cleanup remains owned by McpServerRegistry.
This does not add reconnection/retry semantics or change config enable/disable.

New owner regressions verify concurrent callers share one load, successful tools
and connection-error context publish once, close-before-completion suppresses all
late state/publication, and later load requests do not restart a closed owner.
All 27 focused discovery/runtime-delivery tests pass; the initial 29-case runtime
and MCP-context check also passed. Full CI passed: 2,028 Bun tests plus 71 EoH tests (2,099 total), zero
failures, including typecheck, lint, formatting, dead-code and documentation
gates.

## Validate sandbox profiles at policy and command-construction boundaries

ToolRouter's session mode setter already rejected invalid profiles, but the
exported default setter and Bubblewrap command builder did not. The sandbox tool
also trusted its injected getProfile callback. An invalid dynamic value could
therefore reach the builder without matching either namespace-policy branch.
A shared assertion now validates default-policy updates, session-policy updates,
command construction, and the tool's resolved policy before probing or launch.
Invalid input cannot change the previous default or silently select partial
isolation. The private execution helper is reached through that validated tool
boundary; it is not a separately exported public API.

One regression exercises undefined/null, booleans, empty/uppercase/unknown strings,
objects, and arrays across default mutation, builder construction, and dynamic
tool execution. It checks unchanged default state and rejection in every path.
All twelve focused sandbox-runtime/direct-command tests pass, including existing
real execution checks. Full CI passed: 2,026 Bun tests plus 71 EoH tests (2,097 total), zero
failures, including typecheck, lint, formatting, dead-code and documentation
gates. The scope
remains /sandbox and the sandbox device; ordinary host tools keep their own
execution policies.

## End transient runtime indicators with their owning lifetimes

RuntimeActivity retained retry/repair indicators after agent_end, and the runtime
conversation-reset hook only cleared token count. Run start/end now clear retry
and repair state. A conversation reset clears token count/maximum, run indicators,
and subagent tracking, and publishes the reset status when a phase is available.
The public runtime reset already rejects active work, so this full reset does not
silently hide a legitimately running worker.

Main-run completion does not clear active subagents: delegated work owns its own
start/end events and can outlive that run. Their count changes only with worker
lifecycle events or an authorized idle conversation reset. This avoids replacing
one stale-state problem with an inaccurate zero-worker projection.

Regressions cover completed/cancelled/failed terminal runs with retry/repair state,
preservation of an independently active worker until its end event, and a full
conversation activity reset including published status and context limits. All
thirteen focused activity/lifecycle tests pass. Full CI passed: 2,025 Bun tests plus 71 EoH tests (2,096 total), zero
failures, including typecheck, lint, formatting, dead-code and documentation
gates.

## Carry explicit native write outcomes instead of inferring them from content

Native filesystem, archive, and SQLite writes now return explicit ToolResult
isError true/false alongside their existing display text. Successful overwrite
output can contain arbitrary highlighted file content, including error/traceback
words; it must not become an Auto failure merely because those words appear.
Read-before-write and stale-read guards now explicitly fail even when their text
does not match the legacy failure heuristic. No-op, creation, append, truncated
success display, and container success all explicitly succeed.

Unsupported resource options and structured-write exceptions explicitly fail.
Custom internal-URL backends returning legacy strings retain their existing
contract and fallback classification; this does not infer their outcome from a
new heuristic. Device dispatch remains routed through the registry.

Registry-level regressions cover error words in successful overwrite content,
no-op/append success, unread/stale guards, archive success/unsupported append, and
SQLite success/malformed input. Both new tests pass, as do all 64 focused existing
resource, archive/SQLite, queue, and protocol-handler tests. Full CI passed: 2,021 Bun tests plus 71 EoH tests (2,092 total), zero
failures, including typecheck, lint, formatting, dead-code and documentation
gates.

## Distinguish empty-file creation from an unchanged existing file

MutationSession's no-op check compared before/after content hashes only. For a
new empty file both representations are empty strings, so native write reported
no change and left the requested file absent. New-file intent now participates in
change detection. Empty creation reaches the existing missing-file precondition
and atomic commit, records one affected file and zero changed lines, and reports
creation through the native write tool. Existing empty-to-empty updates remain
no-ops; repeated creation intent still rejects an existing destination.

Two regressions failed before the fix: direct MutationSession creation and native
write through ToolRegistry. They now verify actual empty-file existence, accurate
applied/changed/affected-file/line evidence, duplicate-creation rejection, existing
empty no-op behavior, and the public zero-lines/zero-bytes creation result. All
fourteen focused atomic/queue/native-write tests pass. Full CI passed: 2,019 Bun tests plus 71 EoH tests (2,090 total), zero
failures, including typecheck, lint, formatting, dead-code and documentation
gates.

## Preserve committed mutations when later processing fails

MutationSession apply/delete/move previously returned applied:false and zero
affected files for any error in a broad try block, including snapshot bookkeeping
or diff generation after the destructive filesystem operation had succeeded.
Each now records the commit boundary immediately after write/unlink/rename and
preserves applied/affected-file evidence on subsequent failure. Move errors refer
to the destination after a committed move; diagnostics distinguish post-commit
processing failure from a failed mutation. A second diff-generation failure while
building a write-error result falls back to an empty diff instead of discarding
the mutation result entirely.

Atomic replacement now restores permissions on the temporary file before rename.
Thus a permission-setting error occurs before commit, rather than causing the
primitive to reject after the destination was already replaced. This is receipt
fidelity for known operation completion, not rollback or proof of external effect
state after ambiguous filesystem failures. Higher-level multi-operation effects
retain their separate receipt semantics.

Three regressions inject snapshot-bookkeeping failure after apply/delete/move and
compare applied status, affected-file counts, errors, and move destination against
actual disk state. All three failed before the fix and now pass. All eighteen
focused atomic/native-edit tests pass. Full CI passed: 2,017 Bun tests plus 71 EoH tests (2,088 total), zero
failures, including typecheck, lint, formatting, dead-code and documentation
gates.

## Make post-edit syntax checks parse-only

The post-edit parse check previously launched npx tsx and imported the edited
module. That could execute arbitrary top-level application behavior, resolve
project imports, wait for runtime work, and misclassify thrown SyntaxError text as
a syntax regression. It now scans source with Bun.Transpiler using the matching
JS/JSX/TS/TSX loader. No edited-module execution or dependency resolution occurs.
Bun hosts parse directly; Node hosts use a fixed Bun helper program and separate
path/loader arguments, preserving Node support without package downloads.
Unsupported extensions, missing files, or an unavailable helper remain best-effort
null results. This is syntax inspection, not type checking or runtime validation.

The implementation follows the primary
[Bun Transpiler documentation](https://bun.sh/docs/runtime/transpiler), refreshed
2026-11-10. Tests cover all eight supported extensions, invalid syntax, typed JSX,
missing imports, unsupported/missing files, top-level writes and runtime errors
that must never execute, plus actual Node-host fallback and quote/space paths.
All thirteen focused parser/native-edit tests pass. Full CI passed: 2,014 Bun tests plus 71 EoH tests (2,085 total), zero
failures, including typecheck, lint, formatting, dead-code and documentation
gates. Partial-mutation receipt fidelity remains a separate audit item;
this execution issue took priority when found during that inspection.

## Carry mutation cancellation through the pre-commit boundary

Native write/edit now pass their execution signal into MutationSession's path
policy. Apply checks the owner and optional per-write signal together, forwards
the resulting lifetime to atomicWriteFile, and rejects pre-cancelled work. Delete
checks before removal; move checks again after asynchronous destination-directory
creation and before rename. These guards prevent late native planning from
starting another owned mutation after cancellation.

Atomic replacement checks cancellation at entry, before temporary-file creation,
and immediately before destination rename. Cancellation after preparation removes
the temporary file through the existing finally cleanup. Append checks at entry
and after asynchronous metadata validation before submitting appendFile; both
normal write append paths supply the tool signal. A filesystem operation already
submitted may complete: these are pre-commit guards, not rollback or cancellation
of kernel filesystem work. Archive/SQLite and custom URL-backend active writes
retain their separate implementation lifetimes; their queue guards remain in place.

A deterministic primitive regression aborts when its expected-content precondition
is read after temporary-file preparation, verifies unchanged destination and temp
cleanup, then checks pre-aborted creation. Session/append coverage rejects cancelled
apply/delete/move/append and independently cancelled per-write options under a live
owner. All twenty focused atomic, native-edit, and queue tests pass. Full CI
passed: 2,012 Bun tests plus 71 EoH tests (2,083 total), zero failures,
including typecheck, lint, formatting, dead-code and documentation gates.

## Honor atomic replacement content and creation preconditions

The shared atomicWriteFile primitive accepted expectedContent but explicitly
skipped verification, assuming the earlier read-tracker check was sufficient.
That check precedes asynchronous temporary-file preparation and does not enforce
the primitive's advertised precondition. The primitive now compares current
content after writing/flushing/closing its temporary file and before rename,
unless the caller explicitly opts out. Mismatch rejects and removes the temp file.

MutationSession also forwards new-file intent as expectedMissing, and normal write
proposals now identify new files. Creation uses the missing-file precondition;
existing-file replacement uses exact expected content. An explicit skipContentCheck
retains its documented opt-out. This is best-effort stale detection before commit,
not cross-process compare-and-swap: another writer can still race the final check
and rename. It does not resolve the separate active-mutation cancellation audit.

A regression failed before the fix when wrong expected content silently overwrote
external data. It now verifies rejection, preserved content, temp cleanup, and a
matching replacement. Another test covers successful creation, rejection when the
target already exists, explicit content-check bypass, and cleanup. All eighteen
focused atomic-write, native-edit, and mutation-queue tests pass. Full CI passed: 2,010 Bun tests plus 71 EoH tests (2,081 total), zero
failures, including typecheck, lint, formatting, dead-code and documentation
gates.

## Separate native edit-engine ownership from the tool interface

Moved the native replacement/hashline adapters into tools/support/native-edit.ts.
That module owns native store/session creation, hashline header-path validation,
native-to-MutationSession proposal conversion, mutation receipt aggregation,
diff generation, and session cleanup. The edit tool retains schema/prompt
metadata, argument normalization, path/access/read checks, queue admission,
post-edit parse checks, and user-facing ToolResult formatting.

The existing Edit type remains exported from the old tool path through a type
re-export. Native loading remains lazy inside execution helpers; tool definition
construction does not initialize the addon. Engine behavior and mutation/receipt
contracts are preserved. The tool module is 345 lines, with the 353-line engine
adapter now independently navigable behind its execution interface.

All sixteen focused hashline/diagnostics and file-queue tests pass. No tests were
added only to mirror the extraction. Full CI passed: 2,008 Bun tests plus 71 EoH tests (2,079 total), zero
failures, including typecheck, lint, formatting, dead-code and documentation
gates.
The recorded long soak remains evidence for its earlier source snapshot.

## Put structured-resource write dispatch behind one interface

Moved archive-member and SQLite-row write dispatch from the native write tool to
its support/structured-write.ts module. The dispatch interface owns selector
recognition, append restrictions, container read/staleness policy, allowed-path
checks, queue admission with cancellation, operation selection, and result/error
formatting. It returns undefined for ordinary paths, preserving their direct
file-write flow without an added asynchronous yield.

The write tool now composes URL routing, one structured-resource dispatch, and
normal filesystem mutation. Archive/SQLite implementation dependencies no longer
sit in the ordinary file-write module. The write tool is 287 lines; the extracted
owner is 131 lines. This is an ownership refactor with existing result contracts,
not a new storage backend or change to permission/sandbox scope.

All 48 focused archive/SQLite, resource-routing, and mutation-queue tests pass.
No tests were added merely to mirror the relocation. Full CI passed: 2,008 Bun tests plus 71 EoH tests (2,079 total), zero
failures, including typecheck, lint, formatting, dead-code and documentation
gates. The preceding 500-turn soak source fingerprint predates this
extraction and remains historical evidence for its recorded source snapshot.

## Refresh sustained runtime evidence and separate reliability from quality

On 2026-11-10, reran `bun run bench:harness-soak 500 250 50` after the recent
settings, task-policy, permission, scheduling, and file-queue changes. It passed
500 independently journaled tool steps, 1,000 scripted HTTP requests, and nine
provider-confirmed disk-history restores in 255.748 seconds. Four scheduled
compactions saved 7,185, 3,202, 4,300, and 2,191 tokens; five were no-ops. The 181
compaction notifications also include automatic compaction. Max request size was
73,355 characters. All sampled FD counts were 17, ending at 14 after shutdown.
Heap samples started at 8.26 MiB, ended at 15.42 MiB, and peaked at 25.12 MiB;
event-loop lag p95 was 0.571 ms, max 23.638 ms. This bounded observation is not a
leak proof or controlled performance comparison.

Report: `/tmp/logician-harness-soak-sCEwBZ/soak-report.json`, with its sidecar
source manifest. Bun 1.4.4, Linux x64, dirty worktree. The 865-file scoped source
fingerprint matched at start/end:
`1f137814e2cd1ce234833e885458da3229770edf0d420d4511bc0146d13c7e34`.
No source changes were made during the run. The Minimal scripted fixture still
omits Auto/todo policy, optional services, live goal grading, and sandbox-specific
paths; targeted regressions establish those separate contracts. The local model
endpoint at 127.0.0.1:8080 was freshly rechecked and still refused connection, so
no live-model quality or latency result is claimed.

Refreshed primary sources: the October 2026
[Apple research summary](https://machinelearning.apple.com/research/harness-autonomous-ml-engineering)
reports no advantage from elaborate harnesses under equal time/backbone conditions
in its MLE setting; the October 5 v4 abstract of
[Rethinking the Evaluation of Harness Evolution for Agents](https://arxiv.org/abs/2607.12227v4)
emphasizes matched budgets and held-out evaluation. Only the summary/abstract were
reviewed, not full methods or a replication. These do not establish Logician's
quality. [Anthropic's April 8 architecture account](https://www.anthropic.com/research/managed-agents)
separates durable session storage, loop policy, and execution adapters. The project
inference is to preserve replaceable ownership boundaries while measuring policy
benefits, not accumulate features and infer quality from their presence.

Updated the evaluation guide with a claim/evidence matrix, frozen-model and
matched-budget protocol, held-out acceptance requirements, and explicit CLI limits:
wall time is enforced; token/cost limit declarations are rejected. Documentation
source-path validation passes. The previous full CI result remains 2,079 tests,
zero failures; this turn changes documentation and gathers benchmark evidence.

## Canonicalize missing file destinations through existing directory aliases

The realpath-keyed mutation queue previously fell back to the lexical absolute
path whenever the target did not exist. A new file reached through a symlinked
directory could therefore acquire a different queue from the same destination
reached through its real directory. Queue-key resolution now walks upward to the
nearest existing ancestor, canonicalizes it, and appends the missing suffix.
Existing-file realpath behavior and unrelated-file concurrency remain intact.

Three filesystem regressions cover an immediate missing file, multiple missing
parent directories, and an existing file through a stable directory symlink.
Each holds the real-path owner, registers its alias waiter, uses an unrelated
registration sentinel to establish admission, and verifies the alias waits until
the owner releases. Before the fix, both missing-path cases failed while the
existing-file case passed; all five queue tests now pass. This addresses stable
directory aliases, not hard-link identity, concurrent symlink retargeting, or
cross-process mutation coordination. Full CI passed: 2,008 Bun tests plus 71 EoH tests (2,079 total), zero
failures, including typecheck, lint, formatting, dead-code and documentation
gates.

## Prevent cancelled queued file mutations from starting later

Native file mutations already share a realpath-keyed serialization queue, allowing
unrelated files to overlap. The queue did not inspect cancellation, so a write
whose registry caller had already been cancelled could later acquire the queue
and mutate a file. Queue admission and callback start now check the caller's
signal. Native write (ordinary, archive, and SQLite paths) and edit pass their
execution signal into that owner.

Cancelled admitted slots still wait behind their predecessor before releasing.
This preserves the dependency chain and prevents later callers from bypassing an
active writer. It stops cancelled queued work from starting; it does not promise
to undo or interrupt a mutation already inside its callback, nor does it change
cross-process filesystem coordination or alias-key behavior.

Queue coverage holds an owner, cancels its waiter, confirms an unrelated path can
finish, and verifies the surviving successor runs after the owner. A real registry
write regression cancels while queued, receives the registry cancellation result,
releases the owner, drains the same-file queue with a sentinel, and verifies the
file was never created. Both focused tests pass. Full CI passed: 2,005 Bun tests plus 71 EoH tests (2,076 total), zero
failures, including typecheck, lint, formatting, dead-code and documentation
gates.

## Resolve tool ordering from prepared call arguments

The local oh-my-pi reference resolves shared/exclusive scheduling from prepared,
hook-revised arguments and falls back to exclusive execution on resolver errors
(repos/oh-my-pi/packages/agent/src/agent-loop.ts). Logician now supports a matching
capability through its existing executionMode field: either the legacy static
parallel/sequential value or an argument-dependent resolver. Throwing or invalid
resolvers fall back to sequential barriers. Omitted mode preserves the existing
parallel default; the batch-level sequential setting remains authoritative.

The scheduler consults the final redirected tool and hook-revised arguments.
Bounded shared stages, exclusive ordering barriers, and model-order results retain
the existing scheduler owner. Native todo view calls opt into shared scheduling;
all task mutations remain sequential. This enables mixed read/mutation tools to
express their actual ordering needs without introducing another scheduling API.

Three real batch regressions hold concurrent calls before a dynamic barrier,
verify the barrier waits for them, hold the barrier and verify later calls wait,
then check ordered results. They cover normal sequential classification, throwing
resolvers, invalid resolver values, and hook-revised arguments. All ten focused
scheduling tests pass. Full CI passed: 2,003 Bun tests plus 71 EoH tests (2,074 total), zero
failures, including typecheck, lint, formatting, dead-code and documentation
gates.

## Include permission-request publication in its cancellation lifetime

Permission approval already raced cancellation, but its preceding asynchronous
request-event publication happened outside the scope. A listener that did not
settle could therefore keep a cancelled tool batch waiting before the approval
handler even began. Publication now shares the approval CancellationScope. A
post-publication signal check prevents a late listener completion from opening
an approval request after cancellation.

A real tool-batch regression holds the permission-request event listener, cancels,
and verifies the batch settles with a cancelled tool result, zero executions,
and no policy denial. It then releases publication and verifies the approval
handler is never called and no session grant is installed. All twelve focused
permission-batch tests pass. This change covers permission-request publication;
it does not claim to cancel arbitrary side effects inside event listeners or
make every other asynchronous event publication cancellable. Full CI passed: 2,000 Bun tests plus 71 EoH tests (2,071 total), zero
failures, including typecheck, lint, formatting, dead-code and documentation
gates.

## Require explicit valid permission decisions at execution boundaries

The tool execution gate previously treated any approval-handler answer other than
deny as approval. It now allows only allow/always, handles deny normally, and
records malformed answers as fail_closed denials without executing or remembering
approval. The interactive gateway independently rejects malformed replies before
removing a pending resolver, allowing a later valid answer or cancellation to
settle it. This protects both custom core handlers and runtime UI adapters.

PermissionPolicy validates construction and mode updates before assignment.
Invalid dynamic input leaves the current mode unchanged and cannot produce the
runtime gateway's success notice. Explicit null is rejected; omitted mode retains
the default. No new behavior for already-pending requests on valid mode changes
is introduced by this validation work.

A real tool-batch regression submits undefined, null, booleans, unknown strings,
objects, and arrays from approval callbacks, verifies zero executions, a denial
event/count, and no remembered approval. Gateway tests verify malformed replies
retain the resolver/listener until a valid answer, then release it, and verify
invalid mode construction/update with unchanged state and no notice. All sixteen
focused tests pass. Full CI passed: 1,999 Bun tests plus 71 EoH tests (2,070 total), zero
failures, including typecheck, lint, formatting, dead-code and documentation
gates.

## Keep interactive permission approvals literal

Interactive always-allow decisions previously interpolated the tool's primary
argument into a configured glob rule. A literal asterisk or question mark in an
approved command could therefore authorize different commands later. Interactive
approvals now store literal primary argument text and compare with string equality,
preserving spaces, newlines, and metacharacters without regex boundary behavior.
Configured allow/deny rules retain their explicit glob semantics.

Batch approvals record each literal command member, using the existing policy
that every member must be allowed. Configured deny rules continue to take
precedence over session approvals. This is primary-argument permission matching,
not equality of every tool argument or a guarantee about shell behavior. The
legacy explicit restoreSessionAllow rule-import API retains its rule semantics;
no production caller currently restores interactive approval strings through it.

Regressions cover wildcard/regex text, whitespace, trailing newlines, exact batch
members, changed batch commands, configured glob compatibility, and deny
precedence. All ten focused permission tests pass. Full CI passed: 1,996 Bun tests plus 71 EoH tests (2,067 total), zero
failures, including typecheck, lint, formatting, dead-code and documentation
gates.

## Give textual settings one owner and validate before mutation

Extracted the /settings command from the general local-handler registry into
commands/settings-command.ts with an explicit dependency subset. The module owns
text parsing, validation, application, and persistence. Inference and permission
choices read the shared settings schema instead of duplicating the inference list.

Compaction and diagnostics now require on/off; missing or misspelled values no
longer silently disable and persist a feature. Permission input must match a
schema choice before reaching the runtime or disk. The parser retains the entire
value, so trailing numeric/enum garbage is rejected instead of ignored. Inference
values are normalized before application, fixing uppercase inputs that previously
reported success while the helper ignored them. Auto execution policy accepts the
same normalization. Model names retain their complete value.

Regressions cover rejected boolean/permission/trailing inputs with no side effects
or saves, every declared permission, valid on/off persistence, every declared
inference mode in uppercase, and uppercase Auto. Existing numeric command/overlay
coverage also passes. Full CI passed: 1,994 Bun tests plus 71 EoH tests (2,065 total), zero
failures, including typecheck, lint, formatting, dead-code and documentation
gates.

## Parse numeric settings consistently without truncating input

The slash-command and settings-overlay paths now share a numeric input parser.
Token and iteration limits require complete positive decimal integers within the
safe integer range. Inputs such as 12oops, 1.5, 1e3, or an unsafe integer are
rejected instead of being truncated or rounded. Temperature accepts complete
finite decimal input within 0–2, including decimal scientific notation, while
empty input and hexadecimal coercion are rejected. Typed runtime settings keep
their separate schema contract; this change governs user-entered text.

Parser boundary coverage includes whitespace, leading zeros, safe integer limits,
nonfinite values, bounds, and decimal syntax. A command/overlay integration test
submits eleven malformed inputs through both paths and verifies no runtime update
or configuration save, then verifies successful application and persistence of
valid limits and temperature. Full CI passed: 1,992 Bun tests plus 71 EoH tests (2,063 total), zero
failures, including typecheck, lint, formatting, dead-code and documentation
gates.

## Keep rejected live settings consistent in the TUI

Inference and thinking helpers now update local state and the status display only
after the runtime accepts the patch. The settings overlay catches application
errors, displays the reason, and stays open for retry instead of allowing the
exception to escape the event handler. Rejected runtime updates do not reach
persistence or success notifications. Successful application restores the hardware
cursor when dismissing the overlay, matching its explicit close path.

Regressions inject a runtime rejection and check unchanged inference/thinking
state, no display update, and no success notification. An overlay regression
checks that rejection leaves the overlay open without saving, then retries the
same selection successfully and verifies persistence and dismissal. All five
focused tests pass. Full CI passed: 1,990 Bun tests plus 71 EoH tests (2,061 total), zero
failures, including typecheck, lint, formatting, dead-code and documentation
gates.
These checks cover runtime rejection, not rollback after a successful runtime
change followed by a separate persistence failure.

## Validate live settings before capability propagation

Live runtime settings now pass through a side-effect-free preflight in the
application configuration group before the gateway invokes any host setter.
Numeric ranges and enums reuse the settings schema; toggles require booleans,
guard mode requires its declared enum, and reasoner selection is normalized and
checked against the registry. Unknown fields are rejected. The same module owns
the gateway's toggle list and type, retaining the old type export for callers.

Previously, an invalid later field could follow already-applied thinking,
temperature, or feature changes. Regression coverage now submits mixed patches
with invalid numeric, enum, reasoner, boolean, null, and unknown fields and checks
that configuration, session/backend updates, feature state, and events remain
unchanged. A public AgentRuntime regression verifies rejection before propagation
and successful application of a valid Auto execution-profile patch. This prevents
partial changes caused by validation errors; it does not provide transactional
rollback if a valid capability setter fails operationally.

All eight focused settings tests pass. Full CI passed: 1,988 Bun tests plus 71 EoH
tests (2,059 total), zero failures, including typecheck, lint, formatting,
dead-code and documentation gates.

## Wire task reminders to their actual prompt and tool lifetimes

Task reminder/mutation budgets were labelled per-prompt but resetCycle was never
called at prompt startup. Mid-run nudges were only checked in beforeAgentStart,
so they could not reach an ongoing tool loop. Startup now resets policy budgets;
successful mutating tool results check and dispatch progress reminders into
steering during that same prompt. Each mid-run nudge requires 12 fresh mutations,
with the existing two-nudge cap per prompt. Task touches still reset the mutation
counter.

Completion reminders retain duplicate suppression while waiting for progress.
A material phase/task/status/blocker change clears that wait, allowing another
reminder within the existing three-reminder prompt budget. Annotation-only
changes do not reset it. A new prompt receives a fresh budget. Policy comparison
uses only declared task policy fields, independent of metadata/property order.

Owned hook adapters now check cancellation before host calls and again after
awaiting them, so a late host callback cannot steer a new run, consume its policy
budget, or apply stale task policy actions. Existing host decisions and legacy
JSON result adaptation remain composed.

A real AgentSession regression executes 12 mutating calls, verifies the reminder
in the next provider input, completes the task, and stops in the same prompt.
Interface regressions cover fresh-mutation spacing/caps, per-prompt reset,
material versus annotation-only progress, completion limits, and late cancelled
stop/tool callbacks. The error-budget regression seeds its mutation pressure
inside the prompt rather than before the newly enforced cycle reset. All 15
focused runtime-task and policy-hook tests pass. Full CI passed: 1,986 Bun
tests plus 71 EoH tests (2,057 total), zero failures, including typecheck,
lint, formatting, dead-code and documentation gates.

## Put task state, policy synchronization, and progress lifetime under one owner

Added RuntimeTasks in the application tasks group. It owns the TaskStore, live
read-only ledger, policy tracker, progress-event projection, and store subscription.
AgentRuntime now wires its host callbacks and delegates hook construction,
conversation clearing, and shutdown detachment instead of maintaining a second
store-to-tracker/event synchronization block. Task progress lifetime and policy synchronization are now localized behind
the same interface.

The extraction exposed shallow task-object copies in TodoTracker. Tracker reads
and writes now copy task objects, so external input/snapshot mutation and a
progress observer changing its event cannot alter policy state. Projection also
normalizes blocked tasks into the event contract's pending-plus-blocker form
without casting incompatible status values. Clearing conversation tasks resets
policy reminder/mutation budgets as well as the store.

Interface regressions mutate emitted progress objects and task snapshots, verify
that pending-work policy still schedules its reminder, preserve duplicate-reminder
suppression, clear and reinitialize a conversation to permit a fresh reminder,
and exercise ledger/completion-event synchronization and idempotent observer
close. All 55 focused task/policy tests pass. Explicit custom tool ownership and
legacy JSON result adaptation remain supported through the existing hook module.
Full CI passed: 1,981 Bun tests plus 71 EoH tests (2,052 total), zero
failures, including typecheck, lint, formatting and dead-code gates.

## Group application modules by concern instead of one mixed services directory

Moved 28 application modules into concern groups while preserving class/function
names and package export names. Relative module references were rewritten in 29
files, including direct tests and callers. The former services directory is gone;
the application root retains its facade and shared composition vocabulary.

| Application folder | Ownership |
| --- | --- |
| commands | Dispatcher plus process, Python, sandbox, and queue commands |
| configuration | Agent config construction, live cfg, and runtime settings |
| conversation | Identity, queues, session construction, and kernel handoff |
| goals | Goal controller and independent evaluator |
| lifecycle | Startup, plugin lifecycle, runtime lifecycle/work, run coordinator, turn orchestrator, and session runner |
| events | Runtime activity and status projection |
| delegation | Product agent coordinator |
| tasks | Todo policy hooks and tracker |
| rules | Rule lifetime and TTSR coordination |

The migration checked all moved module bodies against saved originals after
masking relative module references and import ordering; all 28 matched. Workspace
typechecking and full CI passed: 1,978 Bun tests plus 71 EoH tests (2,049 total),
zero failures, including lint, formatting, dead-code/cycle and source-path gates.
No new behavior-mirroring tests were added for this reversible organization work.
Current architecture/package references follow the new folders; historical design
entries retain the locations that existed when those changes were recorded.
A current-source/current-doc search found no stale application/services references.

## Reject synchronous history reset while owned work is active

AgentSession.clearHistory lacked the idle assertion already used by setHistory,
manual compaction, and other history operations. An in-flight turn could clear
history and later publish its older run-local context back into the session.
clearHistory now checks idle before lifecycle notifications or history mutation.
AgentRuntime.reset also checks its centralized work owner before pausing the goal,
clearing tasks, or entering lifecycle reset. This covers admitted turns, direct
commands, delegated work, and goal work represented by RuntimeWork.

The synchronous reset interface does not cancel/drain implicitly: callers first
interrupt active work and await cancellation, then reset. A real core-session
regression holds a provider response pending, attempts history clearing, verifies
unchanged canonical history, and clears successfully after settlement. A runtime
regression admits Python work, attempts reset, verifies its task list is retained,
then resets successfully once idle. All 47 focused session/runtime-work tests
passed. This change adds entry-time admission guards rather than a new history
persistence or kernel-reset policy. Full CI passed: 1,978 Bun tests and 71
EoH tests (2,049 total), zero failures, including typecheck, lint, formatting,
dead-code and documentation gates.

## Validate and normalize deadlines at the shared cancellation owner

CancellationScope forwarded any positive timeout to native setTimeout. Infinity
and values above the signed 32-bit timer limit could overflow into an immediate
abort, while negative/NaN values silently disabled the deadline. The shared owner
now rejects non-finite, negative, and greater-than-2,147,483,647 ms values before
attaching parent listeners. Zero/undefined keep their no-deadline semantics.
Positive fractional milliseconds round upward, and timeout diagnostics report
the effective duration used by the timer.

Tests inspect real parent listener counts after invalid construction and close,
verify zero and maximum deadlines without spurious immediate abort, exercise
fractional timeout delivery, and execute the tool registry with invalid extension
deadlines. Invalid tools return structured errors without entering extension work.
All 34 focused cancellation-scope and registry tests passed. This centralizes
the last-line timer validation; feature-specific contracts may keep stricter
bounds or positive/integer requirements. Full CI passed: 1,976 Bun tests plus
71 EoH tests (2,047 total), zero failures, including typecheck, lint, formatting,
dead-code and documentation gates.

## Compose runtime and caller cancellation without widening either lifetime

ToolRegistry chose context.signal over the registry's owner signal. A caller
supplying an independent signal could therefore hide runtime shutdown or run
cancellation, including when a reusable cache entry was available. Distinct
signals now compose with AbortSignal.any; the existing single/identical-signal
path avoids creating a composite. The composed signal governs pre-admission
checks, execution scope, progress delivery, and final parent-abort checks.

Regressions cancel active non-cooperative work from either source and verify
that the other controller remains independent. Another covers pre-aborted owner
cancellation with a live per-call signal and an available cached success. A
parallel-call regression cancels one caller, confirms the owner and sibling are
live, and completes the sibling normally. All 25 focused registry tests pass.
This preserves owner cancellation as an upper bound without allowing one caller
to cancel unrelated work. Full CI passed: 1,972 Bun tests plus 71 EoH tests
(2,043 total), zero failures, including typecheck, lint, formatting, dead-code
and documentation gates.

## Make registry cancellation precede reuse and close progress delivery locally

ToolRegistry.execute looked up cached results before creating its cancellation
scope, so an already-aborted call could return cached success. It now checks the
applicable parent signal before preparation and cache lookup. This leaves valid
shared cache entries intact for other callers while returning a cancelled tool
error to the interrupted caller.

Direct registry progress callbacks also depended on outer harness adapters to
reject late updates. The registry now owns a progress-delivery gate around its
execution scope: updates are accepted only while execution is pending and its
scoped signal is live. The gate closes on success, timeout, failure, or abort.
Parent cancellation is rechecked before result processing/cache writes. Arbitrary
tool side effects still require cooperative cancellation; this closes progress
delivery rather than forcibly stopping JavaScript.

Error formatting now accepts unknown thrown/abort values instead of treating all
reasons as Error instances, preserving string cancellation reasons. Regressions
check pre-aborted cache hits without consuming the entry, progress closure after
success and cancellation, late-result cache isolation, and readable string
reasons. All 21 focused registry tests passed. Full CI passed: 1,968 Bun tests
plus 71 EoH tests (2,039 total), zero failures, including typecheck, lint,
formatting, dead-code and documentation gates.

## Bound retained tool-cache payload by bytes as well as entry count

The cache's entry limit did not bound retained structured metadata. Added a
16 MiB default encoded-payload budget alongside entry capacity. The optional
third ToolResultCache constructor argument lets embedding hosts choose another
positive safe-integer budget. Accounting uses node:v8 serialization of the key
and copied cache entry, covering rich structured data such as Maps and binary
buffers rather than relying on JSON's lossy view of them. Cache stats expose
retained encoded bytes and the configured budget.

Insertions evict least-recent entries until both limits fit. A result larger than
the entire budget bypasses caching and removes a stale previous replacement.
Uncopyable/unencodable metadata also bypasses reuse. Read recency does not change
byte accounting; replacement, expiry, file invalidation, and clear release it.
Tool execution and its returned result remain unaffected by cache eligibility.

Tests cover byte-pressure LRU behavior below the entry limit, replacement/clear
accounting, oversized binary and Map metadata, expiry and file invalidation,
invalid budgets, and registry re-execution with intact oversized output. All 25
focused cache/registry tests pass. This is a bound on retained encoded payload,
not on RSS, object overhead, temporary insertion buffers/copies, or arbitrary
allocations made by a tool before returning. Full CI passed: 1,965 Bun tests
plus 71 EoH tests (2,036 total), zero failures, including typecheck, lint,
formatting, dead-code and documentation gates.

## Mark successful task output explicitly so Auto does not classify its vocabulary

Todo errors were explicit, but successes still used plain strings. Auto therefore
used its legacy failure-text fallback on successful task summaries/views, where
labels such as "Investigate failed tests" and notes about failure cases are
ordinary task data. The todo adapter now returns ToolResult for successes too,
with isError=false and unchanged text content. Errors retain isError=true. This
uses the existing tool result union; direct callers must read content from the
result, as they already do for error objects and other structured tools.

A real AgentSession regression performs two task views with failure vocabulary
in the phase, task, and note. It checks both canonical success flags, normal
instruct-coding continuation, and absence of thinking-coding recovery escalation.
Task-store and runtime-isolation regressions consume the result contract rather
than assuming that successful output always has the string branch. The 38
existing task operation/Markdown content checks remain green; 52 focused task
and policy tests passed. Full CI passed: 1,961 Bun tests and 71 EoH tests
(2,032 total), zero failures, including typecheck, lint, formatting, dead-code
and documentation gates.

## Make advertised task details and notes functional

The todo schema and description advertised details and note, while operations
ignored both. Task operations now apply annotations to the resolved task for
start, done, block, unblock, or the new update operation. Update changes context
without changing status. Empty details clears context; notes append in order and
appear in task views. Task selection retains explicit phase handling and
ambiguity rejection.

Metadata must be text of at most 4,000 characters; notes must be nonempty after
normalization and a task supports at most 100 notes. The schema describes these
limits. Control sequences/newlines are normalized consistently with task labels.
Unsupported operation/metadata combinations return structured errors instead of
silently ignoring fields. Validation errors prevent the entire task transaction
from committing, including a requested status change when annotation validation
fails. Views remain read-only.

Tool-level regressions cover cross-phase annotation isolation, context replacement
and clearing, note ordering and visibility, unchanged status on update, and atomic
rejection of invalid types, oversized/empty metadata, unsupported combinations,
and note-cap overflow. All 45 focused task tests pass. Task state remains
runtime-owned and ephemeral; checklist Markdown conversion is not a durable
metadata archive. Full CI passed: 1,960 Bun tests plus 71 EoH tests (2,031
total), zero failures, including typecheck, lint, formatting, dead-code and
documentation gates.

## Keep fresh and restored evaluator findings in the same data-only prompt format

Restored checkpoints were labelled as data, but fresh NO reasons were interpolated
into the next work instruction as ordinary text. Moved goal prompt construction
to goal-prompts.ts and use one builder for initial work, resume, and continuation.
The original objective is serialized separately and explicitly retains its full
scope. Findings are JSON-quoted historical checkpoint data, bounded to 4,000
characters, with the evaluated turn. The surrounding instruction states that a
finding cannot replace the objective, change scope, grant permission, or override
governing instructions. Continuations use the checkpoint already recorded by the
tracker rather than the unbounded raw evaluator response.

The evaluator system prompt has the same source owner. Existing imports from
goal-tracker.ts remain supported by re-export; its legacy static evaluator prompt
builder remains compatible. GoalController owns execution/state transitions
instead of duplicating policy text across work paths.

A controller regression supplies an oversized instruction-shaped NO reason with
newlines and a closing checkpoint marker, then verifies that the next work turn
retains the exact original objective and a JSON-parsable, bounded finding. The
existing disk restore regression still checks historical revalidation. All 19
focused controller tests pass. Full CI passed: 1,958 Bun tests plus 71 EoH
tests (2,029 total), zero failures, including typecheck, lint, formatting and
dead-code gates. These checks establish prompt construction and
state invariants; they do not prove general model resistance to prompt injection.

## Bound independent goal grading and preserve explicit tool outcomes in evidence

GoalController awaited its evaluator directly, so a custom or wedged evaluator
ignoring its signal could keep pause and shutdown waiting indefinitely despite
the backend's request-timeout hint. Each independent check now runs in an owned
CancellationScope with the goal signal and a 15-second default wall-clock bound.
The controller dependency may supply another positive integer timer-safe bound.
Cancellation releases the wait; deadline expiry pauses the goal through the
existing failure path, without consuming another work turn. Late evaluator
results cannot record achievement or resume the loop. Evaluator callbacks still
need to cooperate to release their own I/O/resources.

Canonical grading evidence previously selected status metadata only from details,
omitting the top-level tool isError field introduced in the result-fidelity work.
Evidence now retains explicit true/false status, appended after content so it
survives the common oversized-output tail truncation case. This also makes the
existing evidence-stability check sensitive to outcome changes without text
changes. The character budget remains authoritative; tiny budgets cannot retain
all fields.

Regressions exercise neutral-worded failure and explicit success evidence,
oversized-output truncation, pause during an uncooperative evaluator, deadline
expiry with a late YES, and the consumed work-turn count. All 18 focused goal
controller regressions passed. Full CI passed: 1,957 Bun tests and 71 EoH
tests (2,028 total), zero failures, including typecheck, lint, formatting,
dead-code and documentation gates.

## Bound sandbox deadlines consistently across direct and registered execution

Sandbox execution accepted arbitrary finite seconds, so large values could
overflow JavaScript timers; the outer registry deadline also added 30 seconds
without reserving space for that grace period. It additionally coerced strings,
booleans, and null. A shared timeout validator now accepts numeric values from
0.001 through 2,147,453.647 seconds, defaults to 60 seconds, and rejects invalid
values before filesystem checks or execution. The schema declares the same
bounds. The registry deadline rounds upward to milliseconds and adds its grace
within the signed 32-bit timer limit; omitted timeout now explicitly resolves
to 90 seconds including grace. Timeout messages use the validated duration.

A direct-tool regression checks invalid types, non-finite values, sub-millisecond
values, and oversized timers, plus minimum, default, and maximum registry deadlines.
The existing real host-cancellation and isolated-timeout regressions pass;
19 focused sandbox tests passed with zero failures. Full CI passed: 1,954 Bun
tests plus 71 EoH tests (2,025 total), zero failures, including typecheck, lint,
formatting, dead-code and documentation gates. This does not expand the
sandbox policy to ordinary host tools or change profile ownership.

## Revalidate the current source with a fingerprinted 500-turn recovery soak

Ran `bun run bench:harness-soak 500 250 50` after the hook, session-compaction,
task ownership, result fidelity, cache, and runtime-worker changes. The scripted
HTTP fixture passed 500 verified steps and 1,000 requests in 255.650 seconds.
All nine orderly runtime recreations restored exact disk history and were
confirmed by the next provider input. Four scheduled manual compactions saved
7,186, 3,203, 4,301, and 2,192 tokens; five saved none. The observed compaction
notification count was 181, including automatic events, rather than a count of
only the nine maintenance calls.

File-descriptor samples were 17 throughout and 14 after shutdown. Sampled heap
went from 8.20 to 16.86 MiB, peaking at 24.45 MiB. Event-loop lag p95 was
0.665 ms, maximum 29.380 ms. Maximum request size was 73,355 characters. These
are observations from this bounded run, not proof of leak freedom or an improvement
relative to earlier timings.

Report: `/tmp/logician-harness-soak-ycDCHb/soak-report.json`.
The sidecar source manifest contains 856 files. Start/end scoped SHA-256 matched:
`9a3de7fee3a4ea03d618dc91d82f6db85da265c6d545a04cb88bfa95412b2d4b`.
Runtime was Bun 1.4.4 on Linux x64; Git reported dirty source. No audited source
was edited during the run. The fixture disables Auto inference, todo policy, and
optional capabilities; their separate regressions remain the corresponding
evidence. This is orderly history restoration, not goal/crash recovery or live
model-quality evidence. The configured local endpoint still refused connections.
Local reference revisions were rechecked: pi `ea1cfcc4c`, oh-my-pi `21f1188cf8`.

## Refresh evaluation research against late-2026 primary sources

Reviewed [OpenAI's 2026-11-03 eval/production behavior-gap study](https://alignment.openai.com/eval-production-behavior-gap).
In the safety decisions studied, evaluation success differed from matched
production cases; objective framing changed behavior, and matching itself had
limitations. This concerns safety evaluations in that study, not a measured
capability gap for Logician. Our engineering inference is to preserve task,
framing, harness, and budget provenance and avoid translating scripted fixture
scores into production-quality claims.

Also reviewed the abstract of the 2026-10-04 preprint
[Complex Agents, Shallow Tests](https://arxiv.org/abs/2610.04921), which reports
limited coverage of model-dependent harness paths and motivates contract-faithful
testing. This was an abstract-level review; its reported gains have not been
reproduced here. Our corresponding engineering direction is to retain real-loop
contract regressions and failure controls alongside broader soak observations,
without treating test count alone as proof of adequacy.

## Own runtime worker membership and cancellation in one module

AgentRuntime maintained separate worker lists for busy reporting, conversation
switch admission, cancellation, and shutdown admission. Cancellation also lost
all but the first failure, and a synchronous admission-close exception prevented
runtime cleanup entirely. RuntimeWork now owns the registered workers, aggregate
busy state, concurrent cancellation, and terminal admission closure. The facade
wires each worker once and delegates those operations. Goal evaluation/draining
now participates in the same conversation-switch busy check.

Cancellation invokes every adapter even if an earlier one throws synchronously,
drains all work, preserves the core session abort result, and retains every
failure. Stop publishes one shared promise before invoking admission closers,
attempts all closers synchronously, then runs the existing RuntimeLifecycle
cleanup even if admission failed. Reentrant or concurrent stop calls cannot
replace or repeat cleanup. RuntimeLifecycle continues to own resource release
order; capability workers keep their own execution/admission implementations.

Interface regressions cover cancellation start/drain ordering, session result
identity, synchronous/asynchronous error aggregation, reentrant stop, and cleanup
after admission failure. A public AgentRuntime regression verifies shared stop
identity, synchronous rejection of new turns, and idle state after cleanup.
Existing lifecycle-order and real Python/session-handoff regressions also pass.
Full CI passed: 1,953 Bun tests plus 71 EoH tests (2,024 total), zero
failures, including typecheck, lint, formatting and dead-code gates.

## Make tool cache reuse faithful and implement its LRU contract

ToolResultCache was documented as LRU but reads left insertion order untouched;
replacing a key at capacity also evicted an unrelated entry. Reads now refresh
recency, and replacement removes the existing key before considering eviction.
The registry caches reusable structured results through putResult, retaining
explicit outcome status, details, and termination decisions while omitting old
per-call identity. Legacy text-oriented put remains compatible.

Metadata is copied at insertion and lookup so caller or observer mutation cannot
poison later hits. Results with uncloneable metadata skip caching without
failing tool execution. Size must be a positive safe integer and TTL finite and
non-negative; zero TTL expires immediately, including within the same millisecond.
These are entry-count bounds, not a claim of a global memory-byte limit.

Canonical argument sorting used an ordinary object, so assigning a JSON key
named __proto__ dropped that key and could reuse the wrong result. The sorted
object now has no prototype. A regression distinguishes prototype-named fields
and values while preserving object-key-order equivalence.

Registry regressions exercise repeated reads under capacity pressure and cached
structured outcomes with nested metadata mutations. Direct-cache regressions
cover replacement without extra eviction, canonical keys, invalid capacities and
TTLs, immediate expiry, and uncloneable metadata. Cacheability remains opt-in;
side-effecting or time-varying tools must not request it. Full CI passed:
1,949 Bun tests plus 71 EoH tests (2,020 total), zero failures, including
typecheck, lint, formatting, dead-code and documentation gates.

## Give explicit tool outcomes precedence over Auto's legacy text heuristic

The previous error-fidelity change preserved explicit failures, but explicit
success was still collapsed into an absent status, so successful reports
containing words such as "Error handling" or "failed checks" could trigger
Auto inference recovery. Tool execution now preserves omitted versus explicit
false status separately from the boolean delivered in lifecycle events. A post
hook's explicit status override remains authoritative. Canonical messages carry
true or false when supplied; ordinary string results retain no status field.
Auto inference uses the explicit value when present and its legacy text pattern
only when status is omitted.

Successful cache entries retain the original optional explicit status. Cache
hits therefore classify the same way as uncached results without converting all
legacy strings into explicit success. Error results remain excluded from cache.
Two real-loop regressions produce success content containing failure vocabulary:
one verifies a cached tool result executes once across two calls and preserves
false metadata on both messages; the other verifies a post-hook override from
failure to success. Neither triggers repeated-failure recovery, and neither
leaks the internal field to provider messages. Existing explicit-failure and
legacy-text recovery regressions still pass. Full CI passed: 1,943 Bun tests
plus 71 EoH tests (2,014 total), zero failures, including typecheck, lint,
formatting, dead-code and documentation gates.

## Preserve task-operation failures through harness and Auto recovery signals

Rejected todo commands returned ordinary text, so execution events and policy
hooks treated them as successful tool calls. Validation, missing/ambiguous task,
and operation errors now return structured ToolResult values with isError=true;
successful todo output remains text-compatible. Argument parsing is shared
between preparation and direct execution, and non-object JSON becomes a missing
operation error rather than an accidental null/array dereference.

A second audit found createToolResultMessage ignored its error argument and
Auto counted failures only with a text regex. Canonical tool messages now retain
explicit failure metadata, and Auto counts that flag as well as its existing
legacy text fallback. Provider serialization continues to omit the internal
field. This does not change soft tool-call compliance into a task-success judge;
completion and task state retain their own policy contracts.

Tests cover structured errors with unchanged task state, malformed/non-object
arguments, and a real AgentSession whose rejected todo produces an error event
without clearing its mutation-reminder budget. The adaptive inference regression
now covers both legacy error text and structured failure with neutral wording,
checks the recovery preset after two failures, verifies canonical error metadata,
and checks that provider-bound messages omit it. Existing todo output and
successful-operation regressions continue to pass. Full CI passed with
1,941 Bun tests and 71 EoH tests (2,012 total), zero failures, plus typecheck,
lint, formatting, dead-code and documentation gates.

## Separate phased task operations and rendering from the tool adapter

The task tool mixed its schema, argument adaptation, command validation,
phase/task lookup, console rendering, Markdown round-trip, and ledger adapter in
623 lines. Moved operation validation/lookup into operations.ts (305 lines) and
rendering/Markdown into format.ts (153 lines); todo.ts is now a 179-line adapter
binding its schema, operation result, and TaskStore transaction. Existing public
imports for TodoOp, matching, Markdown conversion, standalone tool/state, and the
ledger remain available from todo.ts. TaskStore still owns mutations and observer
snapshots. Its stale source comment claiming branch persistence now states the
actual ephemeral ownership contract.

The operation audit found that lookup ignored an explicitly supplied phase:
identical labels in different phases could change the first matching task.
Lookup now honors the supplied phase and rejects ambiguous unscoped labels
without committing or notifying observers. The existing action fallback is
normalized before execution instead of being accepted by the adapter and then
ignored by the command handler. A tool-level regression checks repeated labels,
missing phases, atomic error rejection, scoped start/done/block/unblock, completion
transition identity, and the action alias. All 38 original operation/Markdown
regressions continue to pass through their unchanged imports. Full CI passed:
1,938 Bun tests plus 71 EoH tests (2,009 total), zero failures, including
typecheck, lint, formatting and dead-code gates. Documentation checks verify
54 literal source references across 27 pages against 825 source files.

## Own phased task state per runtime instead of per process

The phased todo implementation stored phases, completion transitions, and
listeners in module globals. Every default runtime shared those tools and task
notifications; ConversationSession also selected a global ledger only if tasks
already existed at session construction. Introduced TaskStore to own atomic
mutations, observer snapshots, and completion transitions. Tool and read-only
ledger factories bind to the same store, and the runtime injects its store
through default-tool construction and session wiring. Ledgers remain live when
a task list is initialized after session creation. ConversationSession preserves
an explicitly supplied config ledger when no dependency ledger is injected.

AgentRuntime subscribes to its store, uses its completion transitions instead of
recomputing them, and keeps its todo-policy tracker synchronized. Distinct
conversation switches and resets clear only the owning runtime's ephemeral task
list; same-session selection preserves it. Shutdown detaches its subscription.
Standalone legacy todo_tool/state exports retain a compatibility store; default
runtime construction does not use it. Explicitly supplied custom tool objects
retain the state ownership chosen by their caller. This is not durable task
restoration across conversation switches or process restarts.

Task snapshots now clone notes arrays, committed drafts are copied, transition
reads return copies, and each observer receives independent state and transition
copies. Tests cover independent runtime tools/events, same/different conversation
selection, reset isolation, stopped observers, standalone compatibility isolation,
live store-bound ledgers, and mutation through snapshots, retained drafts, and
observers. The 38 existing todo operation/Markdown regressions also pass.
Full CI passed: 1,937 Bun tests plus 71 EoH tests (2,008 total), zero
failures, including typecheck, lint, formatting, dead-code and documentation
gates.

## Carry cancellation through session-owned run compaction

Host ContextCompactor callbacks now accept an optional third AbortSignal, and
compactLoopContext releases cancelled host calls while discarding late results.
AgentSession forwards that signal through both recovery and proactive-compaction
wiring. SessionCompactor.compactDuringRun checks it between native pre-hooks,
extension events, engine execution, and post notifications. Pending waits release
on abort; late results do not advance to another stage. Summarizer callbacks
check cancellation before and after their work so a late summary cannot trigger
another summarization pass. Cancellation during post notification also returns
unchanged context to the caller rather than publishing a replacement afterward.

Pre/PostCompact compatibility lifecycle context now carries the scoped signal
through the runtime adapter into runHookEvent, enabling the existing subprocess
cancellation mechanism. A native pre-hook completing late cannot start the
compatibility PreCompact hook. Manual compaction's independent lifecycle remains
unchanged; these boundaries cover run-triggered compaction.

Regressions hold native pre-compaction, summarization, and post-compaction
callbacks pending, abort, and verify unchanged results with no history commits
or persistence. A real AgentSession regression triggers context-full recovery,
cancels inside its session-owned pre-hook, verifies idle state and exactly one
provider call, then releases the late summary and checks no retry or summary
history appears. Full CI passed: 1,935 Bun tests and 71 EoH tests (2,006 total), zero failures,
with typecheck, lint, formatting, dead-code and documentation gates.
Already-started callback side effects require cooperation;
this does not forcibly stop arbitrary JavaScript or retract prior events.

## Release host configuration refresh when a run is interrupted

The host refreshNextTurnConfig callback was awaited outside the native hook
boundaries. It now accepts an optional AbortSignal and runs through the shared
cancellation scope. Pre-aborted refreshes are skipped; cancellation discards a
late configuration result and stops preparation before applying settings,
rebuilding tools, or invoking prepareNextTurn. Existing callbacks that take no
arguments remain compatible.

Two real-loop regressions hold refresh pending until after cancellation and
terminal delivery, then either return replacement settings/backend or reject.
They verify one cancelled terminal event, unchanged canonical system history,
no preparation callback, one original provider call, and zero calls to the late
replacement backend. Existing successful partial-refresh and mid-preparation
steering regressions remain green.

Full CI passed: 1,931 Bun tests plus 71 EoH tests (2,002 total), zero
failures, with typecheck, lint, formatting, dead-code and documentation gates.

The configured local model endpoint was rechecked and still refuses connections
at 127.0.0.1:8080, so live model quality/latency evidence remains unavailable.
Session compaction needs signal ownership across extension callbacks and final
notifications; abandoning only its outer promise would permit late lifecycle
side effects and is not claimed as fixed here.

## Cancel provider and native compaction hooks before advancing work

Applied the shared cancellation boundary to beforeProviderRequest,
beforeProviderPayload, afterProviderResponse, and the native beforeCompact
path. Payload hooks now receive the request's scoped signal; their transform
throws on cancellation rather than returning the base payload to transport.
Provider retry admission checks cancellation before every attempt, including
abort triggered by agent_retry_start delivery. Post-response processing checks
abort before publishing an assistant message or exposing tool calls. Both
context-full recovery and emergency budget compaction preserve a cancelled
terminal outcome instead of reporting a failed compaction or retrying.

The hook suite exercises eleven pending callback positions. A separate local
HTTP regression runs the real OpenAIBackend and proves no request reaches the
server when cancellation happens inside a payload hook, even after its late
payload is released. Existing transport-field preservation and context-retry
regressions pass. Updated the earlier retry_start regression, whose old assertion
required a second request after cancellation; it now requires exactly one
attempt and a cancelled terminal event. Compaction signal assertions reflect
the scoped child signal while retaining the same cancellation state.

Full CI passed: 1,929 Bun tests and 71 EoH tests (2,000 total), zero failures,
plus typecheck, lint, formatting, dead-code and documentation gates.

Host-owned compactContext and configuration-refresh callbacks are separate
contracts and remain follow-up audit targets. Callback-owned side effects still
need cooperative cancellation.

## Release preparation and continuation hooks on run cancellation

Applied the shared cancellation boundary to prepareNextTurn,
getSteeringMessages, getFollowUpMessages, and shouldStopAfterTurn. Preparation
checks abort before the next phase; continuation checks abort before reporting
completion, and the outer loop checks again after draining follow-ups. This
preserves cancellation even when a stop hook eventually returns true or a
follow-up hook eventually returns another message.

The real-loop cancellation suite now exercises seven hook positions, holding
callbacks pending until after the run has returned, checking a single cancelled
terminal event, no extra provider requests, and no late message injection.
Full CI passed: 1,924 Bun tests plus 71 EoH tests, with zero failures;
typecheck, lint, formatting, dead-code and documentation gates also passed.
Provider hooks, native compaction, and arbitrary host configuration-refresh
callbacks still need separate review. Callback-owned side effects remain
cooperative.

## Cancel startup and request-context hooks without waiting for callback completion

Moved the existing tool-hook cancellation boundary into execution/hooks.ts so
startup, tool-choice, and request-context hooks share its ownership and cleanup
semantics. Pending callbacks can no longer keep those stages open after abort;
late returned decisions are discarded. Tool-choice and context rendering check
the run abort outcome before continuing to provider execution, including backends
that would ignore an already-aborted signal.

Three real-loop regressions hold each hook pending, cancel the run, assert one
cancelled terminal event and zero provider requests, then release the hook and
check that its late result cannot inject messages or launch a request. The
existing ten run-snapshot regressions also pass. Full CI passed with 1,920 Bun
tests and 71 EoH tests (1,991 total), including typecheck, lint, formatting,
dead-code checks, and documentation source checks. Arbitrary callback side effects
still require cooperation. Provider, preparation, steering, compaction, and stop
hooks remain separate follow-up audit targets; this change does not cover them.

## Record scoped source and environment provenance in soak reports

Soak reports recorded behavior and timing but did not identify the dirty source
state that produced them. Added per-file SHA-256 manifests and an aggregate
source fingerprint, covering selected text source formats under package src
trees plus package/root manifests. Untracked sources are included; symlinks are
skipped and empty source audits fail. Reports record Bun/platform/ABI metadata,
Git commit/dirty state, actual fixture options, and start/end source hashes. Git
queries disable optional locks/fsmonitor and have a bounded wait. Fingerprinting
runs outside the timed event-loop sampling interval.

A differing end fingerprint makes the report fail even if all behavioral steps
complete. A positive 12-turn run with two disk restores passed and recorded 849
source/manifest files with matching hashes. Artifact:
`/tmp/logician-harness-soak-aul69y/soak-report.json`. A controlled temporary source
created after another run started was detected: all 40 steps completed, but the
report failed with the source-mismatch reason and exit code 1. The temporary
source was removed afterward. Negative-control artifact:
`/tmp/logician-harness-soak-0qqRXQ/soak-report.json`.

Focused tests cover stable hashes, content changes, new/untracked source names,
excluded non-input files, symlink exclusion, and empty-audit rejection. This
fingerprint is scoped: native artifacts, external dependency contents, and
non-src assets are not content-pinned. Matching start/end hashes do not prove
that no transient edit was reverted during execution. Prior reports did not
contain these provenance fields; they are not retroactively source-pinned.

Validation: final `bun run ci` passed (1,917 Bun tests plus 71 EoH tests,
zero failures), including type/lint/format/dependency/documented-source gates.
The documentation gate was rerun after updating report interpretation;
`git diff --check` passed. The broader modernization goal remains active.

## Scope ephemeral kernels to conversation identity

The runtime blocked conversation changes while Python was active, but idle
Python/JS state remained in one shared manager across conversation identities.
Added a runtime-owned stable kernel interface: changing identity closes old
manager admission, stops its processes, and gates replacement evaluations on
cleanup. Tool references keep the same interface and resolve the current
manager; they cannot silently retain a previous conversation’s interpreter.
An evaluation waiting across a later handoff is rejected rather than executed
in the wrong conversation. Shutdown drains the current manager and outstanding
handoffs. Handoff waiting honors cancellation and the evaluation deadline.

Re-selecting the same identity preserves interpreter state. A different identity
discards ephemeral variables, including when returning to an earlier identity;
workspace files are unaffected. Blank identities do not clear goals or kernel
state. This is conversation state ownership, not filesystem/security isolation.

Real-process regressions exercise held eval tools across both Python/JS changes,
old worker exit before fresh work, same-identity preservation, clean return to a
prior identity, stale queued work, post-stop admission, and public runtime Python
execution across same/blank/different session identities. Existing active-Python
switch rejection and cancellation checks also pass.

Validation: full `bun run ci` passed (1,915 Bun tests plus 71 EoH tests,
zero failures), including type/lint/format/dependency/documented-source gates.
The documentation gate was rerun after updating behavior/ownership documentation;
`git diff --check` passed. The broader modernization goal remains active.

## Share bounded evaluation admission across callers

Workpool queues were invocation-local, while unrelated eval callers could
exhaust the shared kernel’s pending-request cap. Added a manager-owned FIFO gate
per language, with configured admitted capacity and bounded waiting (defaults
four admitted, 32 queued). Saturation fails explicitly instead of building an
unbounded promise backlog. The shared cancellation scope covers queue wait,
startup, and execution. Queued cancellation/deadline expiry never enters kernel
work or resets active state; admitted cancellation uses the existing kernel
termination/drain path. Parent deadline messages retain their actual duration.

Manager shutdown closes both gates immediately, cancels queued/active work,
waits for gate jobs, and attempts both language stops even if one fails. Further
manager evaluation is rejected after shutdown. Kernel restart after a language
deadline remains supported while the manager is open. Raw language objects
retain their low-level capacity checks; runtime tools and user commands use the
shared manager interface. This closes the independent-caller admission gap
identified in the completion audit.

Real-process regressions cover eight independent calls at capacity one with
ordered state, a saturated bounded queue, queued abort/deadline without active
state loss, abort-listener cleanup, active/queued shutdown, closed admission,
and upstream timeout provenance. Existing workpool, direct Python, kernel
termination, protocol, and output-budget coverage also passed.

Validation: final `bun run ci` passed (1,912 Bun tests plus 71 EoH tests,
zero failures), including type/lint/format/dependency/documented-source gates.
The documentation gate was rerun after updating behavior/ownership documentation;
`git diff --check` passed. The broader modernization goal remains active.

## Keep compaction display consistent with measured token changes

The TUI treated every compaction record as a reduction, filled missing counts
with zero, and set the compacted indicator even for unchanged/growing context.
It now requires finite non-negative before/after counts before displaying a
completion. Real reductions retain the compacted message/indicator. Completed
non-reducing attempts explicitly report no token savings and retain the normal
turn phase instead of claiming successful compression. Incomplete records do
not clear the context count or create a fabricated 0-to-0 completion.

Validation: full `bun run ci` passed (1,908 Bun tests plus 71 EoH tests,
zero failures), including type/lint/format/dependency/documented-source gates.
The documentation gate was rerun after updating display semantics;
`git diff --check` passed. The broader modernization goal remains active.

## Deliver completed session compaction to application clients

The event audit confirmed that session-level compaction only notified core
observers. Its pre-turn automatic completion bypassed the application callback,
while manual compaction synthesized a separate record in the runtime adapter.
This left application UI/benchmark consumers unaware of automatic transactions.

The core compactor now forwards completed records with token counts to the
configured application callback as well as core observers. Start-only records
remain observer-visible without claiming completion in application clients.
Removed the redundant manual record from the runtime adapter, preserving one
application completion per compactor transaction. In-loop compaction keeps its
existing loop event path.

The real-session regression now checks application completions alongside core
start/end observations for automatic compaction, no events when disabled, and
one manual application completion without a duplicate adapter record. Earlier
soak `compactions` fields describe the application events observed at the time;
they were not a comprehensive count of automatic pre-turn compactions. The
independent history equality, token-savings, provider-evidence, journal, and
process/descriptor checks from those runs remain valid.

Validation: full `bun run ci` passed (1,908 Bun tests plus 71 EoH tests,
zero failures), including type/lint/format/dependency/documented-source gates.
The documentation gate was rerun after updating lifecycle documentation;
`git diff --check` passed. The broader modernization goal remains active.

## Apply live compaction settings to current and rebuilt sessions

The settings audit found that toggling proactive compaction updated the runtime
config and session-level compactor, but did not configure the active core
session’s proactive-compaction policy. Rebuilding that session also reapplied
the unchanged startup compaction settings, silently losing the live selection.

The toggle now configures the active core session and updates the runtime-owned
compaction snapshot reused by replacement sessions. The runtime copies startup
compaction options instead of mutating caller-owned options, and retains an
owned snapshot even when no explicit startup settings were supplied. Initial
startup options keep their existing precedence until a live toggle is applied.

A real-session regression enables compaction, rebuilds the session, and observes
actual automatic compaction under context pressure; disabling and rebuilding
then yields no compaction under the same pressure. It observes the core session
directly rather than relying on application-level event forwarding. A focused
settings check also verifies core policy propagation and snapshot updates.

Validation: full `bun run ci` passed (1,908 Bun tests plus 71 EoH tests,
zero failures), including type/lint/format/dependency/documented-source gates.
The documentation gate was rerun after updating behavior documentation;
`git diff --check` passed. The broader modernization goal remains active.

## Separate embedded language runtimes from process lifecycle

The eval manager still contained both child-language protocol loops and host
process/queue/lifecycle management. Moved embedded Python and JavaScript scripts
into `features/eval/kernel-scripts.ts`; the manager now imports their canonical
constants. Language execution, managed capture, and helpers can be reviewed
without traversing process startup/termination code. Host lifecycle changes no
longer require navigating embedded source strings. The public manager interface
and imports remain stable.

The embedded script source was compared byte-for-byte before/after extraction
(excluding surrounding module export syntax/whitespace); execution behavior is
unchanged. The manager shrank from 668 to 494 lines; the script module is 175
lines. This follows existing script/protocol/lifecycle ownership rather than
introducing arbitrary file-size limits. Existing real-process tests exercise
the imported scripts, including startup, retained state, interruption, deadlines,
managed output and raw protocol/diagnostic bounds.

Validation: full `bun run ci` passed (1,906 Bun tests plus 71 EoH tests,
zero failures), including type/lint/format/dependency/documented-source gates.
The documentation gate was rerun after updating ownership documentation;
`git diff --check` passed. The broader modernization goal remains active.

## Research refresh and duration qualification

Re-read primary harness/evaluation sources and checked the local reference
revisions again (pi `ea1cfcc4c`, oh-my-pi `21f1188cf8`).

[Anthropic’s March 24, 2026 harness report](https://www.anthropic.com/research/harness-design-long-running-apps)
describes explicit grading criteria, evaluator calibration, structured handoff
artifacts, and orchestration costs around context resets. Our application of
that evidence is to retain independent goal evaluation/checkpoint provenance
and seek calibration evidence; the report does not validate our evaluator or
justify copying its agent count.

[OpenAI’s May 29, 2026 evaluation playbook](https://openai.com/index/trustworthy-third-party-evaluations-foundations/)
connects evaluation claims to the harness/configuration and emphasizes fixed
tasks, scoring, and budgets for controlled comparisons. Our implication is to
keep scripted reliability evidence distinct from live capability scores and
record the conditions and limitations of each run.

The completion table below now reflects the actual accumulated implementation
and tests. `bun run bench:harness-soak 500 250 50` completed in 255.758 seconds
(4 minutes 16 seconds), verifying 500 turns, 1,000 HTTP requests, and nine exact
disk-history restores confirmed by subsequent provider requests. Four compaction
attempts saved tokens (7,187, 3,204, 4,302, and 2,193); the other attempts were
recorded as no-ops. Restore durations ranged from 3.46 to 5.66 ms. Descriptor
samples stayed at 17 and ended at 14 after shutdown. Heap samples began at
5.81 MiB, peaked at 21.99 MiB, and ended at 17.51 MiB. Event-loop lag p95/max
was 0.60/25.13 ms. The largest request contained 73,355 characters. Report:
`/tmp/logician-harness-soak-B1f4S1/soak-report.json`.

This extends elapsed-duration evidence beyond the earlier 25-second recovery
fixture. It does not establish indefinite memory stability, controlled model
comparative performance, or live evaluator calibration. The configured endpoint
still could not connect. Production source was unchanged in this pass; the
previous full CI result remains 1,977 passing checks. Documentation source
references and `git diff --check` were validated after updating this audit.

## Preserve single-eval failures through the tool registry

The single-eval tool returned strings for language exceptions and deadlines,
causing the registry to normalize them as successful tool results. Its argument
coercion also turned missing code into a string and a string-valued `reset` into
true. Eval now returns structured error results for validation failures, kernel
errors/cancellation, and deadlines. Successful output remains compatible.

Extracted shared evaluation-request validation and timeout bounds for eval and
workpool. Both enforce the same language/code/timeout contracts; only single
eval allows boolean reset. Unknown fields and coercible invalid values are
rejected before kernel entry, with indexed diagnostics retained for batches.

Real registry regressions prove exception/deadline error flags and clean success
after restart. Direct-tool regressions prove malformed input cannot enter a
kernel, invoke a code object’s coercion, or reset retained Python state. The
focused eval suite passed 35 checks, including existing workpool and cancellation
coverage. These checks establish tool outcome fidelity, not live-model quality.

Validation: full `bun run ci` passed (1,906 Bun tests plus 71 EoH tests,
zero failures), including type/lint/format/dependency/documented-source gates.
The documentation gate was rerun after updating behavior/ownership documentation;
`git diff --check` passed. The broader modernization goal remains active.

## Validate and schedule workpool batches before execution

Workpool skipped malformed items, cast unsupported language strings (which the
manager routed to JS), coerced arbitrary code values, and read `timeoutMs` while
its advertised field was `timeout_ms`. It immediately submitted every item, so a
valid batch larger than kernel capacity failed with admission errors. Its tool
result also omitted the error flag even when items failed.

Workpool now validates the entire 1–32 item batch before kernel entry, rejects
unknown fields, and enforces language/code/timeout contracts at execution and
schema seams. It honors `timeout_ms`. Each language has one ordered queue within
the call; Python/JS queues overlap, fitting the synchronous persistent language
processes without claiming isolated per-item state. Results retain input order,
failed items mark the tool result as an error, and cancellation skips queued
entries. Descriptions now disclose shared state and deadline resets.

Regressions cover invalid later items causing zero kernel calls, the batch cap,
ten real evaluations with kernel capacity one and measured overlapping language
queues, deadline application/clean restart, and cancellation with one active
item while queued same-language items never enter. Queue admission here is scoped
to each workpool invocation; it does not reserve kernels against unrelated
concurrent callers.

Validation: final `bun run ci` passed (1,904 Bun tests plus 71 EoH tests,
zero failures), including type/lint/format/dependency/documented-source gates.
The documentation gate was rerun after updating behavior documentation;
`git diff --check` passed. The broader modernization goal remains active.

## Bound stderr diagnostics and preserve attribution

Python stderr bypassed managed output capture and raw kernel stderr was printed
for every pipe chunk, allowing one evaluation to flood the terminal. Python
stdout/stderr now share one UTF-8 byte budget and are returned in the same
validated response, so managed stderr belongs to its actual evaluation. Both
successful results and errors retain labeled stderr. Large strings are rejected
before allocating an unbounded encoder buffer in managed Python/JS capture.

Raw stderr remains a separate kernel-level stream. A bounded 64 KiB tail retains
recent diagnostics with an explicit omission marker; it is attached to observed
results or kernel-exit errors rather than printed continuously. Consumed raw
diagnostics do not repeat in later results. Since OS pipes are independent,
raw diagnostics are labeled kernel-level and may describe earlier/background
work or arrive with a later result; they are not claimed as exact per-call data.

Regressions cover shared stdout/stderr overflow, Unicode diagnostic content,
failure attribution, clean next-call output, oversized raw stderr before exit,
raw diagnostics on successful calls, and byte-bounded tail retention. The
focused eval suite passed all 29 tests. This closes the raw-stderr output-budget
audit item from the preceding protocol pass; arbitrary host heap allocation is
still outside these output guarantees.

Validation: final `bun run ci` passed (1,900 Bun tests plus 71 EoH tests,
zero failures), including type/lint/format/dependency/documented-source gates.
The documentation gate was rerun after updating behavior documentation;
`git diff --check` passed. The broader modernization goal remains active.

## Bound persistent eval output and frame decoding

The eval manager concatenated unbounded stdout before JSON parsing, decoded each
chunk independently (corrupting split UTF-8), and accepted arbitrary response
status/field types. Extracted byte-oriented JSON-line framing and response
validation into a focused kernel protocol module. Frames are bounded at 2 MiB;
malformed/oversized protocol input stops the kernel and waits for closure before
rejecting pending requests. Buffered responses are finished on close, after
stdout drains, rather than prematurely on process exit.

Python print capture and JavaScript console/print capture now enforce a 256 KiB
UTF-8 output budget per evaluation. Exceeding the managed capture budget returns
a bounded error and leaves small subsequent evaluations usable. Raw writes that
bypass capture still meet the parent frame bound and reset the kernel on
violation. The frame allowance accommodates JSON escaping of bounded output.

Protocol regressions split multibyte text at every byte, handle multiple frames,
and reject malformed fields/status/JSON or oversized frames. Real-process tests
exercise both language capture limits and oversized raw Python stdout, verify
process exit before rejection, and verify clean restart. All 25 focused eval
checks passed. This does not bound arbitrary host-code heap allocations; Python
stderr logging remains a separate output-budget audit item.

Validation: final `bun run ci` passed (1,896 Bun tests plus 71 EoH tests,
zero failures), including type/lint/format/dependency/documented-source gates.
The documentation gate was rerun after updating behavior/ownership documentation;
`git diff --check` passed. The broader modernization goal remains active.

## Connect Python and eval execution to runtime cancellation

Added optional signal handling to the kernel manager’s evaluation interface.
Pre-cancelled requests do not start/reset a kernel. In-flight cancellation stops
the requested language kernel and waits for closure before returning an aborted
result, then removes the abort listener. Eval and workpool forward their tool
signals. Direct Python commands now have runtime-owned admission, active-work
tracking, cancellation, and shutdown draining through a focused command module.
Active Python work blocks conversation switching; stopped runtimes reject new
Python commands. The runtime now creates its kernel manager with its configured
workspace cwd rather than inheriting the host process cwd.

Real runtime regressions cover correct cwd, interruption/shutdown during a delayed
write, missing late side effects, dead worker PID, conversation-switch rejection,
closed admission, and clean state after restart. Kernel/tool tests cover
pre-cancelled requests preserving existing state, eval/workpool signal forwarding,
and listener cleanup. Cancellation resets the shared language kernel and can
reject other pending calls on that kernel, as documented. This closes the direct
Python turn-cancellation follow-up from the preceding kernel lifecycle pass.

Validation: full `bun run ci` passed (1,891 Bun tests plus 71 EoH tests,
zero failures), including type/lint/format/dependency/documented-source gates.
The documentation gate was rerun after updating behavior documentation, and
`git diff --check` passed. The broader modernization goal remains active.

## Stop timed-out eval kernels before reporting completion

Sandbox scope inspection confirmed that direct host execution is explicitly
separate from `/sandbox` and the sandbox device. The persistent eval manager,
however, returned timeout while code kept executing, and its stop method sent a
signal without awaiting exit. A timed-out calculation could still write files.

Kernel deadlines now remove the timed-out request, stop the language kernel’s
process group, wait for pipe/process closure, and then report timeout with state
reset. Other pending calls on that kernel are rejected. Later evaluations can
restart cleanly. Startup is coalesced across cold concurrent evaluations; stop
invalidates pending lifecycle work and cannot publish a late live kernel. Input
pipe errors during startup shutdown are handled. Persistent subprocess state is
cleared on restart. Misleading comments suggesting the JavaScript convenience
shims provide security isolation were corrected.

Real-process regressions cover a delayed Python write after a deadline, clean
state after restart, shared cold startup, awaited shutdown, shutdown during
startup, and a POSIX descendant that ignores TERM and would otherwise write
after the deadline. All 18 focused eval tests passed. These changes cover
deadlines and explicit shutdown; direct Python turn-cancellation wiring remains
a separate follow-up. Host eval remains outside the sandbox profile.

Validation: final `bun run ci` passed (1,887 Bun tests plus 71 EoH tests,
zero failures), including type/lint/format/dependency/documented-source gates.
The documentation gate was rerun after updating kernel behavior documentation;
`git diff --check` passed. The broader modernization goal remains active.

## Isolate loaded built-in agent catalogs

Catalog loads allocated new arrays/maps but reused the exported built-in
definition objects and their tool arrays. A caller editing one loaded explorer
could change another runtime’s prompt or replace its read-only allowlist, and
later loads inherited that mutation. A regression reproduced this before the
fix. Each load now copies the definition object and its mutable tool/limit
fields before applying custom definitions. Exported built-ins and other loaded
catalogs remain independent of edits to the returned catalog.

The regression loads two catalogs, modifies the first explorer prompt and
allowlist, then checks the second, a later load, and the built-in template.
The complete focused delegation suite passed (62 checks). A fresh health probe
to `127.0.0.1:8080` still could not connect; no live-model quality is claimed.

Validation: full `bun run ci` passed (1,883 Bun tests plus 71 EoH tests,
zero failures), including type/lint/format/dependency/documented-source gates.
The documentation gate was rerun after updating ownership documentation, and
`git diff --check` passed. The broader modernization goal remains active.

## Validate custom agent definitions before catalog replacement

The catalog converted malformed `tools` fields into an omitted allowlist, which
means all parent tools. It also forwarded invalid counts and deadlines into
child execution. Added validation before catalog insertion so an invalid file
cannot replace a prior restricted definition. Supplied identity/model fields
must be non-empty strings; tool lists must contain names; counts and per-tool
limits must be positive safe integers; deadlines must round to a supported
positive millisecond timer. Text fields and tool names are trimmed. Unknown
extension fields and valid override precedence remain supported.

A table regression attempts fifteen malformed overrides of an existing read-only
allowlist and verifies that its definition remains intact. A positive case
checks normalized strings, per-tool limits, and a fractional deadline of 1.001
seconds (1,001 ms), avoiding floating-point rejection of an intended whole-ms
duration. Explicit empty tool arrays preserve the documented all-parent-tools
behavior; invalid non-array/non-string values no longer broaden access.

Validation: final `bun run ci` passed (1,882 Bun tests plus 71 EoH tests,
zero failures), including type/lint/format/dependency/documented-source gates.
`git diff --check` passed. The broader modernization goal remains active.

## Separate delegation catalog and admission ownership

The delegation definitions module mixed Markdown/frontmatter discovery, built-in
agent prompts, FIFO concurrency admission, and child execution/tool factories.
Extracted the catalog and limiter into focused feature modules. Existing
definitions imports retain re-exports; discovery-only runtime composition now
imports the catalog, and built-in tool composition imports the limiter directly.
Catalog tests moved to a focused file that exercises its own interface. The
remaining tool-definition module shrank from 782 to 584 lines; the split follows
independent responsibilities rather than a file-size target.

During extraction, the limiter had an admission race: an immediately acquired
slot yielded through `await acquire`, allowing a signal to abort before callback
entry without being rechecked. The callback now rechecks cancellation inside the
slot’s `try/finally`, so cancellation prevents entry and releases capacity.
Focused tests cover this race, FIFO ordering after queued cancellation, failure
release, and listener cleanup. Existing delegation execution, permission, hub,
process-ownership, and acceptance checks passed after extraction.

Validation: full `bun run ci` passed (1,880 Bun tests plus 71 EoH tests,
zero failures). The documentation gate was rerun after updating ownership
documentation: 44 references in 27 pages against 805 source files. Type, lint,
format and dependency checks passed, as did `git diff --check`. The broader
modernization goal remains active.

## Recover a goal after abrupt worker death

Expanded the real HTTP goal recovery fixture into two shared scenarios: orderly
cancellation/flush and abrupt `SIGKILL` during an in-flight provider request.
The parent verifies an active goal snapshot with two admitted attempts and the
first evaluator checkpoint before killing the worker. It then starts an entirely
new process using the same isolated workspace/session. Restoration must be
paused, retain the five-turn budget and two-attempt count, and run no work before
explicit resume. The resumed provider request must contain the historical
checkpoint, actual tool evidence must establish both file outcomes, and the
final persisted goal must be achieved at attempt three. Both scenarios also
verify upstream disconnect. Test teardown now waits for worker exit before
removing the fixture directory.

The existing implementation passed this new crash boundary without production
changes. This proves the tested process-death path after acknowledged attempt
persistence. It does not prove power-loss durability, crash safety during a
rename, exactly-once tool effects, or live evaluator calibration.

Validation: final `bun run ci` passed (1,878 Bun tests plus 71 EoH tests,
zero failures), including type/lint/format/dependency/documented-source gates.
`git diff --check` passed. The broader modernization goal remains active.

## Repeated compaction and disk-history recovery soak

Extended `bench:harness-soak` with an optional maintenance interval. It now
compacts through the public runtime API, saves conversation history to disk,
stops/recreates the runtime, verifies exact canonical conversation restoration,
and checks that the next HTTP payload contains the preceding step’s evidence.
System instructions are rebuilt from the new runtime configuration. Each
recovery records a history hash, message count, elapsed time, token savings, and
provider confirmation. A run with recovery boundaries must include at least one
token-reducing compaction. No-op compaction attempts remain visible in the report.

The first benchmark assumptions were too strict: restore intentionally excludes
saved system instructions, and repeated shake attempts can legitimately save
zero additional tokens. The final checks follow those contracts while retaining
exact conversation equality, positive-compaction coverage, journal ordering, and
provider-evidence gates.

On this Linux/Bun host, `bun run bench:harness-soak 500 20 50` verified all 500
steps/1,000 HTTP requests in 25.186 s. Nine orderly runtime recreations were all
confirmed by the next provider request. Four maintenance attempts reduced tokens
(7,186, 3,203, 4,301, and 2,192); five reported zero savings. Recovery durations
ranged from 2.78 to 5.75 ms. Descriptor samples stayed at 17 and ended at 14 after
shutdown. Heap samples began at 5.74 MiB, peaked at 31.37 MiB, and ended at
20.93 MiB. Event-loop lag p95/max was 2.95/27.68 ms; largest serialized payload
was 73,355 characters. Report: `/tmp/logician-harness-soak-BAwQVn/soak-report.json`.

A separate 500-turn run without maintenance also passed (24.906 s, 1,000 HTTP
requests), with no compaction events. These are bounded scripted observations,
not a memory-leak proof, live quality score, abrupt-process crash test, or durable
goal recovery soak. Final `bun run ci` passed (1,877 Bun tests plus 71 EoH
tests, zero failures), including type/lint/format/dependency/documented-source
gates; `git diff --check` passed. The broader goal remains active.

## Release cancelled tool-hook waits

Tool preparation and completion awaited native hooks directly. A pre-hook or
post-hook that ignored its abort signal could indefinitely hold a cancelled
batch open. Both boundaries now use a shared tool-hook cancellation module.
Cancelled pre-hooks do not launch their tool, late returned post-hook rewrites
and termination decisions are ignored, and actual tool evidence is retained.
Unconfigured hooks bypass the scope entirely. Non-cancellation exceptions still
propagate and prevent queued tools from being admitted.

The scheduler regression previously required waiting indefinitely for an
uncooperative sibling hook after another hook failed. It now verifies prompt
settlement, the original failure, sibling cancellation, and no queued execution
even after the sibling eventually returns. Additional regressions cover stuck
pre/post hooks, late decisions, and abort-listener cleanup. These guarantees
cover harness waits and returned decisions; extensions must still cooperate
with cancellation to stop their own external side effects or cleanup resources.

Validation: final `bun run ci` passed (1,877 Bun tests plus 71 EoH tests,
zero failures), including type/lint/format/dependency/documented-source gates.
`git diff --check` passed. The broader modernization goal remains active.

## Propagate tool-driven question cancellation

The `ask` tool previously dropped its execution signal when entering the
question gateway. A tool timeout could leave an orphaned popup/resolver, and
a direct tool caller could remain blocked on a legacy question handler forever.
Question callback contracts now accept an optional signal throughout the core
config, registry, tool context, and runtime adapter. The ask feature forwards
that signal using the shared cancellation scope and checks abort before returning
an answer. Existing one-argument handlers remain supported.

Regressions cover an uncooperative handler and its late answer, actual
ask-to-gateway withdrawal, pre-cancelled calls that publish no question, and
a real registry tool deadline that returns an error while withdrawing the popup.

Validation: final `bun run ci` passed (1,874 Bun tests plus 71 EoH tests,
zero failures), including type/lint/format/dependency/documented-source checks.
`git diff --check` passed. The modernization goal remains active.

## Carry cancellation through permission approvals

Core permission callbacks now receive an optional abort signal. The approval
wait uses the shared cancellation scope, so a legacy callback that never answers
cannot hold a cancelled tool batch open. Cancellation bypasses policy-denial
accounting and cannot install a late `always` session grant. Runtime callbacks
and the Claude Code compatibility adapter forward the signal to the gateway.

The gateway releases permission resolvers/listeners on abort, answer, shutdown
cleanup, or publication failure. It publishes an ID-specific withdrawal event
for cancelled approvals, and the TUI closes only that matching overlay. Ordinary
user answers retain their existing UI flow. Overlapping call IDs fail closed
instead of overwriting an active resolver. Regression coverage checks the real
core tool batch with an uncooperative callback, live gateway cleanup, late grants,
headless compatibility, and stale-ID TUI cancellation.

Validation: final `bun run ci` passed (1,870 Bun tests plus 71 EoH tests,
zero failures), including type/lint/format/dependency/documented-source gates.
`git diff --check` passed. A fresh health request to `127.0.0.1:8080` still
could not connect; live-model quality remains unverified and the goal is active.

## Dismiss withdrawn runtime questions in the TUI

The configuration cancellation path released its runtime resolver but left the
terminal question popup visible. Added a typed `question_cancelled` runtime event
when a pending question is dismissed or withdrawn, including shutdown cleanup.
The TUI closes only the matching runtime question and removes its specific
overlay; stale cancellation cannot dismiss a newer question or a local preview.
The turn reducer tracks the pending question ID and leaves terminal phases intact.
Normal answers do not emit cancellation. Pre-aborted requests still emit nothing.

Focused regressions exercise real gateway cancellation, exactly-once emission,
late answers, the TUI event handler, stale-ID/terminal-state behavior, and
synchronous abort during publication. Settlement is idempotent, so that reentrant
abort path publishes withdrawal only once.

Validation: `bun run ci` passed (1,865 Bun tests plus 71 EoH tests, zero
failures), including type, lint, format, dependency and documented-source checks.
`git diff --check` passed. The broader modernization goal remains active.

## Reconcile cfg reads with the live session

The runtime now supplies its current live settings to the cfg handler. Only
keys already permitted for live writes can override the resolved file/env view.
This fixes stale reads and approval previous-values after UI or `/auto` changes,
including a UI change following an earlier cfg write. Returning a live value to
its resolved baseline restores the underlying source label. Save shadow warnings
continue using independent file/environment provenance. Standalone hosts without
a live-value provider retain their existing override behavior.

A regression covers external changes before and after cfg writes, approval
previous-values, and baseline source restoration. This closes the read-view gap
noted in the preceding configuration transaction audit. Validation: `bun run ci`
passed (1,861 Bun tests plus 71 EoH tests, zero failures), including type, lint,
format, dependency, and documented-source checks; `git diff --check` passed.

## Serialized cancellable configuration writes

The live configuration audit found that queued writes captured their previous
value before earlier approvals committed. Approval cancellation could also leave
a late answer able to install a session grant or apply a stale change. Saved
values lost underlying project/environment precedence warnings after a prior
cfg session override.

Cfg writes now serialize their state snapshot, approval, and synchronous commit
as one flow. Each write and approval uses the shared cancellation scope: queued
cancellation returns promptly, active cancellation unblocks later writes even
if a legacy host never answers, and abort is rechecked before commit or grant
installation. The runtime approval adapter passes cancellation to the question
gateway, which removes its resolver/listener and rejects late UI answers.
Save warnings consult underlying provenance independently of cfg session values.
Extracted the adapter into `application/services/runtime-cfg.ts`; the runtime
facade now has 1,390 lines and keeps only the dependency binding.

Six new controls cover committed-value approval snapshots, active and queued
cancellation, late session answers, precedence after a session override, and
question cancellation/answer cleanup through the real adapter. All 22 focused
configuration/interaction tests pass. This serializes cfg transactions; it does
not provide rollback after persistence succeeds or reconcile every direct TUI
setting mutation into the cfg read view. That broader view audit remains open.

Full `bun run ci` passed: 1,860 Bun tests and 71 EoH checks (1,931 total),
plus the documented-source-path gate. `git diff --check` passed.

## Runtime-owned rule lifecycle and protocol

Extracted rule defaults, discovery, protocol projection, judge lifetime, and hook
composition into `application/services/runtime-rules.ts`, reducing the runtime
facade, which now contains 1,442 lines. The old facade synchronized every runtime into
one global `rule://` store; construction/discovery of another runtime could
replace the first one's content and completions. Runtime handlers now resolve
their own stores. Standalone handlers retain the explicit legacy store adapter.

Main-turn startup and initialization wait for trusted rule discovery. Close
suppresses late publication, aborts pending judge requests, rejects late judge
entry, and invalidates old coordinator verdicts. Runtime event/hook matching
remains the single matching owner; the session's optional core matcher is
explicitly disabled, avoiding double-feeding the same manager. The old session
dependency had instead captured an uninitialized manager. Canonical rule reads
also now use the opaque target: `rule://name` and `rule://list` previously looked
up `/` because the handler preferred a browser-style pathname.

Three new tests cover trust/late-discovery closure, judge interruption without
late warnings or new requests, and actual isolated runtime instances using
same-named project rules. The runtime test uses a separate subprocess with an
isolated home and MCP/hooks disabled; it checks content, listing, and completion
after both runtime initializations. Existing coordinator tests also pass. This
establishes rule-state ownership and lifecycle, not global isolation of every
resource scheme.

Final full `bun run ci` passed: 1,854 Bun tests and 71 EoH checks (1,925 total),
plus the documented-source-path gate. `git diff --check` passed.
Public `eval:smoke` matched all nine expected outcomes; report:
`/tmp/logician-harness-smoke-LZFGZS/smoke-report.json`.

## Delegated requirements and host verification receipts

Fixed the open acceptance wiring gap after the verifier lifecycle pass. The
runner previously discarded configured verification commands, never populated
its ledger, and retried text-only criteria as though a checker had failed.
Extracted `features/delegation/acceptance.ts` to own written requirements,
host-configured check snapshots, bounded attempts, repair evidence, and receipts.
Expected output and criteria now reach the model in the task prompt. Without
command checks they require one attempt, report zero validation attempts, and
return `not-required` rather than a fabricated passing grade.

Trusted commands supplied by the embedding caller through
`config.acceptance.verify` run once after an attempt through the public core
verifier, independently of the child profile's built-in policies. Actual command
results and final status populate the ledger. Failed checks supply evidence and
the original task to bounded retries; tool accounting and iteration/deadline
budgets remain shared across attempts. Passing checks no longer promote an
exhausted child run to completion. Cancellation, blocking, or input-required
outcomes retain precedence. Spawned children do not automatically inherit their
parent task's verifiers, and model-supplied criteria cannot create commands.

All 57 focused delegation tests pass. Six new controls verify text delivery
without fake retries, false-completion rejection under both profiles, actual
file repair and a passing final receipt, iteration-limit precedence, and
whole-task cancellation during a real host verification command. The deadline
case confirms the checker PID is gone before return. Text requirements remain
ungraded unless the caller supplies adequate independent checks; a passing
command receipt proves only what those commands cover.

Full `bun run ci` passed: 1,851 Bun tests and 71 EoH checks (1,922 total),
plus the documented-source-path gate. Public `eval:smoke` matched all nine
expected outcomes; report: `/tmp/logician-harness-smoke-jdyKKR/smoke-report.json`.
`git diff --check` passed.

## Verification process lifetime before acceptance receipt wiring

The delegated receipt audit confirmed that its configured verification commands
are overwritten and its ledger remains unset; those wiring issues remain open.
Tracing the shared verifier found a prerequisite lifecycle problem: an outer
timer returned a result before process cleanup, and cancellation was only checked
before `execFile`, not observed while the command ran.

Extracted execution into `log-core/guards/verification-process.ts`. Each check
owns a detached POSIX process group, deadline, abort listener, and bounded
combined output capture. Abort, deadline, or a 1 MiB output overflow terminates
the group and waits for pipe closure before returning a failed receipt. Normal
leader exit cleans remaining group members too. The public verification API and
result type re-export remain in `acceptance-contract.ts`; result order and
ordinary `allowFailure` behavior are retained. Cancellation and resource failures
are recorded as failures even when ordinary nonzero exits are allowed; the
caller's overall acceptance policy remains responsible for allowed-failure rules.

Eighty focused guard tests pass. New public-API tests verify UTF-8 success output,
ordinary failure/allowed failure, pre-abort without execution, output overflow,
and real Linux abort/timeout process trees. A watchdog ensures a broken abort
path cannot leave the test's child running indefinitely. Receipts are checked
after leader reaping and descendant termination (zombie/reaped is not executing),
and abort listeners are gone. Process-tree assertions were run on Linux.

Full `bun run ci` passed: 1,845 Bun tests and 71 EoH checks (1,916 total),
plus the documented-source-path gate. `git diff --check` passed.

## Delegated tool accounting without optional-budget gaps

The result audit found that no-budget runs skipped the only wrapper that counted
tool executions, so they always reported zero calls. Counts also used a normal
object as mutable storage, making prototype-like tool names unsafe counters.
Extracted `features/delegation/tool-budget.ts`: a run-owned accounting module
always wraps tools, records implementation entry before awaiting it, and enforces
whole-task/per-tool limits before allowing that entry. Counts use maps and return
snapshot records. Limits are validated as positive safe integers and copied at
construction. One instance spans the existing contract-attempt loop.

Regressions compare reported counts with independent side-effect counters for
successful and throwing tools without any budget, including a tool named
`constructor`. A per-tool-budget case denies the second limited call, still
executes an unrelated fallback, reports exactly two executions, and retains a
failed overall outcome after the violation. Cached results and budget-denied
calls are not reported as new implementation entries. All 51 focused delegation
tests pass. Textual acceptance criteria and independent task grading remain
separate from these execution metrics.

Full `bun run ci` passed: 1,840 Bun tests and 71 EoH checks (1,911 total),
plus the documented-source-path gate. `git diff --check` passed.

## Delegated execution settings and shared session harness

The Auto/settings audit found that delegated construction omitted the parent's
execution profile, guards, parallel-tool cap, inference mode, and retry delay,
while unconditionally forcing continuation on. Its low-level functional-loop
entry also bypassed session-composed built-in hooks, so simply setting a
continuation flag did not provide the interactive harness behavior.

Extracted explicit inheritance into `features/delegation/configuration.ts`.
Child identity, prompt, scoped tools, and event projection remain independent;
execution and permission/hook settings are inherited. Delegated execution now
uses the public `AgentSession` harness, retaining task-level tool budgets,
contract-attempt wiring, deadlines, and iteration accounting. A single session
retains history across contract attempts. This removes a parallel harness
assembly path instead of duplicating its policies.

Behavior tests show an Auto child makes two provider calls after a length stop
when continuation is enabled, while explicit continuation-off and Minimal each
make one. Actual parallel tool calls reach exactly the inherited caps of one
and two. Existing delegated budget, permission, cancellation, process ownership,
and peer tests also pass: 49 focused delegation tests. Session config validation
exposed an invalid zero turn-timeout in the peer-test fixture; it now omits the
timeout to select the supported default instead of bypassing validation.
Truncated Minimal results are not treated as task-quality evidence.

Full `bun run ci` passed: 1,838 Bun tests and 71 EoH checks (1,909 total),
plus the documented-source-path gate. `git diff --check` passed. The local model
endpoint at `127.0.0.1:8080` was rechecked and still refused connections; no new
live-model quality or latency results are claimed. The audit also found that
delegation's textual success criteria do not establish independent grading;
contract verification strength remains a separate follow-up.

## Hub contract and dispatcher separation

Extracted `features/hub/hub-contract.ts` from the 559-line dispatcher. One
capability-aware factory now owns advertised operations, parameter filtering,
prompt text, and runtime capability denial. `hub-tool.ts` is 349 lines and
consumes the resulting definition and denial rule before dispatching to process
or peer adapters. This keeps capability policy alongside its advertised shape
instead of reconstructing it across prompt/schema/execution sections.

The audit also found process-only tools still publishing peer fields and peer
guidance. They now omit peer parameters and guidance, and direct peer requests
produce `isError` results. Peer-only and combined configurations retain their
existing execution controls. All 78 focused hub/delegation tests pass, including
process-only/peer-only schema and direct-execution controls plus actual delegated
launch-denial and process-isolation regressions. No model-quality improvement is
inferred from a smaller dispatcher.

Full `bun run ci` passed: 1,833 Bun tests and 71 EoH checks (1,904 total),
plus the documented-source-path gate. Final capability tests, formatting, and
`git diff --check` passed after the guidance wording adjustment. The updated
architecture guide resolves 39 source references across 27 current pages.

## Recipient-aware peer waits and cancellation

The peer-wait audit found that tool waits ignored `ToolContext.signal` and read
the requested peers' inboxes instead of waiting for replies addressed to the
caller. Timeout/reset paths also left resolvers attached to agent entries.
Replaced per-entry resolver arrays with bus-owned waiters that share one
settlement cleanup path. The tool supplies its recipient ID and signal; sender
handles filter only that recipient's inbox. Other inboxes and unrelated senders
are excluded. Waits observe without draining messages, preserving explicit
`inbox` consumption. The host bus retains its legacy inbox-selection mode when
no recipient is supplied.

Abort rejects with its original reason; tool cancellation becomes an `isError`
result. Success, timeout, abort, reset, unregister, and completion release abort
listeners, timer deadlines, and waiter registration. New tests verify routing,
unrelated-message exclusion, six settlement paths, and later message delivery
after cancellation. A standalone subprocess settles multiple waits with
60-second deadlines and exits naturally, proving those timers do not keep it
alive. All nine new focused tests pass.

Full `bun run ci` passed: 1,832 Bun tests and 71 EoH checks (1,903 total),
plus the documented-source-path gate. `git diff --check` passed.

## Peer coordination without process privilege expansion

The delegated tool audit found that supplying a message bus injected a complete
process-control hub after the read-only/explicit tool filter had run. An explorer
could therefore acquire process launch and stdin/signal operations through peer
coordination even though its inherited process hub was excluded.

Hub construction now accepts a peer bus independently of a process manager.
Peer-only instances advertise just send/wait/jobs/inbox, omit process-target
and launch fields, and enforce the capability distinction when executed directly.
Delegated runs construct a process manager only when the filtered tool set
actually grants a process hub. Shared messaging remains available to explorers
and other children with restricted tool lists, without adding process access.

New controls invoke every process operation/target against the peer-only hub and
verify `isError`, while a peer message still arrives. A delegated explorer test
supplies a parent process hub and shared bus, attempts a launch that would write
a marker before signalling readiness, and then sends a peer message. No marker
is created and the message arrives. These are actual functional-loop and tool
checks; the schema restriction alone is not treated as enforcement.

All 68 focused delegation/hub tests pass. Full `bun run ci` passed: 1,823 Bun
tests and 71 EoH checks (1,894 total), plus the documented-source-path gate.
`git diff --check` passed.

## Delegated-run process ownership

Delegated construction replaced inherited process hubs with the process-global
manager, so sibling agents could replace same-named processes despite runtime
isolation. Each delegated run now owns a process manager with its own log
directory and a `DetachedProcessScope`. Peer coordination continues to use the
shared message bus, independently of named-process ownership. The scope also
owns inherited bash and persistent-terminal execution. Cleanup runs in a nested
`finally` before completion/error events, result storage, and tool return, so
cleanup failures go through the existing delegated failure path. Explicitly
detached hub launches retain their opt-out semantics.

Real-process regressions run two delegated siblings concurrently through the
functional agent loop. Each launches `server`, waits at a barrier until both
starts finish, and reads its own marker. Both PIDs are gone before return.
A second run interrupts after startup and verifies its error result is returned
only after the child PID is gone. The existing 32 delegation tests and both new
process tests pass. This establishes delegated process ownership, not isolation
of all task, plugin, or resource registries.

Full `bun run ci` passed: 1,821 Bun tests and 71 EoH checks (1,892 total),
including both new process regressions, plus the documented-source-path gate.
The final runtime typecheck and `git diff --check` passed. Updated the delegation
guide to name unified `hub` operations and distinguish private process ownership
from a supplied/shared peer bus.

## Runtime-owned named-process registries

Default tools previously captured the process-global `defaultHub`, so two
runtime instances using the same process name could replace or control each
other's processes and write to the same log/state files. Added an optional hub
manager dependency to the default-tool factory. Each default `ToolRouter`
constructs its own manager with an isolated temporary log directory and owns
its shutdown. Custom tool sets do not construct an unused manager. Standalone
factory callers retain the shared default unless they supply a manager.

Manager close is idempotent, closes launch admission before asynchronous cleanup,
drains non-detached processes, and preserves explicitly detached launches. Router
shutdown attempts MCP and hub cleanup independently and reports their errors.
Runtime shutdown also covers tools invoked through its public registry outside
a model turn, where asynchronous process-scope ownership alone does not apply.

The public-runtime regression starts same-named processes in two actual
`AgentRuntime` instances, verifies distinct output, stops one, and obtains a
fresh response from the other before stopping it. Manager coverage verifies
shared close promises, detached-child survival, and late-launch rejection.
All 33 focused hub/runtime tests pass. Delegated-agent construction still uses
its legacy shared manager; this pass establishes ownership for default tools
of separate runtime instances, not every delegation or plugin registry.

Full `bun run ci` passed: 1,819 Bun tests and 71 EoH checks (1,890 total),
plus the documented-source-path gate. `git diff --check` passed.

## Truthful named-process launch contract

The capability audit found advertised PTY allocation, automatic restart
policies, and persistent restoration with no corresponding implementation.
Those requests previously started ordinary pipe-based processes while silently
ignoring the requested behavior. Process names also reached log/state paths
without the advertised name limit or path validation.

Extracted launch types and validation into `features/hub/process-spec.ts`,
retaining the manager's public type re-export. Validation runs before stopping
an existing same-name process or opening log/state files. It checks safe names,
executable/argument/environment/cwd values, readiness regex/port/deadline values,
and boolean options. Unsupported PTY, persistence, and automatic restart requests
are explicit errors; the tool schema now advertises the actual supported values.
Manual restart remains available. A failed startup state also produces an
`isError` result instead of a success-shaped message.

All 31 focused hub tests pass. Nineteen invalid-spec controls prove no files or
process entries are created, an unsupported replacement leaves the original
process running with the same PID, and failed launch results carry `isError`.
This corrects false capability claims; it does not implement PTYs, persistent
restoration, or automatic restarts.

Full `bun run ci` passed: 1,817 Bun tests and 71 EoH checks (1,888 total),
plus the documented-source-path gate. `git diff --check` passed.

## Named-process stop and descendant cleanup

The stop audit found that only the immediate child received TERM/KILL, and stop
returned on its exit before inherited output pipes closed. A TERM-resistant
descendant could survive and continue holding those pipes. Added shared
process-group signalling to the process utilities; named-process signals now
target the POSIX group, with direct-child fallback. Stop sends TERM, keeps its
five-second force deadline until pipe closure, and kills surviving group
members on leader exit. It waits for close before returning, preserving output
emitted during graceful leader cleanup. Explicit manager cleanup also uses
process-tree termination.

All 28 focused hub tests pass. Real Linux process-tree tests launch a separate
shell descendant that ignores TERM and verify it is no longer executing after
stop or explicit cleanup (zombie/reaped processes are not treated as executing).
A separate child handles TERM, emits a cleanup marker, and exits normally;
stop retains that marker and its zero exit code. Process-tree assertions were
run on Linux, not Windows, and apply to the owned process group.

Full `bun run ci` passed: 1,814 Bun tests and 71 EoH checks (1,885 total),
plus the documented-source-path gate. `git diff --check` passed.

## Cancellation through named-process tools

Found that the hub tool discarded `ToolContext.signal`, leaving process
readiness and observation waits active after a tool interruption. The tool now
passes the signal to startup and process waits. Readiness removes its abort
listener alongside its socket, timers, and output listeners. Startup checks
pre-abort before spawn and after any replacement stop, and interruption during
readiness terminates the process group and awaits child closure before rejecting.
Cleanup also checks whether the close event already occurred, covering Bun's
spawn-error ordering. Observation waits report cancellation without terminating
the named process and release their timers/listeners. Startup exceptions and
unsuccessful process waits use `isError` results instead of success-shaped
cancellation strings.

POSIX children get their own process group. Non-detached launches register
with the active runtime process scope and unregister on close; explicitly
detached launches remain outside runtime cleanup. This extends tracked
ownership to named-process launches, not isolation of the global hub registry.

All 25 focused hub tests pass. New real-process regressions prove that a
pre-aborted startup does not spawn, an interrupted readiness wait rejects after
its child is gone, and tool-level cancellation settles an observation wait
without killing the existing named process. Peer-message waits and other
hub capabilities are outside this pass.

Full `bun run ci` passed: 1,811 Bun tests and 71 EoH checks (1,882 total),
plus the documented-source-path gate. `git diff --check` passed.

## Current guidance and source-reference audit

Rechecked primary guidance on 2026-11-09. Anthropic's
[stable-interface design](https://www.anthropic.com/research/managed-agents)
(2026-04-08) separates session history, harness execution, and action environments,
and cautions that model-specific harness workarounds can become obsolete.
Google's [behavioral evaluation guidance](https://developers.googleblog.com/en/the-anatomy-of-harness-engineering-how-to-evaluate-iterate-and-guard-ai-coding-agents/)
(2026-09-09) recommends observable intermediate behavior checks alongside larger
end-to-end evaluations. These support continuing the existing modularity and
behavioral-test work; they do not establish benchmark parity for Logician.

Audited current architecture, guide, and reference pages against source files.
Corrected two source references introduced in the shutdown documentation that
omitted `src/`. Added `bun run docs:check-source-paths` to CI: 36 literal inline
TypeScript references in 27 pages resolve against 778 workspace source files.
Temporary fixture controls verified missing-source rejection, valid-reference
acceptance, and empty-audit rejection. This check accepts path suffixes and
basenames; it does not validate document semantics, Markdown links, external
URLs, or historical design notes. The full documentation audit remains broader
than this gate.

Full `bun run ci` passed, including the new gate, 1,808 Bun tests, and 71 EoH
checks (1,879 total tests/checks). `git diff --check` passed.

## Bounded named-process output and durable cursors

Extracted `features/hub/process-log.ts` after finding that the old 10,000-line
array allowed an arbitrarily large newline-free line and reused array offsets
as cursors after dropping old lines. The recent preview now has both line and
text limits, absolute line positions, incremental per-stream UTF-8 decoding,
explicit truncation metadata, and partial-line semantics. Oversized lines keep
their tail without splitting surrogate pairs. The tool reports truncation and
the disk log path, or a capture error. Disk-write backpressure pauses both child
output streams and resumes them on drain; capture failures resume streams and
remain visible rather than raising an unhandled stream error.

Focused tests cover cursor advancement after eviction, partial updates, every
UTF-8 split in a multibyte sample, independent stdout/stderr decoder state, and
oversized lines with/without trailing newlines. A real child emits 12,050 lines
plus a two-million-character line; the preview remains within the text limit,
retains its final marker, and its disk log contains all 2,060,254 expected bytes.
All 22 focused hub tests pass. This bounds recent text and applies disk
backpressure; it does not establish a universal memory ceiling for the runtime.

Full `bun run ci` passed: 1,808 Bun tests and 71 EoH checks (1,879 total).
`git diff --check` passed.

## Named-process lifecycle and readiness

The tool-settings audit confirmed supplied tools remain in the router, then
found missing lifecycle handling in the named-process manager: natural exits
never updated state, spawn failures had no error handler, successful readiness
kept its timeout/listeners, and process waits leaked polling intervals. Pattern
waits also succeeded immediately for any running process without checking the
requested marker.

Extracted readiness into `features/hub/process-readiness.ts`. It tracks log
markers across chunks using UTF-8 decoders and bounded per-stream tails, retries
TCP connection refusal until the deadline, fails on process close/error, and
cleans its listeners, retry timer, deadline, and socket. The manager records
natural exit codes/signals, closes log streams, handles spawn errors, replaces
already-ready named processes, and cleans wait/stop timers and listeners.
Pattern waits now require the actual marker.

Seventeen focused tests pass, including real child processes for natural exit,
spawn failure, fragmented readiness, delayed TCP listen, and a negative pattern
wait followed by a successful marker observation. This does not establish
automatic restart-policy behavior, process-tree cleanup for all hub modes, or
global hub-registry isolation.

Full `bun run ci` passed: 1,803 Bun tests and 71 EoH checks (1,874 total).
`git diff --check` passed.

## Live RTK settings propagation

The settings audit found that `rtkProxyEnabled` changed the runtime's stored
value and settings display but was omitted from the flags propagated to an
existing core session. It now configures the live session through the same path
as the other execution settings, taking effect in the next turn snapshot.

The regression uses a real `AgentSession`, a temporary RTK rewrite executable,
and a capture-only bash tool. Three submitted turns verify the actual command
arguments before enabling, after enabling, and after disabling the setting:
`git status`, `rtk git status`, `git status`. All four focused runtime
configuration tests pass.

Full `bun run ci` passed (1,797 Bun tests and 71 EoH checks, 1,868 total),
and `git diff --check` passed. A fresh health request to the configured
`127.0.0.1:8080` endpoint still failed to connect, so this pass adds no live-model
quality or latency results.

## Detached process ownership across runtimes

Found that every `AgentRuntime.stop()` called process-wide child cleanup, so
stopping an idle runtime could kill a second runtime's direct command. Persistent
bash calls also reused one global pool by terminal name. Extracted process-tree
killing and child registration into `utilities/process-scope.ts`; runtime work
now establishes an asynchronous owner, and shutdown closes only that owner's
registered children. Late child registrations inherited from a closed scope are
terminated. Persistent bash pools are scoped with a weak map while standalone
tool use retains the default pool. Explicit process-wide host cleanup remains
available through the existing public shell exports.

Regression coverage verifies two actual runtime instances across shutdown,
persistent shell environment separation and survival after the other scope
closes, and a delayed child registration after scope closure. The eight focused
process-command and process-scope tests pass. This covers registered shell
children; it does not establish isolation of every global plugin or task registry.

Validation: full `bun run ci` passed (1,796 Bun tests plus 71 EoH checks,
1,867 total). Public `eval:smoke` matched all nine expected outcomes; report:
`/tmp/logician-harness-smoke-CGFUo4/smoke-report.json`. `git diff --check` passed.

## Shutdown cleanup ownership

The runtime previously supplied one resource-cleanup callback to the lifecycle.
Although the lifecycle continued after callback failures, an exception inside
that callback skipped its remaining resources. Kernel shutdown also returned a
promise that the callback discarded. Cleanup is now an ordered list of
operations owned by `RuntimeLifecycle`; it awaits each operation, continues
after failures, resets turn state, and reports the collected errors through the
shared shutdown promise.

A regression injects synchronous and asynchronous resource failures, holds an
in-flight cleanup open, and verifies ordering, later cleanup, reset, and error
identity. All seven focused lifecycle tests pass.

Full `bun run ci` passed: 1,793 Bun tests and 71 EoH checks (1,864 total).
`git diff --check` also passed.

## Repeatable HTTP soak

Added `bun run bench:harness-soak -- 120 250` to exercise the public runtime
against an isolated scripted HTTP provider. Each turn must execute its tool once,
finish successfully, return to idle, and leave the expected independent journal
entry. The report records resources and request size without imposing noisy
machine-specific performance thresholds.

The 120-turn run completed in 61,343 ms with 240 HTTP requests and all 120 steps
verified. File descriptors stayed at 17 across samples and fell to 14 after
shutdown. Event-loop lag was 0.46 ms at p95 and 20.39 ms maximum. Heap samples
rose from 5.5 to 22.9 MiB; maximum serialized request size was 73,045 characters.
There were zero compaction events. This supplies bounded scripted runtime
evidence, not live-model latency, long-term memory stability, or sustained goal
recovery evidence. The report was written to
`/tmp/logician-harness-soak-hLvXyw/soak-report.json`.

Validation: full `bun run ci` passed (1,792 Bun tests and 71 EoH checks,
1,863 total); `git diff --check` passed.

## Current completion audit

The [Modernization Status page](../architecture/modernization-status.md) owns the
current scope, evidence summary, and remaining verification priorities. This
chronological log retains the detailed observations and historical results.

This comparison uses the checked-out sources in `repos/pi` and
`repos/oh-my-pi`, rather than assuming their current upstream behavior.
Reference revisions: pi `ea1cfcc4c`, oh-my-pi `21f1188cf8`.

## Ownership and structure

| Concern | pi | oh-my-pi | Logician |
| --- | --- | --- | --- |
| Execution | `packages/agent/src/agent-loop.ts` runs against a local context | Same entry point, with additional replay, streaming, and tool machinery | `log-core/src/execution/agent-loop.ts` coordinates turn phases |
| Interactive coordination | `packages/agent/src/agent.ts` owns state and queues | `packages/agent/src/agent.ts` adds pause and live steering | `log-core/src/agent/agent-session.ts` owns history, queues, persistence, and branches |
| Provider seam | Injected stream function, transcript normalized at request boundary | Prepared provider calls and request-scoped synchronization | Injected backend, `provider-turn.ts`, and request-scoped `transformContext` |
| Product integration | Coding-agent package above the agent package | Coding-agent package above the agent package | `log-runtime` composes tools and features; `log-tui` presents them |

The existing execution/session/application split is useful. Copying either
reference's directory tree would obscure that split without changing behavior.
The improvements should make ownership and lifecycle contracts enforceable.

## Priorities

1. **Run-local snapshots.** Both reference entry points construct local context
   objects. Logician must own its mutable run context and configuration too.
   Host snapshots must remain reusable; start-hook prompt changes must reach
   the first provider request, including an intentionally empty prompt. Partial
   configuration refreshes must retain omitted prompt and tool fields.
   Implemented in `agent-harness.ts` and `turn-phases.ts`, covered through the
   public loop entry point in `run-snapshots.test.ts`.
2. **Explicit turn preparation.** pi exposes preparation and completion hooks;
   oh-my-pi separates request preparation and context synchronization. Audit
   Logician's refresh, compaction, transform, and steering order together.
   Turn preparation now lives in `turn-preparation.ts`, with tool-registry
   construction in `tool-registry.ts`; policy decisions remain in the phase
   coordinator. A public-loop regression test verifies steering arriving while
   preparation awaits is delivered with the refreshed configuration. Existing
   tests continue to cover request-only injections, compaction recovery, and
   deterministic tool-result ordering.
3. **Enforced package ownership.** Strengthen architecture checks against
   actual production imports and package manifests. Core's existing compaction
   dependency is now declared explicitly and the package documentation reflects
   the standalone foundation package. The core architecture check scans runtime
   imports, including dynamic imports, and allows only declared foundation
   dependencies (`wire`, `log-natives`, and `log-compaction`).
4. **Lifecycle and embedding contract.** Audit cancellation, thrown hooks,
   provider failures, and asynchronous event consumers through the public
   harness/session interfaces. Every exit needs an unambiguous outcome and
   deterministic cleanup, with tests at those interfaces.
   Fixed turn-controller settlement so throwing callbacks release waiters and
   callbacks that start a new turn cannot erase its waiter or abort scope.
   `EventDelivery` (originally provider-specific) now handles asynchronous sink failures immediately,
   retains only outstanding deliveries, and drains on provider success, failure,
   or cancellation. A sink failure rejects the run after outstanding delivery
   settles; it does not trigger inference retries. Hook exceptions also reject
   the caller, and a session test proves a failed start hook leaves the session
   available for another prompt. Following oh-my-pi's cancellation gate, an
   already-cancelled run skips start hooks and leaves steering queued.

## Validation

The verification command is `bun run ci`: workspace typechecking, lint,
warning ratchet, formatting, dependency/cycle analysis, and the full test suite.
Initial harness result: exit code 0, with 1,575 Bun tests and 71 EoH tests passing.
The latest modernization validation is recorded at the end of this document.
A separate tar.gz write/read round trip verifies that the runtime's newly
explicit archive dependency loads and works.

The architecture audit also repaired workspace discovery to follow root
workspace patterns, verified wildcard export targets, removed the
compaction-method metadata/resolver import cycle without changing public
exports, removed unused compaction dependencies, and repaired the GSD bridge's
obsolete extension import. Warning regressions were corrected without raising
the warning baseline.

The snapshot is shallow by design: backend instances, tools, hooks, controllers,
and explicitly supplied durable budget state retain their identity. It protects
top-level replacements, not arbitrary mutation of host-owned nested objects by
extensions.

## Embedding contract

`runAgentLoop` borrows backends, tools, hooks, controllers, and durable budget
state. It owns top-level configuration replacements and its canonical message
array. Hook and event-consumer exceptions reject the returned promise; callers
must observe it. Provider failures and cancellation retain their structured
terminal events when event delivery succeeds. Streaming sink calls are invoked
in callback order, and terminal processing waits for all outstanding calls;
independent asynchronous sinks remain responsible for their own write ordering.
A delivery promise that never settles continues to hold completion open.

The phase sequence remains explicit: budget gate, turn start, request-scoped
context transformation and provider call, assistant processing, tool batch,
policy/context maintenance, turn end, refreshed wiring and canonical-context
preparation, then steering selection. Follow-ups and stop/acceptance policies
remain controlled by the outer loop. No speculative replay or new public
lifecycle hooks were added without a concrete host requirement.

## Responsiveness follow-up

The reorganized TUI still synchronously invoked Git for its initial footer,
startup banner, status command, and tool-completion refreshes. Git status plus
numstat can block the input loop even when frame scheduling is efficient.
The checked-out pi `core/footer-data-provider.ts` uses asynchronous branch reads,
one refresh in flight, a pending refresh flag, and disposal guards. Logician now
uses that ownership pattern for its full footer snapshot: asynchronous subprocesses,
a five-second timeout per command, optional Git locks disabled, burst coalescing,
and cancellation when the bridge subscription is disposed. Startup renders
without waiting for repository diagnostics.

Reproduce the isolated measurement with:
`bun packages/log-tui/src/__tests__/benchmark-git-status.ts [repository]`.
On this working tree with Bun 1.4.4, one warmup and 15 sequential samples,
the previous synchronous path delayed a scheduled heartbeat by 21.22 ms median
and 22.63 ms p95. The asynchronous path measured 1.06 ms median and 1.09 ms p95;
Git work itself still took about 21 ms. This measures event-loop availability
during footer reads, not end-to-end terminal input latency. Repository size,
filesystem caches, and machine load affect the results.

The subsequent sections record the streaming/layout, startup, cancellation, and
resource ownership audits and the changes they produced.

### Streaming invalidation and active-turn selection

The next measured hot paths were oldest-first active-turn lookup and repeated
chunk fingerprints during `TranscriptDisplay.setTurns()`. Active streaming now
checks the newest turn first, retaining the older-turn lookup fallback.
Display invalidation and per-turn render caches use the existing authoritative
`contentRevision` for managed turns. Legacy turns without a revision retain the
previous fingerprint fallback. Revision logic lives in a dedicated rendering
module rather than the display coordinator.

This also fixes stale output for managed equal-length edits whose final 48
characters do not change: the old fingerprint could not distinguish those edits.
Loading session turns now advances the transcript's counter to the largest
restored revision, ensuring subsequent mutations cannot collide with cached
revisions. Regression tests cover both behavior and the legacy fallback.

Reproduce the isolated measurements with:
`bun packages/log-tui/src/__tests__/benchmark-transcript-updates.ts`.
With Bun 1.4.4, 100 warmup calls and 15 batches of 500 calls, the median active-turn
lookup at 10,000 turns measured 15.942 microseconds before and 0.010 after.
At 1,000 chunks, median `setTurns()` cost measured 123.768 microseconds for the
legacy fingerprint path and 0.044 for managed revisions. Small histories show
little benefit and timer/JIT noise dominates very short calls. These are
component measurements, not end-to-end frame or streaming throughput claims.

## Runtime cancellation and command startup

The runtime previously cancelled only an existing core session. A submission
waiting for extension discovery, plugin startup, or its pre-turn reasoner could
still reach `session.prompt()` after the cancellation returned. `TurnOrchestrator`
now owns cancellation scopes for admitted and queued submissions. Shared startup
prerequisites may finish in the background, but cancelled callers cannot advance
to prompt admission. Active pre-turn reasoner calls receive the run signal through
`BaseReasoner`; cancellation drains the owned run before returning. A new message
arriving while an aborted run unwinds queues rather than steering that old run.
Shutdown closes admission before draining work.

This follows the checked-out pi session's `abort()`/`waitForIdle()` barrier and
addresses the same teardown/unwind race documented in oh-my-pi's session dispose
path. Logician now awaits cancellation before reload mutates identity or discards
the session. Shutdown shares one teardown promise and attempts hook shutdown,
resource closure, and turn reset even when an earlier phase fails. Normal failures
still reject their caller; intentional cancellation suppresses reasoner failure
notices and prevents main-prompt execution. Tests exercise pending prerequisites,
queued work, pre-turn reasoning, fresh submissions during cancellation, closed
admission, and teardown failure. Shared extension/plugin initialization itself
remains owned by the runtime; cancelling a submission does not destroy it.

CLI startup now has a small environment bootstrap and lazily selected doctor,
exec, and interactive command modules under `log-tui/src/cli/`. The trust prompt
has its own module. The interactive application loads after trust/configuration
resolution, and color-sensitive dependencies load after environment setup. New
explicit runtime `/diagnostics` and `/shell` exports provide lightweight entry
points without pulling the application/tool barrels into the CLI router.

Seven fresh source-process samples after one warmup, with Bun 1.4.4 on this
machine, measured `doctor --json` startup at 147.59 ms median before and 98.52 ms
after command isolation (p95 151.96 ms and 105.01 ms). A repeat run measured
93.32 ms median; machine load and caches affect these results. This is CLI report
latency, not first interactive frame latency. `bun run bench:latency` now runs a
real command, validates its JSON report, and reports repeated samples instead of
timing an import whose failures were ignored. It accepts `--binary PATH` for a
separate executable measurement. The source doctor dependency graph contains no
interactive TUI or AgentRuntime module. The full standalone executable was also
compiled and its doctor JSON output checked.

### Discovery and shutdown ownership

The follow-up audit found and repaired stale shared startup/resource publication.
`RuntimeStartupCoordinator.reset()` now aborts the superseded owner's signal.
Plugin startup checks that signal before committing hook results or advancing to
later resource stages, and passes it through startup hooks and agent discovery.
The outer lifecycle also invalidates pending initialization/reload on reset or
shutdown, preventing a late initializer from recreating a session.

Skill and prompt discovery now live in `ResourceCatalog`, separate from tool
routing. Concurrent callers join one pending discovery, failed loads can retry,
and reset invalidates stale reads before publication. Full reload clears the
catalog and plugin roots. The registered `read_skill` tool reads the current
catalog rather than retaining the first snapshot; removed skills stop resolving.
Skill diagnostics use notices rather than injecting warning tokens into assistant
content.

MCP discovery now shares its pending load and owns clients that are still
connecting. Closure stops late client/tool publication, closes connecting
clients, and aborts HTTP client requests through the client's lifetime signal.
ToolRouter closure invalidates catalog work and rejects late MCP publications.

Direct `/spawn` operations now expose their activity to the runtime, retain their
abort controllers, and drain through runtime cancellation. Pending direct tasks
are cleared on cancel and shutdown closes admission. History writes target the
session captured at spawn admission, avoiding accidental writes into a later
session. Regression tests cover each of these ordering and stale-result cases.

Validation for the cancellation/CLI changes: `bun run ci` exited 0 with 1,634 Bun
tests and 71 EoH tests; standalone compilation and doctor JSON checks also passed.

### Input/layout measurement

`bun packages/log-tui/src/__tests__/benchmark-keystroke.ts --json` measured 300
simulated keystrokes at each of nine history sizes, from empty to 2,500 turns,
with a 120-column by 40-row viewport and ten warmup keystrokes per size. Across
these local Bun 1.4.4 samples, p95 synchronous input/layout/row-diff time stayed
below 1.4 ms. The benchmark calls InputBar and the real layout engine but uses a
synthetic row diff; it excludes stdin delivery, scheduler delay, terminal writes,
and terminal-emulator painting. Its comments now state those limits explicitly.

## Completion evidence

The modernization objective is satisfied by the implemented architecture,
lifecycle, and responsiveness changes, with the following validation:

| Requirement | Implementation and evidence |
| --- | --- |
| Easier navigation and extension | Dedicated CLI command modules, rendering revision module, and ResourceCatalog; updated architecture documentation and passing core/runtime/TUI dependency checks. Resource discovery tests use loader adapters at its interface. |
| Harness modernization grounded in the reference repos | The local pi and oh-my-pi revisions listed above were verified; run-local execution, lifecycle settlement, cancellation barriers, shared refreshes, and owner-scoped publication are described alongside their implementations and regression tests. |
| Interactive responsiveness | Nonblocking Git diagnostics, constant-cost managed-turn invalidation, tail-first active-turn lookup, lazy CLI command loading; reproducible Git, transcript, CLI startup, and simulated input/layout benchmarks with measured results and limits above. |
| Correctness and preserved public contracts | Final `bun run ci` exited 0: workspace typechecks, lint, unchanged warning ratchet, formatting, dependency/cycle analysis, 1,649 Bun tests and 71 EoH tests. Export/import contracts and real-terminal regressions are included in that command. |
| Runnable application | Final standalone Bun compilation succeeded; its `--doctor --json` output was parsed and checked for the expected installation/workspace report. |

No new public entry points replaced existing explicit package exports. The
additive `/diagnostics` and `/shell` exports support lightweight CLI composition.
Work remains uncommitted for review; this change does not deploy or publish a
release.

The performance figures describe local source-process/component measurements,
not a comparison against current upstream products or a universal latency
promise. Cancellation of arbitrary host tools remains cooperative: the runtime
does not force completion of a tool that ignores its abort signal. Shared
filesystem reads may finish after their caller resets, but their stale results
cannot republish into the current owner. Real network-provider performance and
terminal-emulator paint latency were not measured.

## Further modular tool-execution pass

The next audit identified one oversized tool-batch module combining permission
policy, preparation, scheduling, execution, and events. Its parallel stages used
an unbounded `Promise.all`: a hook rejection could end the batch while siblings
were still active, and a large burst of tool setup could block the event loop.

The checked-out pi loop makes the entire batch sequential if any tool requires
sequential execution. Oh-my-pi instead uses shared/exclusive ordering and awaits
all scheduled work with `Promise.allSettled`. Logician retains its existing
stage barriers and deterministic preflight, adopts failure draining, and adds a
bounded worker pool. This keeps each concern in a focused module while exposing
the same `executeToolBatch()` entry point. `maxParallelTools` is additive across
core, session/runtime composition, config resolution, and config validation.
The default is eight; positive safe integer overrides are supported.

The audit also found that tool `onUpdate` callbacks had no owner for asynchronous
sink promises. Provider delivery tracking now lives in a shared execution event
module and covers both kinds of callbacks. Progress failures cancel the batch,
all outstanding progress deliveries settle before completion, and late updates
cannot escape into later turns. Regression tests exercise the public loop's
limit and result ordering, default limits, free-slot refill, queued cancellation,
active sibling drain, sink failure, and terminal event ordering. Existing tests
continue to cover permissions, hook argument rewriting, tool redirects, truncated
arguments, and mixed sequential/parallel stages.

Reproduce the responsiveness measurement with:
`bun packages/log-core/src/__tests__/execution/benchmark-tool-scheduling.ts`.
With Bun 1.4.4, one warmup and nine measured batches of 64 synthetic cooperative
tools (0.75 ms synchronous setup and 5 ms asynchronous wait each), limiting
concurrency from 64 to 8 reduced median timer-heartbeat delay from 48.18 ms to
6.04 ms (p95 48.32 ms to 6.07 ms). Median total batch duration was 53.23 ms versus
53.28 ms. This compares full-batch admission and bounded admission through the
current implementation, not live providers or end-to-end agent task speed.
I/O-dominated workloads may need a higher limit to maximize throughput; the
measurement does not establish a universal optimum of eight.

Validation for the further tool-execution pass: final `bun run ci` exited 0 with
1,657 Bun tests and 71 EoH tests, including the new scheduling/progress regression
suite and the existing public-loop, permission, hook, architecture, config, and
real-terminal tests. All workspace typechecks, lint/warning ratchet, formatting,
and dependency/cycle checks passed. The current standalone application compiled
successfully and returned a valid doctor JSON report. Existing explicit public
exports and `executeToolBatch` option/result types remain available; concurrency
configuration is additive. Changes remain uncommitted.

Completion audit: the remaining coupling in tool batches was replaced by focused
preparation, permission, scheduling, execution, and shared delivery modules; the
reference loop scheduling/settlement patterns were compared directly; the public
loop and runtime configuration support bounded execution; failure, cancellation,
ordering, and host progress delivery have regression evidence; responsiveness has
a reproducible measured workload with explicit limitations. This completes the
further improvement goal without claiming that every future performance or
architecture improvement has been exhausted.

## Code UI and syntax-highlighting pass

The visual audit found several concrete rendering defects: unknown language
labels could throw; wrapped file previews reused the beginning of a highlighted
line for later segments; prose wrapping discarded code whitespace; multiline
colors were reset at physical rows; and a short backtick fence could close a
longer one. The rendering path now has shared fence parsing, whitespace/grapheme
aware ANSI wrapping, and a shared code-block surface for responses and reasoning.
File gutters have breathing room and blank continuation labels. Diffs preserve
semantic markers and syntax during wrapping. Language headers expose line count
and current streaming state, adapting their metadata when width is limited.

The highlighter adds selected coding/build grammars, safe plain-source fallback,
explicit size limits, a cache bounded by both entries and retained characters,
correct nested color restoration, and dedicated TUI syntax roles. Older palettes
fall back to their existing color definitions. Regression tests verify exact
wrapped text, tabs, repeated spaces, graphemes, multiline styling, aliases,
unknown/large inputs, fences, streaming state, and diff semantics. Syntax-role
contrast is tested across every bundled palette in both color modes.

A reproducible HTML fixture renders the actual response/file/diff/streaming
components in dark and light themes. It was opened in headless Chromium and
visually inspected at 1,180 by 850 pixels. The fixture is a component preview,
not a live-terminal screenshot; real-terminal behavior is covered by the PTY
suite. A pre-existing PTY driver deadline race found during that suite was fixed
by computing a non-negative remaining timeout once before calling `select()`.

The code-UI pass passed `bun run ci` with 1,669 Bun tests and 71 EoH tests,
including real-terminal regressions; workspace typechecks, lint/ratchet,
formatting, dependency/cycle checks, and standalone compilation also passed.

### Runtime goals, Auto controls, and sandbox commands

The follow-up moves goal ownership into runtime services. `/goal` now starts
work, evaluates canonical tool evidence through the configured backend, and
supports status, pause, resume, clear, and explicit turn budgets. Atomic goal
snapshots are scoped to conversation IDs and restore paused. Cancellation reaches
providers and queued continuations. Stale evaluator responses cannot finish a
replacement goal; changing evidence triggers reevaluation. Blocked, failed,
cancelled, and needs-input outcomes pause automatic goal work.

Sandbox profiles are runtime owned instead of shared process state. Slash
commands execute directly and preserve the original shell expression. Profile
changes take effect, and status/completion help advertises only supported modes.
Host execution under `none` is explicit; isolation failures never fall back to
host execution. Unique temporary directories, minimal inherited environment,
positive timeouts, process-group cancellation, and read-only temporary-workspace
mounts are covered by tests. Scope is explicit in the footer and help: this
controls the sandbox command/device, not every agent tool. Read-only host access
is still allowed, so it is not a boundary against reading secret files.

`/auto status|on|off|toggle` exposes bounded execution policy without changing
permission or sandbox policy. The TUI persists profile changes and explains the
iteration limit and next-turn application. “Auto” was interpreted as the existing
Auto/Minimal execution mode; automatic sandbox selection was not introduced.

Validation includes strict evaluator parsing, bounded evidence, atomic persistence,
stale-evaluation races, goal cancellation and budget exhaustion, a public `/goal`
flow with a real core tool turn, and Bubblewrap checks for workspace visibility,
read-only mounts, minimal devices, and environment filtering.

Final validation: full `bun run ci` passed (1,687 Bun tests plus 71 EoH tests,
1,758 total). The compiled bundle passed `--doctor --json` with its theme assets.
A real PTY smoke test of that bundle confirmed `/auto on` persisted the preference,
`/goal status` rendered correctly, and `/sandbox printf sandbox-ui-ok` executed
under the code profile. `git diff --check` passed.

### Research-led harness modernization — 2026-11-09 (active)

Primary sources reviewed on 2026-11-09:

| Source | Implication for Logician |
|---|---|
| [Anthropic: advanced tool use, 2025-11-24](https://www.anthropic.com/research/advanced-tool-use) | Discover relevant capabilities on demand instead of carrying large tool catalogs into every request. |
| [Anthropic: context engineering](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents) | Treat context as a budgeted resource; preserve useful information and retrieve details when needed. |
| [OpenAI: harness engineering, 2026-02-11](https://openai.com/index/harness-engineering/) | Make architectural constraints executable and keep repository evidence accessible to the agent. |
| [Anthropic: long-running harnesses, 2026-03-24](https://www.anthropic.com/research/harness-design-long-running-apps) | Separate generation from evaluation and use concrete acceptance evidence and durable handoffs. |
| [Anthropic: managed agents, 2026-04-08](https://www.anthropic.com/research/managed-agents) | Keep session history, execution, and environment lifetimes separate; remove model-specific scaffolding when evidence shows it is unnecessary. |
| [MCP 2026-07-28 versioning](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning) and [HTTP binding](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) | The current standard is stateless with per-request metadata. A version-string bump in the existing handshake client would not provide compatibility. |

Implemented in this pass:

- Complete provider-prefix equality replaces the names-only fast path, which
  missed schema/description/flag changes. Detached frozen snapshots preserve
  equivalent rebuild references and prevent silent mutation of cached state.
- One incremental lexical index serves native deferred discovery and device
  search. Queries are ranked and bounded instead of promoting every substring
  match. Device catalogs page their results, provide relevant schemas within a
  character budget, and retain exact-name execution.
- Runtime execution registration now includes deferred and device targets.
  Previously, filtering the tool list to provider-visible names made some
  advertised devices impossible to execute. Provider visibility is now separate
  from dispatch, and real-runtime tests prove both successful invocation and
  target permission enforcement.
- MCP results retain typed failure state and structured values, including
  structured-only replies. Caller cancellation reaches stdio/HTTP calls; stdio
  sends cancellation notifications. An HTTP SSE response completes when its
  matching result arrives, releases the body, handles fragmented UTF-8 and
  multiline events, and bounds event size.
- Headless interactions deny/dismiss requests that cannot be answered instead
  of hanging. Explicit allow rules and modes continue to work.

The deterministic fixture `bun run bench:tool-discovery` uses 1,200 synthetic
MCP tools and six known-answer queries. On Bun 1.4.4 / Linux x64, all six expected
tools ranked first; each query loaded five tools versus 200 matches from the old
unbounded OR matcher. Indexing took 3.8 ms; lookup p50/p95 was 0.031/0.048 ms.
Serialized definitions measured 1,550,623 characters eagerly, 738 initially
with discovery, and 39,420 after six queries. These are fixture measurements,
not a claim of live-model task success or a production latency guarantee.

Follow-up requirements under the active goal:

1. Modern MCP core transport compatibility: implemented in the transport pass
   below, with explicit limits on optional capabilities and continuations.
2. Expand evaluation beyond lexical retrieval: assess long-running task outcomes,
   verification evidence, recovery, and model-dependent policy overhead with
   reproducible task fixtures. Existing unit coverage does not prove SOTA quality.
3. Audit remaining model/context and responsiveness gaps from current source and
   reference implementations; prioritize measured failures over adding features
   merely because an external harness has them.

Phase-one verification: `bun run ci` passed with 1,707 Bun tests and 71 EoH
tests (1,778 total), including end-to-end deferred-device execution and denial,
stdio cancellation, and HTTP SSE lifecycle cases. Typechecking, lint/ratchet,
formatting, dependency/cycle checks, and `git diff --check` passed. The compiled
bundle with theme assets passed `--doctor --json`. The broader research-led goal
remains active; these checks do not establish modern-protocol conformance or
live-model long-task quality.

### Modern MCP transport pass — 2026-11-09

Both HTTP and stdio now probe read-only discovery once and share an explicit
protocol module. Modern 2026-07-28 calls carry per-request version, identity,
and empty client-capability metadata. HTTP mirrors method/name and annotated
parameters into headers, including Unicode/control/padded/sentinel value
encoding. Header annotations are validated and values come from exact own-property
paths; invalid tools are excluded. Protocol-owned headers cannot be forged by
case variants in user configuration, while authentication headers are preserved.

The compatibility rules were checked against the current
[stdio binding](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/stdio),
[HTTP binding](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http),
and [schema reference](https://modelcontextprotocol.io/specification/2026-07-28/schema).
Recognized modern errors never trigger a legacy handshake. Automatic fallback
is confined to setup; it does not replay failed tool calls. Legacy initialization
retains the negotiated version and HTTP session. Operators may explicitly select
`auto`, `modern`, or `legacy` per server. Stdio probes have a 500 ms maximum;
concurrent initialization is shared, and process/spawn failures settle pending
work and prevent stale requests against a dead process.

Resource-only capabilities remain usable without a tools request. Connection
setup overlaps up to four servers, but tool collisions resolve in configuration
order. Closing during discovery cancels admitted clients and prevents queued
connections and late tool publication.

The former client module is now a stable entry point over separate protocol,
HTTP, stdio, framing, environment, tool-adapter, and type modules. The public
entry point remains compatible. No optional client capabilities are advertised;
input-required responses fail explicitly. Sampling, elicitation, continuation
state, Tasks, Apps, subscriptions, and old HTTP+SSE are not claimed as supported.
Core transport interoperability is distinct from full protocol conformance.

Tests use real loopback HTTP servers and real stdio subprocesses, covering modern
metadata, negotiated legacy sessions, shared startup, header encoding and
validation, typed errors, no replay after ambiguous failures, process failure,
resource-only servers, deterministic parallel discovery, and cancellation.
The broader goal remains active for long-running task evaluation and the
remaining source/performance audit.

Transport-pass validation: full `bun run ci` passed (1,727 Bun tests plus
71 EoH tests, 1,798 total). The standalone compiled bundle with theme assets
passed its doctor check, and `git diff --check` passed. This verifies the tested
core transport behavior and existing regression suite, not optional extension
conformance or live-model coding quality.

The evaluation audit replaced the validation-only smoke command with executable
real CLI scenarios against a local scripted provider. Three repair/implementation
scenarios verify edits and real test execution, including recovery after a failed
test. Four controls reject false completion, forbidden files, test tampering,
and turn-limit exhaustion. All seven expected outcomes match. This measures
harness reliability, not model coding capability.

Trials now use fresh pinned fixture workspaces, complete separate stdout/stderr
artifacts, and host-owned before/after snapshots. Scope grading includes ignored,
untracked, deleted, and committed changes; graders cannot attribute their own
files to the agent. Replay retains provenance, and file graders reject escaping
symlinks. The CLI entry path follows the package reorganization. Terminal receipts
read the actual core outcome, including failures without a summary: the real CLI
turn-limit control caught and verifies this state-projection fix.

The distinction between transcript claims and independently observed outcomes
follows [Anthropic's agent evaluation guidance](https://www.anthropic.com/research/demystifying-evals-for-ai-agents).
The configured local model endpoint was unavailable during this pass, so no new
live-model score is claimed. `eval:live` remains available for configured-provider
runs. Remaining work includes live and long-running evaluations and the source,
prompt-size, and responsiveness audit. The full user goal remains active.

Evaluation-pass validation: `bun run ci` passed (1,738 Bun tests plus 71 EoH
checks, 1,809 total). Public `bun run eval:smoke` matched all seven expected
outcomes; its complete report is `/tmp/logician-harness-smoke-i9LVMP/smoke-report.json`.
The standalone compiled executable with theme assets passed `doctor`;
`git diff --check` passed. These checks do not replace future live-model runs.

### Capability-aware prompt policy

The prompt audit found unconditional requirements to call unavailable `task` and
`lsp` tools, conflicting instructions about reviewing edits, and a claim that XML
tags establish system authority. The default and modular policies now share clear
workflow guidance, respect runtime limits, and explicitly treat retrieved content
as data. Specialized editing/search/code-intelligence guidance is emitted only
for matching tools in the session. Custom prompt overrides remain supported.
The cache comment now describes deterministic inputs without promising provider
cache hits.

This applies the high-signal-context principle in
[Anthropic's context engineering guidance](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents).
A new parity check ensures the embedded default and modular prompt paths cannot
silently ship different policy. Capability tests cover sessions with and without
code intelligence. The seven scripted CLI scenarios retain their expected
outcomes. Serialized provider inputs decreased by 3,309 characters per scenario
(7–8% for these fixtures; report `/tmp/logician-harness-smoke-LaXOpj/smoke-report.json`).
This is context-size evidence, not a measured latency or live-model quality gain.
Further audit should address conditional resource/device documentation and
single-source prompt generation, then exercise long-running context recovery.

Prompt-pass validation: full `bun run ci` passed (1,740 Bun tests plus 71 EoH
checks, 1,811 total), including the real CLI smoke suite. The final standalone
compiled executable with theme assets passed `doctor`; `git diff --check` passed.
The modernization goal remains active for the remaining audits and live evidence.

### Single-source bundled prompt modules

The Markdown modules in `packages/log-runtime/src/context/system-prompts/` are
now authoritative for both default and configurable composition. Static imports
use Bun's explicit `type: "text"` loader, which preserves Markdown as text and
inlines it in bundles ([Bun loader documentation](https://bun.com/docs/bundler/loaders)).
The duplicated combined Markdown, generated TypeScript template, package-local
embedding script, and Makefile generation step were removed. The generic root
embedding utility remains available for unrelated uses.

Previously, selecting modular prompts read a source directory at runtime, making
standalone composition depend on external files. The registry now has no runtime
filesystem reads. A regression test compiles the composer into an executable,
removes its temporary entrypoint, and runs it from an isolated directory without
Markdown assets, comparing its output with source composition. The resources
guide now documents editing the modules directly.

Single-source-pass validation: full `bun run ci` passed (1,741 Bun tests plus
71 EoH checks, 1,812 total), including all seven scripted CLI scenarios and the
new standalone composer regression. The compiled CLI with theme assets passed
`doctor`; `git diff --check` passed. Remaining work includes capability-aware
resource documentation and long-running/live-model evaluation; the goal stays active.

### Background process ownership and cancellation

The shell lifecycle audit found that background handoff left the foreground
stdout/stderr handlers attached while registering new handlers over the same
output accumulator. Post-handoff chunks were captured twice and could still
trigger foreground UI updates. The handoff now removes the foreground data
handlers before the task registry takes ownership. Terminal background events
also clear the original timeout and abort listener, avoiding retained run state
and stale timeout callbacks after process exit.

Already-cancelled foreground commands return an aborted result before launching
a process, with a second check after the asynchronous working-directory lookup.
New real-process regressions cover cancellation without command side effects,
one-copy background output, abort-listener cleanup, and interruption of a shell
waiting on a descendant process. These changes concern ordinary shell commands;
persistent terminals and user-requested process commands remain separate audit
areas. The modernization goal remains active.

Process-pass validation: full `bun run ci` passed, including the scripted real CLI
suite and real-process cancellation/handoff tests. The standalone compiled CLI
with theme assets passed `doctor`; `git diff --check` passed.

### Persistent-terminal cancellation and recovery

Persistent shell cancellation formerly wrote a Ctrl+C byte to piped stdin and
immediately marked the terminal idle. That does not provide terminal interrupt
handling, so a later command could enter a shell still executing cancelled work.
Abort and timeout now retire the shell through process-group termination, remove
it from the pool, and let the next call create a clean shell. Environment and
working-directory state from the retired shell are intentionally lost. The
process-group approach uses the existing detached-shell lifecycle, consistent
with [Node's child process documentation](https://nodejs.org/api/child_process.html#optionsdetached).

Pre-aborted calls do not create or disturb a session. Old process exit/error
handlers only remove their own session, so late events cannot remove a replacement
with the same ID. Startup and stdin-write errors settle the active execution;
late EPIPE events are observed. The bash adapter reports persistent cancellation
and timeout as tool errors rather than treating them as successful execution.

Real-process regressions cover pre-abort, cancellation, timeout followed by a new
command, old-close/replacement ordering, startup failure/retry, and tool error
classification. Existing tests still verify environment and directory persistence
for uninterrupted sessions. Further audit remains for persistent output framing,
stderr retention, and bounded capture; the full improvement goal stays active.

Persistent-lifecycle validation: full `bun run ci` passed (1,749 Bun tests plus
71 EoH checks, 1,820 total), including all seven scripted CLI scenarios. The
standalone compiled CLI with theme assets passed `doctor`; `git diff --check` passed.

### Bounded persistent-terminal output

Persistent command completion previously built its result from a separate,
unbounded stdout string, discarding stderr already captured by the accumulator.
Commands now merge their stdout and stderr into the same pipe, preserving command
diagnostics before the completion frame. A dedicated streaming decoder removes
that frame and retains only a bounded possible marker suffix between chunks.
Raw bytes pass to the existing streaming UTF-8 accumulator; there is no second
full-output string or repeated scan over the entire command history.

Persistent results use the normal bounded tail and expose truncation metadata
plus a full-output file when needed. The file is closed and flushed before the
result resolves. The bash adapter forwards those details. Generated capture
filenames use the execution ID rather than caller-controlled terminal IDs.

Regressions cover a marker split at every byte boundary, Unicode preservation,
ordinary marker-like text, stderr with a failing command, and a real 60 KB command
whose bounded response points to a complete marker-free artifact. Cancellation
and persistent shell state regressions remain in the suite. Commands that leave
asynchronous writers behind can still produce output after their own completion;
use managed background tasks for that lifecycle. Live-model and longer-running
harness evaluations remain outstanding, and the modernization goal stays active.

Persistent-output validation: full `bun run ci` passed (1,753 Bun tests plus
71 EoH checks, 1,824 total), including all seven scripted real CLI scenarios.
The standalone compiled CLI with theme assets passed `doctor`;
`git diff --check` passed. No live-model quality or latency gain is claimed.

### Runtime-owned direct shell commands

The direct `!command`/`!!command` path previously accumulated unlimited output
and did not participate in runtime activity, interruption, or shutdown. It now
uses a runtime-owned command manager: admitted commands have abort controllers,
shutdown closes admission, and cancellation waits for active commands to settle.
Activity and conversation-switch guards include direct commands. Explicit user
commands keep their existing execution authority; model tool permission rules
are not introduced into this path.

Direct commands run in tracked process groups with the project shell environment.
Cancellation terminates the group and returns exit 130 with an aborted notice.
Pre-aborted requests skip process creation. Output uses the shared bounded UTF-8
accumulator, with a flushed full-output capture and retrieval hint for verbose
commands. The public output/exitCode result shape remains compatible.

Real-process tests cover running group cancellation, pre-abort, bounded output
with complete capture, and runtime shutdown during a command followed by rejected
admission. The existing small-command output contract remains verified. Remaining
work includes longer-running harness recovery and live-model evidence; the full
modernization goal remains active.

Direct-command validation: full `bun run ci` passed, including all seven real CLI
scripted scenarios and the new runtime shutdown/process tests. The standalone
compiled CLI with theme assets passed `doctor`; `git diff --check` passed.

### Durable goal evaluation checkpoints

The goal recovery audit found that pause/restore messages overwrite `lastReason`,
removing the last evaluator finding from resumed context. Goal state now retains
a separate bounded evaluation reason and evaluated-turn number. Those primitive
fields survive pause, blocking, disk persistence, and restored sessions without
transcript history. Resume includes them as historical data that must be
revalidated, while preserving the original objective and consumed turn budget.
Old snapshots without checkpoints remain readable; malformed or future-turn
checkpoints are rejected.

Each admitted goal turn now waits for its queued attempt-count save to settle
before execution, checking cancellation and goal replacement again afterward.
Existing persistence failures still produce an explicit diagnostic; this does
not claim crash durability when the filesystem cannot save. A gated-store test
proves the turn cannot start while its normal save is pending. A real GoalStore
round trip proves evaluator feedback survives a blocked run and disk restore even
when the new controller has no transcript history. This follows the durable
progress principle discussed in [Anthropic's long-running harness guidance](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents),
without treating saved model findings as authoritative completion evidence.
The full improvement goal remains active for live and long-running evaluation.

Goal-recovery validation: full `bun run ci` passed (1,760 Bun tests plus 71 EoH
checks, 1,831 total), including all seven scripted CLI scenarios. The standalone
compiled CLI with theme assets passed `doctor`; `git diff --check` passed.

### Goal persistence failures stop unattended continuation

The persistence follow-up found that waiting for a save did not stop execution
when that save failed: the queue logged a warning and resolved. A failed current
snapshot now invalidates active goal work and pauses it with a storage-recovery
diagnostic. Initial-save failure admits no turn; attempt-count failure prevents
external work; progress-checkpoint failure stops before another attempt is
charged. Evaluations now wait for their checkpoint save before reporting the
next continuation. Successful later saves restore diagnostic readiness, but
work resumes only through an explicit `/goal resume`.

A failed save is scoped to its captured session and goal ID, so obsolete writes
cannot pause a replacement goal. Pausing may itself fail to persist; the in-memory
controller still stops, while restoration retains the existing manual-resume
requirement. This does not claim filesystem durability under storage failure.
Regressions cover all three failure stages, explicit recovery, and replacement
ordering. The broader improvement goal remains active.

Goal-save validation: full `bun run ci` passed (1,764 Bun tests plus 71 EoH checks,
1,835 total), including all seven scripted real CLI scenarios. The standalone
compiled CLI with theme assets passed `doctor`; `git diff --check` passed.

### Sandbox process collection and complete output

Sandbox process collection now lives in `tools/sandbox/process.ts`, leaving the
public tool entry point focused on policy, environment construction, arguments,
and isolated/host launch. The collector owns tracking, abort/timeout cleanup,
bounded output, and persistence completion for both execution paths.

The audit fixed three observable defects: the explicit host (`none`) profile
dropped truncation/capture metadata; line-based truncation below 50 KB was not
reported; and full-output files could still be flushing when results resolved.
Both paths now expose their capture metadata, use the accumulator's actual
truncation flag, and await the full capture flush. Capture errors produce an
error result rather than a false successful receipt. Missing command arguments
also return a structured tool error.

Real-process tests cover host line truncation with a complete 15 KB file,
Bubblewrap byte truncation with a complete 100 KB file, host process-group abort,
and an isolated command timeout. Existing isolation policy and environment tests
still run. These changes preserve the configured visibility and isolation model;
[Bubblewrap's documentation](https://github.com/containers/bubblewrap#sandbox-security)
identifies the caller's command arguments as the policy definition. This pass
verifies these specific lifecycle/output behaviors rather than claiming universal
sandbox containment. The broader goal remains active.

Sandbox-capture validation: full `bun run ci` passed (1,768 Bun tests plus 71 EoH
checks, 1,839 total), including all seven scripted real CLI scenarios and the
real Bubblewrap capture/timeout tests. The standalone compiled CLI with theme
assets passed `doctor`; `git diff --check` passed.

### Asynchronous sandbox capability probing

The responsiveness audit found a synchronous Bubblewrap version probe on the
sandbox execution/status path. A delayed executable reproduction measured a
10 ms event-loop timer firing at 202 ms while a 200 ms probe ran. Detection now
uses asynchronous filesystem checks and a tracked, bounded child process. The
same reproduction fires the timer at 10 ms while detection completes at 204 ms.
This measures event-loop availability during probing, not faster Bubblewrap
startup or model response latency.

Detection lives in `tools/sandbox/detection.ts` and remains exported through the
existing sandbox entry point as an asynchronous function. Callers await it.
Concurrent callers share the current PATH/cwd-keyed probe; a cancelled waiter
rejects independently without cancelling another caller's detection. PATH
changes invalidate the cached result. Status notifications are suppressed if
the runtime closes while detection is pending. Version rejection and unavailable
isolation remain fail-closed.

Controlled executable tests verify event-loop progress, one actual probe for
concurrent callers, independent cancellation, PATH changes, and the minimum
supported version. Real sandbox execution tests continue to run. The broader
modernization goal remains active.

Probe-pass validation: `bun run ci` passed (1,770 Bun tests plus 71 EoH checks,
1,841 total), including all seven scripted real CLI scenarios. After the final
closed-runtime status guard, all six detection/direct-command targeted tests
passed again. The final standalone compiled CLI with theme assets passed
`doctor`; `git diff --check` passed.

### Nonblocking tmux hyperlink discovery

The remaining terminal subprocess probe used synchronous execution during
hyperlink rendering, with a 250 ms timeout. It now uses asynchronous `execFile`
with bounded output and conservative fallback text while detection is pending.
TUI startup subscribes without waiting, requests a redraw on confirmed support,
and unsubscribes during shutdown. Hyperlink capability participates in transcript
style revisions so already-cached turns rebuild when support becomes available.
The capability check continues using tmux's negotiated `hyperlinks` feature
([tmux feature definitions](https://github.com/tmux/tmux/blob/master/tty-features.c)).

A controlled tmux executable waits for a timer in the rendering process before
answering. The regression proves rendering and that timer proceed while discovery
is pending, cached turns later gain OSC 8 links, and removed subscribers receive
no notification. CI still exercises real TUI interaction through the PTY tests.
The local-model health recheck remains unavailable, so live results are pending.

Hyperlink-pass validation: full `bun run ci` passed (1,771 Bun tests plus 71 EoH
checks, 1,842 total), including all seven scripted CLI scenarios and PTY interaction
tests. The standalone compiled CLI with theme assets passed `doctor`;
`git diff --check` passed. The completion audit at the top records outstanding work.

### Auto policy defaults and provider truncation recovery

The end-to-end Auto audit found two defects hidden by parser-only coverage.
The runtime settings defaulted to Minimal while the policy resolver defaulted to
Auto, allowing implicit profile selection to disagree across layers. The policy
resolver now defaults to Minimal too, with a regression proving omitted profiles
do not install autonomous follow-up hooks even if continuation is configured.

More significantly, follow-up dispatch always reported `stopReason: "stop"`,
discarding the provider's actual length-stop reason. Dispatch now forwards the
completed turn's reason. Two new real CLI/provider scenarios verify the difference:
Auto with configured continuation sends one length-recovery nudge and makes a
second request; Minimal makes one request. The check verifies the recovery cause
and excludes provider retries. Both unchanged fixtures fail independent graders,
so continuation is not confused with task success.

The scripted smoke suite now has nine expected outcomes (three positive tasks
and six negative controls). Its guide and assertions reflect that scope. The
full modernization goal remains active; this verifies runtime behavior with a
scripted provider rather than live-model autonomous task quality.

Auto-pass validation: final `bun run ci` passed (1,772 Bun tests plus 71 EoH
checks, 1,843 total). Public `eval:smoke` matched all nine expected outcomes;
report `/tmp/logician-harness-smoke-mPwrZx/smoke-report.json`. The compiled CLI
with theme assets passed `doctor`; `git diff --check` passed.

### Auto changes at submitted-turn boundaries

The settings-boundary audit confirms that changing execution profile during a
pending provider response preserves the current run's starting policy. Its next
provider iteration does not unexpectedly acquire or lose autonomous follow-ups.
The next submitted turn uses the newly selected profile. New public AgentSession
regressions gate inference, change configuration while it waits, then verify the
number of truncation-recovery calls across two submitted turns in both directions.
No runtime policy change was required for this invariant. Auto status text and
the terminal guide now say “next submitted turn” to remove ambiguity with inner
provider iterations. The broader goal remains active.

Auto-boundary validation: full `bun run ci` passed (1,774 Bun tests plus 71 EoH
checks, 1,845 total), including all nine real CLI scripted scenarios. The
standalone compiled CLI with theme assets passed `doctor`;
`git diff --check` passed.

### Conversation-owned workspace checkpoints

The documentation/path audit exposed a process-wide file checkpoint stack even
though conversation checkpoints were already session-owned. Interleaved sessions
could rewind the other session's most recent files or clear its entire stack.
`FileCheckpoints` is now an owned instance on `ConversationState`; session hook
composition passes that exact owner into before/after tool capture. Standalone
hook users can provide an owner explicitly. The global stack and free-function
entry points were removed, and existing checkpoint tests use an explicit owner.

A public AgentSession regression executes real file-writing tools in two
interleaved sessions, rewinds each independently, then clears one and verifies
the other's remaining file checkpoint still restores correctly. Existing Git,
creation/deletion, and checkpoint-limit tests still run. File restore semantics
are otherwise unchanged: only recorded paths are restored, and later external
edits to a recorded path can be overwritten. Frames remain in memory.

The README now names the actual package layout; recovery documentation references
current execution/contracts/persistence/compaction files and describes ownership
and restore limits accurately. Synchronous Git capture remains a responsiveness
audit item. The full modernization goal stays active.

Checkpoint-ownership validation: full `bun run ci` passed (1,775 Bun tests plus
71 EoH checks, 1,846 total), including all nine scripted CLI scenarios. The
standalone compiled CLI with theme assets passed `doctor`;
`git diff --check` passed.

### Bounded byte-exact file checkpoint capture

The next checkpoint audit found that all read errors were recorded as “missing,”
which could create an incorrect deletion entry. Capture now distinguishes an
observed ENOENT from other failures, skips non-regular paths, checks size before
reading, and reads through a nonblocking/no-follow descriptor with a strict
size-based cap. Concurrent growth causes the capture to be skipped rather than
reading unbounded data. Snapshot values are Buffers, preserving non-UTF8 bytes;
Git blob reads preserve bytes too and exclude symlink/gitlink entries.

Regular-file restoration skips a replacement symlink or special file, preventing
that path from redirecting a write into another file. Tests cover binary restore
through direct and Git capture, broken links, replacement-link target preservation,
and a real named pipe tested in a bounded subprocess. Existing creation/deletion,
size, and session-ownership regressions remain in the suite. This is best-effort
checkpointing rather than transactional workspace rollback; synchronous Git work
and full provider recovery evaluation remain audit items. The goal stays active.

Checkpoint-byte validation: full `bun run ci` passed (1,779 Bun tests plus 71 EoH
checks, 1,850 total), including all nine scripted CLI scenarios. The standalone
compiled CLI with theme assets passed `doctor`; `git diff --check` passed.

### Asynchronous Git checkpoint capture

Git snapshot, diff, and blob subprocesses now live in the focused
`persistence/checkpoints/git.ts` module. They execute asynchronously with output
limits, a 15-second per-command timeout, and cancellation propagated from tool
hooks. POSIX cancellation kills the process group. Before/after hooks await the
capture, preserving the checkpoint ordering while allowing terminal timers and
input to run. Each snapshot uses a private temporary directory for its index;
cleanup removes the index and any remaining lock file.

Asynchrony required an additional ownership invariant: snapshot tokens are bound
to their originating owner/frame. A capture that finishes after frame replacement
is discarded, and stale or foreign tokens cannot populate a new frame. After
asynchronous blob reads, capture rechecks the current frame and the first-write
rule. The direct byte capture and rewind interfaces retain their bounded behavior.

A controlled Git process waits for an event-loop timer before completing; its
regression verifies timer progress and cancellation. Real Git regressions continue
to cover changed paths and binary restoration. Additional tests reject tokens
from a cleared frame and another owner. This proves the subprocess path does not
block the event loop; it does not claim faster Git work or live-agent latency.
The broader improvement goal remains active.

Async-checkpoint validation: full `bun run ci` passed (1,781 Bun tests plus 71 EoH
checks, 1,852 total), including all nine scripted real CLI scenarios. The
standalone compiled CLI with theme assets passed `doctor`;
`git diff --check` passed.

### Full HTTP-provider goal recovery sequence

A new isolated integration regression exercises public runtime interfaces and
the configured HTTP provider adapter without replacing backend/session internals.
A scripted endpoint returns a real tool call that writes the first fixture,
then an unmet evaluator finding. The next provider request blocks; runtime
cancellation disconnects that request and pauses the goal after two attempts.
A fresh runtime restores the same session's disk checkpoint paused, resumes the
original objective, reads the first artifact, and writes the second one.

The endpoint verifies that resumed instructions contain the historical checkpoint
and that final evaluation receives the exact canonical tool-result records,
including IDs and contents. Parent-process checks independently read both fixture
files and the saved goal: achieved, original objective intact, three attempts.
The child receives an isolated HOME and environment without user API credentials;
all inference goes to the loopback server. Existing nine CLI smoke scenarios
remain unchanged. This closes the scripted full-provider recovery gap, while
live evaluator calibration and sustained-duration reliability remain unproven.
The overall modernization goal stays active.

HTTP-recovery validation: `bun run ci` passed (1,782 Bun tests plus 71 EoH checks,
1,853 total). After strengthening the disconnect and on-disk-state assertions,
the integration test and runtime typecheck passed again. `git diff --check` passed.
No production runtime code changed in this pass.

### Request-preserving context checkpoints

The context-reset audit found two sources of objective drift: only the first
2,000 request characters were retained, and later resets could select a generated
checkpoint message as their objective. Proactive hooks now anchor the latest
substantive submitted request before compaction can discard it. Ordinary
compaction retains that full request when omitted; a structured reset keeps the
request, including images, separate from its generated handoff. Generated
handoffs and bare continuation nudges are excluded from objective selection.

The generated summary limits task counts/fields, prioritizes unfinished tasks,
reports omissions, and preserves recent tool names/IDs, exit/status/error metadata,
and head/tail evidence excerpts. It labels historical data as requiring workspace
revalidation. Retaining the complete request sets a minimum context footprint;
this does not promise a fixed total size for arbitrarily large user requests or
lossless preservation of every earlier conversation detail.

Pure regressions cover repeated reset, requests beyond 2,000 characters, images,
bounded task summaries, failure metadata, and tail diagnostics. A real hook test
forces a compactor to omit the request, then triggers repeated-compaction recovery,
proving that both paths retain it. These are deterministic harness checks rather
than a live-model quality score. The broader goal remains active.

Context-checkpoint validation: full `bun run ci` passed (1,786 Bun tests plus
71 EoH checks, 1,857 total), including all nine CLI smoke scenarios and HTTP goal
recovery. The standalone compiled CLI with theme assets passed `doctor`;
`git diff --check` passed.

### Queued user constraints survive run-context recovery

The follow-up audit found that structured resets could retain the starting
request while dropping later queue-delivered constraints. Session steering and
follow-up injection now marks each delivered input with a stable provenance ID.
Proactive compaction collects only inputs after this run's anchored request and
preserves them across ordinary compaction and structured reset. Generated history
precedes these verbatim inputs, keeping later corrections in delivery order.
Different deliveries with identical text remain distinct, so A/B/A corrections
retain their final precedence; repeated recovery does not duplicate deliveries.

Regressions cover ordered repeated corrections, repeated reset, ordinary retention,
and real proactive-hook recovery. A prior request's queued constraint is excluded
from a new run's pinned inputs. This concerns current-run compaction recovery;
it does not add crash-durable storage of arbitrary queued-input provenance or
claim lossless retention of all older conversation details. The broader goal
remains active.

Queued-input validation: full `bun run ci` passed (1,787 Bun tests plus 71 EoH
checks, 1,858 total), including all nine CLI smoke scenarios and HTTP goal
recovery. The standalone compiled CLI with theme assets passed `doctor`;
`git diff --check` passed.

### Extracted todo hook policy with preserved host behavior

Todo hook assembly moved from the runtime facade into
`application/services/todo-hooks.ts`. The tracker is initialized before the hook
layer is assembled; previously callbacks captured an unassigned tracker. The
adapter now composes existing startup messages/system-prompt overrides,
post-tool diagnostics/results, tool-choice directives, and explicit stop decisions
instead of replacing those hooks.

Todo completion reminders enter steering and continue in the same run. Read-only
results no longer advance mutation nudges. Eager planning uses the current request
from the hook context rather than stale conversation history. The default tool
factory now passes through `todoEnabled`, so an explicitly disabled tool cannot
become an impossible eager requirement.

Regressions cover preserved host context/diagnostics/stop decisions, read-only
activity, in-run reminder recovery, current-question handling, and disabled tool
registration. Public CLI smoke still matches all nine outcomes. These changes
reduce facade policy code while repairing concrete composition and configuration
behavior; the broader modernization goal remains active.

Todo-policy validation: final `bun run ci` passed (1,792 Bun tests plus 71 EoH
checks, 1,863 total), including the HTTP recovery sequence. Public `eval:smoke`
matched 9/9 outcomes; report `/tmp/logician-harness-smoke-f0OdZb/smoke-report.json`.
The standalone compiled CLI with theme assets passed `doctor`;
`git diff --check` passed.

## Sandbox socket and process exposure; live Memoriam tool exposure

A direct Bubblewrap probe of the unmodified argument list (Bubblewrap 0.13.1,
Linux) showed that a read-only bind does not stop `connect()` on Unix sockets:
both isolated profiles reached the host D-Bus session bus, and `code` could
signal host processes through its shared PID namespace. Read-only writes and
loopback TCP were already blocked. `code` now unshares the PID namespace and both
profiles mount a private `/run`, re-exposing only an existing NixOS system
profile. Real-Bubblewrap regressions failed before the change.

Unix sockets stored elsewhere on the readable host filesystem stay reachable;
hiding them requires hiding host paths such as the home directory, which is a
policy change that was not made. Host reads remain allowed as documented.

Disabling Memoriam live left `retain` advertised, enabling it live never added
the tool, and memories were attributed to the startup session after a
conversation switch. The Memoriam toggle now updates tool exposure through the
same refresh path as other tool toggles, and `retain` reads the current session
per call. Caller-supplied tool sets are unchanged. The settings audit also
confirmed that view defaults for temperature and output tokens match the schema
and that Memoriam and Legroom provider hooks check the live flag.

## Settings application and sandbox capability audit

Tracing each runtime toggle through the settings gateway, `cfg://`, and delegation
found three defects, each with a regression that failed before its fix. Delegated
configurations dropped `rtkProxyEnabled`, the tool cache limits, and
`streamOptions`, so subagent commands bypassed RTK rewriting despite its "all
bash commands" contract. `maxTokens`, `maxIterations`, and `maxParallelAgents`
accepted fractions outside the TUI; `maxParallelAgents` then silently fell back to
its default. `cfg://` refused session writes to `legroom.mode` and `memoriam.mode`
although both now apply live, and reported unset keys as session overrides because
the live view projects its own default.

The audit also confirmed three non-defects. Device calls through `write` are
authorized against the target tool, so `acceptEdits` does not auto-approve
the `sandbox` tool. The sandbox profile is held per `ToolRouter`, which replaces the
module-level default tool. Live toggles reach subagents because delegation reads
the current configuration when each child starts.

Every schema key has at least one source reader. That is a name-level check and
does not establish each key's behavior.

## Autoresearch leaves the default TUI (2026-12-11)

Added `@logician/log-runtime/optional/autoresearch` with extension-owned state,
three experiment tools, `/autoresearch`, and agent lifecycle subscriptions.
Native command results can now explicitly request prompt submission; the TUI
preserves kickoff submission, ordinary command output, and error reporting.
The default TUI no longer constructs/reloads an experiment session, injects
research tools, owns turn hooks, or registers the research widget, dashboard,
or Ctrl+A research shortcut. Removed both unused specialized UI modules and
the TUI's direct autoresearch dependency. Optional `/autoresearch export`
retains the standalone HTML dashboard path.

Experiment execution now accepts caller cancellation and a session lifetime
signal. Cancellation/shutdown kills the benchmark process group, escalates
after one second, and returns an explicit cancelled result. Checks execution
receives the same signal; process startup errors reject rather than leaving
execution unresolved. Git operations, hooks, and export retain existing own
deadlines and are not claimed to be synchronously drained by extension unload.

Regressions cover explicit kickoff versus notice/error results, absence from
the default command catalog, optional init/run/log with a real private Git
commit and disk restore, TERM-resistant benchmark cancellation by both caller
and owner shutdown, and checks cancellation with verified dead child PIDs.
A transitive workspace import test proves the default TUI does not load the
autoresearch engine. Added the package's 30 Node tests to the root CI command.
Full CI passes; log:
`/home/seman/.cache/logician-validation/autoresearch-cutover-ci.log`.
This completes default-activation extraction, not independent packaging or a
live task-quality comparison. Optional implementations remain in the runtime
workspace; the broader modernization evidence audit remains active.

## Heuristic evolution becomes optional; remove the coordinator wrapper (2026-12-11)

Added `@logician/log-runtime/optional/eoh` with an explicit endpoint/model factory
and extension-owned controllers per workspace. `/eoh` is no longer a built-in
coding command or runtime facade. Unload closes admission, requests engine stop,
invalidates pending preparation, and suppresses late progress/application.
Progress callbacks also check engine identity and run ID to reject stale events
after stop/reset/replacement. In-flight evaluation/inference retains existing
engine deadlines/stop checks; extension unload is not an awaited process drain.

Removing EoH left AgentCoordinator as a forwarding wrapper, so it was removed.
AgentRuntime now composes SubagentCoordinator directly. This also exposed a
pre-existing no-op tool-publication callback: discovered spawn tools never
entered the runtime router. The callback now registers tools through the router's
existing publication path. A regression verifies both spawn tools in the
provider registry after discovery.

Optional EoH activation, command absence from defaults, and unload admission
checks pass. The import-graph regression now covers EoH alongside memory,
retrieval, and advanced reasoning. Full CI passes; log:
`/home/seman/.cache/logician-validation/optional-eoh-ci.log`.
Autoresearch's TUI session, tools, dashboard, and lifecycle wiring remain to be
extracted. Optional implementations still ship in the runtime workspace package.

## Remove the built-in pre-turn reasoning pass (2026-12-11)

Removed reasoner state and algorithm imports from AgentCoordinator, the hidden
pre-turn inference/advisory stage from SessionRunner, and its unused backend
and coordinator dependencies. Removed runtime reasoner configuration/status,
`/reasoner`, the selector and handlers, and its footer widget. Model-native
thinking and sampling controls remain separate. Advanced algorithms now activate
through the optional explicit `reason` tool.

Old `reasoner`, `reasonerConfig`, and `LOGICIAN_REASONER` values produce extension
migration guidance without activating inference. A direct environment-layer
check confirmed unchanged coding configuration, no applied override, and one
warning for `LOGICIAN_REASONER=tot`. Updated configuration/plugin docs and the
README to reflect explicit activation.

The direct-turn regression verifies that prompts reach the session without an
extra backend generation. The import-graph regression now includes advanced
reasoning alongside memory and retrieval. Removed obsolete reasoner-widget
tests and its standalone debug script, replacing them with the absent-widget
contract; optional-tool cancellation/provider tests remain. Full CI passes; log:
`/home/seman/.cache/logician-validation/reasoning-cutover-ci.log`.
Research/autoresearch/EoH ownership still needs extraction. This is not a new
live-model quality or state-of-the-art performance result.

## Explicit advanced-reasoning extension (2026-12-11)

Added `@logician/log-runtime/optional/reasoning` with a
`createReasoningExtension` factory. It registers one `reason` tool using an
explicit backend, configured default strategy, and optional strategy settings.
No inference runs at activation. Calls validate their query/strategy before
inference and return the reasoning trace as advisory tool output. This path
does not inject analysis into the coding system prompt. Backend/model selection
and strategy token usage belong to the extension; they do not inherit session
model switching or core generation-token accounting.

Native extension tools now receive the execution AbortSignal, and their
read-only classification is preserved by the adapter. A native-loader adapter
test covers signal propagation/classification. Scripted HTTP tests exercise
the actual provider adapter, no-inference invalid inputs, selected-strategy
results, pre-cancellation, and cancellation after streamed text is observed.
The active-request cancellation regression passes after correcting its initial
test assertion ordering (which had waited for rejection before issuing abort).

Full CI passes; log:
`/home/seman/.cache/logician-validation/optional-reasoning-ci.log`.
The built-in pre-turn reasoner and controls still require removal. This proves
the optional explicit-tool path, not completion of reasoning extraction or an
improvement in live task quality.

## Memory ownership leaves the coding application (2026-12-11)

Removed the Memoriam gateway, public memory facade, cleanup callbacks, resource
contexts, and memory-session rename/cleanup from AgentRuntime and the TUI.
Removed the built-in memory toggle from runtime settings, cfg writes, schema,
and overlay, plus the memory footer widget and startup status fields. The memory
extension now owns worker activation, tools, and administration commands.
Conversation deletion/rename no longer implicitly changes memory storage.

The legacy `memoriam` config block is not forwarded, validated as live settings,
or activated. It produces one actionable extension-migration warning. The plugin
and configuration guides describe moving worker options into the extension;
stored databases are preserved. No compatibility facade or inactive core memory
worker remains. The SDK resource handler is still explicitly available to hosts.

An import-graph regression walks runtime relative imports from AgentRuntime and
verifies that neither memory nor document retrieval is reachable. Updated settings,
footer, runtime, and configuration regressions cover the new ownership. Full CI
passes, including real CLI smoke and real-PTY checks; log:
`/home/seman/.cache/logician-validation/memory-ownership-final-ci.log`.
Memory and RAG activation are optional; their implementation still ships in the
runtime package. Advanced reasoning and research extraction remain open.

## Memory administration commands move into the extension (2026-12-11)

Moved `/memory` and `/obs` from the TUI's built-in handler registry into the
optional memory extension. Their command handlers now depend on the gateway
and command context, with plain output rather than a TUI theme dependency.
Removed their built-in catalog definitions and 238 lines from TUI handlers.
The extension registers both commands along with its three tools. A real local
Memoriam worker successfully listed the previously persisted marker through
the optional `/memory list` handler.

The migration exposed stale native-command context: commands used the extension
startup session even after conversation changes. Command invocation now accepts
an explicit context, and AgentRuntime supplies the active conversation ID and
workspace. A native-loader regression checks two invocation contexts and verifies
that startup defaults are unchanged. Help regressions now exercise built-in
thinking/theme commands rather than relying on an optional memory command.

Full CI passes; log:
`/home/seman/.cache/logician-validation/memory-command-extraction-final-ci.log`.
Real-PTY command help also passed separately. Legacy runtime settings/status,
session metadata maintenance, and gateway ownership remain to be removed.

## Remove automatic memory payload injection (2026-12-11)

Removed the Memoriam hook layer from runtime composition and removed its
provider-payload transformation, context cache, revision counter, and mutation
invalidation calls from MemoriamGateway. Explicit extension retrieval continues
to use the gateway's storage/retrieval operations. Enabling legacy memory
administration no longer injects retrieved text into every provider request.
Removed four obsolete automatic-injection/cache tests; Legroom cache tests and
the optional memory tests remain. Updated settings and plugin guidance to match.

Full CI passes, including real CLI smoke and PTY regressions; log:
`/home/seman/.cache/logician-validation/explicit-memory-context-ci.log`.
Legacy application commands, settings, and worker ownership still remain to be
extracted. The explicit-tool extension was verified with a real worker in the
earlier entry; this pass makes no new live-model quality claim.

## Remove memory registration from coding tools (2026-12-11)

Removed gateway injection and `retain` construction from the default tool factory
and ToolRouter. ToolRouter no longer owns a Memoriam gateway or a memory toggle;
legacy runtime memory toggles no longer rebuild coding tools. Caller-provided
tools remain supported, including an explicit `retain` implementation. Removed
the memory URL handler from the default resource router and its URL guidance
from the default prompt; SDK hosts may still register the handler explicitly.

The old router-toggle regressions were replaced with the new ownership contract:
no memory tools in defaults, and caller tools remain caller-owned. Focused
runtime/configuration/extension tests and workspace typecheck pass. The real CLI
smoke matches 10/10 expected outcomes; report:
`/home/seman/.cache/logician-validation/prompt-simplification-tmp/logician-harness-smoke-HTey2I/smoke-report.json`.
This pass does not claim a new full-CI run. The application-level legacy memory
commands, settings, payload hook, and gateway lifecycle remain to be removed.

## Explicit memory extension and real-worker validation (2026-12-11)

Added `@logician/log-runtime/optional/memory`, with a configurable
`createMemoryExtension` factory and extension-owned lazy worker lifetime.
`retain` stores durable facts using the calling session ID; `recall` retrieves
explicit queries with a 4,000-token budget; `memory_get` retrieves complete
records referenced by recall. Unload closes the worker. The extension does not
register automatic context-injection hooks. Invalid input returns tool errors
without worker startup; the shared retain implementation now marks invalid
input as an error too. Native extension schema typing now accepts JSON Schema
required-property arrays.

Validation: input/startup and session-routing regressions pass. A real local
Memoriam Python worker stored a marker fact, recalled it, then a fresh worker
recalled the persisted fact and fetched its full record. The isolated database
is `/home/seman/.cache/logician-validation/memory-extension/memories.db`.
Full CI passes; log:
`/home/seman/.cache/logician-validation/optional-memory-ci.log`.

The legacy runtime memory integration remains and must still be removed or
migrated; the guide directs extension users to disable that integration to
avoid duplicate ownership. This entry proves an optional activation path and
real storage/retrieval, not completion of the memory extraction or model quality.

## Document retrieval becomes an optional extension (2026-12-11)

The user selected a small coding workflow with research, memory, and advanced
reasoning behind optional extensions. The first extraction removes RAG tools
and the RAG URL handler from coding defaults and removes RAG instructions from
the default prompt. Native extension entry
`@logician/log-runtime/optional/rag` registers all four existing document tools;
the SDK URL handler remains available for explicit host registration. The
retrieval engine remains lazy. Loading the extension alone does not download an
embedding model. Installation and migration are documented in the plugin and
internal-resource guides. The README quick start no longer includes memory SDK
configuration as a prerequisite for coding.

The extraction also exposed an extension-wrapper defect: `isError` was dropped
when adapting native extension results. The wrapper now preserves it. An actual
ExtensionRunner load of the entry registered all four tools; execution through
the runtime wrapper returned `isError: true` for missing ingest input, without
loading a model. Two regressions cover absence from defaults and extension
registration/input errors. Full CI passes: 2,212 Bun + 71 EoH tests; log:
`/home/seman/.cache/logician-validation/optional-rag-ci.log`.

This is the first extraction, not completion of the requested optional-feature
architecture. Memory, advanced reasoning, and research ownership still require
migration. The RAG implementation/package is still shipped with the runtime;
this change makes activation optional, not dependency installation.

## Discovery survives between-turn registry refresh (2026-12-11)

Added a real-CLI smoke case that discovers `ast_grep`, executes a structural
query, repairs the fixture, and runs independent tests and scope grading. The
first run failed its schema-publication check despite successful execution:
the between-turn configuration refresh rebuilt the registry and discarded
discovery state. A scripted provider knowing arguments in advance had concealed
the missing schema from earlier execution-only coverage.

Registry rebuilds now inherit discovery for identical tool objects only.
Removed and replaced tools do not inherit it. The smoke case verifies initial
schema omission, publication on the request immediately after discovery, and
successful discovery and AST execution. It passed after the fix; the full smoke
suite now matches 10/10 expected outcomes (four positives, six controls).
Report:
`/home/seman/.cache/logician-validation/prompt-simplification-tmp/logician-harness-smoke-pJgluW/smoke-report.json`.
Full `bun run ci` passes; log:
`/home/seman/.cache/logician-validation/discovery-refresh-ci.log`.
This establishes the scripted provider handoff, not live-model discovery quality.

## Discover specialized built-in tools on demand (2026-12-11)

AST editing/search, graph analysis, and the four kernel-evaluation tools now use
the existing deferred-schema discovery path. Everyday tools remain immediately
advertised. Specialized execution targets remain registered; `search_tools`
promotes their schemas, and explicit `deferred: false` still overrides the
default. The system prompt names the discoverable capability families.

A default ToolRouter without optional managers advertised 13 schemas / 17,717
serialized UTF-8 bytes, compared with 16 / 22,045 when the three present
specialized tools were made eager as before (19.6% fewer bytes). This comparison
omits kernel tools because that router had no kernel manager; it is not a token
count, latency measurement, or live quality score.

Validation: 39 registry/router tests pass, including schema promotion for all
seven specialized names and preservation of explicit eager registration.
Workspace typecheck and `git diff --check` pass. Real CLI scripted smoke: 9/9
expected outcomes, report:
`/home/seman/.cache/logician-validation/prompt-simplification-tmp/logician-harness-smoke-hfL5Qo/smoke-report.json`.
The local model endpoint still refuses connection, so task-level discovery
quality remains unverified.

## Compact terminal startup (2026-12-11)

Replaced the decorative two-column startup card with a deterministic five-line
summary at ordinary terminal widths. Retained active agent/model, workspace,
theme, input shortcuts, integration counts and state, skill names, and hook
messages. Hook and MCP errors now wrap below the summary rather than being
clipped to a narrow card column. Removed the gradient, ASCII mark, card geometry,
and randomized tips from the formatter.

Validation: compactness/determinism and notice/hook-retention tests pass, along
with real-PTY startup, settings, and command-help checks. Workspace typecheck,
scoped Biome, and full `bun run ci` pass. Full log:
`/home/seman/.cache/logician-validation/compact-startup-ci.log`.
No live-model performance claim follows from this display change.

## Command help uses existing catalog details (2026-12-11)

`/help <command>` now renders exact command usage, subcommands, and examples
from the live catalog, without executing its handler. Category queries such as
`/help session` retain grouped browsing; an explicit slash (`/help /session`)
selects the command when its name also names a category. General help describes
both forms. No commands or catalog metadata were removed.

Validation: 25 runtime/TUI command tests pass, including exact lookup,
case/whitespace normalization, category disambiguation, missing-topic feedback,
and the absence of handler side effects. A real-PTY regression submits
`/help /memory` through the actual TUI and verifies visible subcommands and
examples. Runtime typecheck, scoped Biome, `git diff --check`, and documentation
source-path checks pass (76 references, 30 pages, 908 source files). This change
has focused validation; the full CI result below predates it.

## Default prompt simplification (2026-12-11)

Simplified the identity, engineering, and delivery modules. Removed repeated
completion directives, ornamental personality and formatting instructions, and
the prohibition on reproducing user-reported failures. The prompt now explicitly
permits reproduction and verification, preserves compatibility when required by
the requested contract, and asks for a concise result with observed verification
and limitations. Workflow, tool schemas, resource routing, permissions, and
instruction-authority guidance remain in their existing modules.

Validation: all 22 context tests pass, including standalone binary prompt
bundling, capability-specific guidance, and default/modular prompt equivalence.
`git diff --check` passes. These checks establish prompt integration, not improved
model behavior. No live comparison or state-of-the-art performance claim is made
for this prompt change; live task and continuation calibration remain open.

The subsequent prompt-builder audit reproduced replacement-string expansion
(`$&`, `$$`, and prefix/suffix substitutions) and recursive placeholder expansion
inside inserted values. Template replacement now runs once and inserts literal
values. Default and selectively composed prompts share this implementation,
removing the duplicate assembly branch. The regression failed before the fix;
all 23 context tests now pass. Runtime typecheck, scoped Biome checks, and
`git diff --check` pass. The real CLI scripted smoke matched all 9 expected
outcomes; report:
`/home/seman/.cache/logician-validation/prompt-simplification-tmp/logician-harness-smoke-RkskZl/smoke-report.json`.
The local model endpoint refused connection during this audit, so live prompt
quality remains unverified.
Full `bun run ci` also passes: 2,204 Bun tests and 71 EoH tests, zero
failures, with static and documentation gates. Log:
`/home/seman/.cache/logician-validation/prompt-simplification-ci.log`.

## run_code composition bridge; evaluation provenance and scope hygiene

The runtime gained a second code-composition surface alongside `eval`. The
`run_code` tool (`packages/log-runtime/src/tools/run-code.ts`, commit 4a591b7c)
runs model-written JavaScript in a QuickJS/WASM sandbox — one worker thread per
execution, vendored as `@logician/log-codemode` — where the only capability is
calling registered tools. Nested calls go through the same context path as
top-level calls, carrying the same permissions, hooks, and budgets; intermediate
results stay inside the script and never enter model context. Scripts have no
filesystem, network, or Node access of their own. A 120-second deadline bounds
each run with 30 seconds of teardown room, and returned output falls back to a
40,000-character cap when the pipeline passes no budget. `store(key, value)` and
`load(key)` persist small values across runs of the tool; everything else is
stateless. The description lists callable tools and is rebuilt lazily from the
current list. Scripts may never call `run_code`, `eval`, `workpool`,
`completion`, or `wait`, keeping kernel-owned surfaces and the persistent-kernel
composition path mutually exclusive. The router supplies the live tool list, and
the tool registers only when that wiring exists, so contexts without nested-call
support never see it.

The division with `eval` is deliberate. `eval` keeps a persistent host-execution
kernel whose state survives across calls, for iterative workflows and Python
computation; `run_code` is an isolated one-shot fan-out surface — read many
files, filter before results reach context, aggregate, return the conclusion in
one round trip. Both route nested calls through the same authorization path.

The evaluation harness now records per-trial provenance: execution profile,
model, fixture and grader digests, and workspace before/after hashes, making
paired Auto-vs-Minimal comparisons auditable (commit e8f3f4e6). Scope
measurement also excludes tool-infrastructure artifacts. A live Minimal run had
failed a `diff_scope` grader on `graphician.db`, the code-graph database written
by the built-in graphician tool when the agent invoked it — harness output, not
agent task work. It joins `.git`, `.logician`, and `node_modules` in the excluded
set, with an integrity regression test.

Live evidence (2026-12-11, local endpoint `127.0.0.1:8080`, model
`default-model`, three tasks with three trials each per arm, reports under
`outputs/agent-eval-live-baseline*.json`): Auto passed 9/9 (median 59 s, mean
8.2 tool calls, mean 41.3k context tokens); Minimal passed 8/9 (median 47 s,
mean 8.0 tool calls, mean 35.2k context tokens). The single Minimal failure was
the `graphician.db` scope leak described above — environmental, not an agent
error. A one-trial live smoke passed (25.3 s median).

Limits: three tasks on one model is a paired sanity comparison, not a
state-of-the-art task-performance claim. Continuation was disabled in both arms,
so this says nothing about Auto continuation calibration; goal-evaluator
calibration remains unrun against the live endpoint. The reports are local
artifacts outside Git and may not exist on another machine.

## Help includes optional commands (2026-12-11)

The TUI now supplies its live slash-command catalog to built-in help. Previously,
help captured only the initial built-ins, omitting subsequently registered
extension and prompt commands. Both grouped listings and exact command help
preserve contributed usage strings. A regression checks late additions, removal,
usage rendering, and that help does not execute the optional workflow.

Full CI passes: 2,224 Bun, 71 EoH, and 30 autoresearch tests (2,325 total).
The real-terminal startup and command-help regressions also pass. Log:
`/home/seman/.cache/logician-validation/live-command-help-ci.log`.
This verifies command discovery behavior, not live-model task quality.

## Project activation of optional workflows (2026-12-11)

A fresh project outside the checkout now exercises the actual ExtensionRegistry
and native module loader with memory, retrieval, heuristic evolution, and
autoresearch entry files. The test verifies their ten contributed tools and
four commands, plus a local evolution status query. An untrusted registry over
the same directory registers nothing. No inference endpoint, embedding download,
or memory worker is needed for this activation check; feature execution is
covered separately. Advanced reasoning is not included in this combined fixture.

The extension guide now explains import resolution for every optional entry and
lists source paths for checkout users. Independent published packages remain
unprovided. Full CI passes: 2,225 Bun, 71 EoH, and 30 autoresearch tests (2,326
total). Log: `/home/seman/.cache/logician-validation/optional-extension-loading-ci.log`.

## Reload refreshes optional command contributions (2026-12-11)

ExtensionRegistry.reload now waits for native loading before reporting completion.
The TUI reconciles extension and prompt commands when the runtime's reload
completion event arrives: removed entries disappear, metadata refreshes, and
built-ins retain precedence on collisions. Prompt entries carry explicit source
attribution so refresh can remove them without removing built-ins or skill entries.

Tests cover a delayed native module added after initialization, removal on the
next reload, refreshed contribution metadata, collision precedence, and removal
of all contributions. This does not verify cache invalidation for edited native
modules. The first CI run exposed a startup test double without setCommands;
that double now implements the exercised popup interface, and all seven startup
lifecycle tests pass. Final full CI: 2,227 Bun, 71 EoH, and 30 autoresearch tests
(2,328 total), zero failures. Logs: `extension-reload-ci.log` and
`extension-reload-ci-final.log` under `/home/seman/.cache/logician-validation/`.

## Remove duplicated tool instructions from the default prompt (2026-12-11)

The generic tools section now covers schema discovery and the injected MCP
workflow only. Archive/SQLite syntax, pagination, and overwrite rules already
live in the read/write schemas, which remain unchanged. Removed a Logician-only
centralized-logger requirement from the generic critical policy; it could
incorrectly constrain programs the agent writes for other projects. Verification,
user-work preservation, instruction authority, and cancellation policies remain.

The two edited sections decreased from 380 to 136 whitespace-delimited words
(244 fewer). This is a source-text measurement, not token or latency evidence.
All eight prompt tests pass. The real CLI scripted smoke matches 10/10 expected
outcomes (four positives, six controls). Report:
`/home/seman/.cache/logician-validation/prompt-simplification-tmp/logician-harness-smoke-O4Y7ZB/smoke-report.json`.
Log: `/home/seman/.cache/logician-validation/lean-tool-prompt-smoke.log`.
No live-model quality claim is made: a bounded endpoint check refused connection.

## Isolate optional extension activation and cleanup failures (2026-12-11)

Native factories are now awaited. If activation throws or rejects, the loader
invokes its synchronous cleanup and removes its tools, commands, lifecycle
handlers, and shared-channel subscriptions even when that cleanup throws.
Each activation has a unique ownership token so two same-named extension files
cannot remove one another's registrations. Shared-channel subscriptions are
tracked through an activation-owned facade over the shared bus.

Destroy drains all registered cleanup callbacks, clears runtime registrations
and bus listeners, then reports aggregated failures. Draining the callback list
first makes repeated destroy idempotent after an error. This does not await
extension background operations or establish cancellation of arbitrary external
resources. Tests use real temporary native modules for asynchronous activation
failure, throwing cleanup, same-name isolation, subscription rollback, and
continued cleanup of subsequent extensions.

All six focused activation/context tests pass. Full CI passes: 2,229 Bun,
71 EoH, and 30 autoresearch tests (2,330 total), zero failures. Log:
`/home/seman/.cache/logician-validation/extension-failure-isolation-ci.log`.

## CLI help without interactive initialization (2026-12-11)

Top-level --help/-h/help and --version now return before virtual-environment,
trust, model, or TUI initialization. Exec and doctor expose focused help through
--help/-h; help exec and help doctor work too. Exec's existing -- delimiter still
belongs to its prompt parser. Version reads the TUI package metadata rather than
a separate string. The README now describes optional memory/retrieval consistently
and documents the CLI help entry points.

Six real CLI subprocess checks from outside a project pass, with zero stderr and
successful exit status. They cover root help, shorthand help, exec help, help exec,
doctor help, and version. Full CI passes: 2,236 Bun, 71 EoH, and 30 autoresearch
(2,337 total). Log: `/home/seman/.cache/logician-validation/cli-help-ci.log`.

## Remove rendering demos from the coding command surface (2026-12-11)

Removed /ask-preview and /spawn-test from the production catalog. Their hard-coded
questionnaire and sample-task prompt handlers are gone, along with preview-only
state in command dependencies, input dispatch, question events, and TUI composition.
Real ask requests, plan approval, /spawn, and spawn_agents continue through their
existing paths. The cancellation regression now checks matching question IDs
without a separate preview mode; batch subagent rendering remains covered directly.

The current extension runner already guards pending activation by generation;
its real-module regression passes alongside this work. All 23 focused command,
cancellation, subagent-transcript, and extension-cleanup tests pass. Full CI passes
with 2,236 Bun, 71 EoH, and 30 autoresearch tests (2,337 total), zero failures.
Log: `/home/seman/.cache/logician-validation/remove-demo-commands-ci.log`.

## Keep connected-tool prompt guidance compact (2026-12-11)

Replaced MCP name/description role inference and repeated tool-name lists with
one bounded discovery policy. The prompt asks the agent to discover relevant
capabilities, inspect schemas, prefer appropriate service context, and preserve
permissions. It no longer guesses that a tool mentioning commands or context is
a repository executor, or imposes a guessed ordering over local tools.

The policy is absent with no MCP tools. For 1 versus 100 connected tools, the
assembled generated prompt differs by only two count characters. Tests retain
project instruction loading separately from generated policy assertions: an
initial assertion included ancestor instructions that named the fixture tools;
it now checks the generated section without weakening instruction loading.

All 24 context tests pass. Real CLI smoke matches 10/10 expected outcomes;
report: `/home/seman/.cache/logician-validation/prompt-simplification-tmp/logician-harness-smoke-3OEyjf/smoke-report.json`.
Final full CI passes: 2,238 Bun, 71 EoH, and 30 autoresearch tests (2,339 total).
Logs: `mcp-guidance-context-tests-final.log`, `mcp-guidance-smoke.log`, and
`mcp-guidance-ci-final.log` under `/home/seman/.cache/logician-validation/`.
No live task-quality or latency improvement is established by these checks.

## Align architecture prose with the optional workflow boundary (2026-12-11)

Audited the overview, package inventory, memory component page, and README
against current runtime composition and package exports. Removed stale ownership
claims for AgentRuntime.memory, AgentCoordinator, default memory URL routing,
and per-request memory injection. Diagrams now distinguish default coding runtime
ownership from explicit extension activation. Package dependencies still include
optional implementations and are documented as such; activation is not claimed
to provide independent distribution.

The memory page now distinguishes SDK eligibility, receipts, and shadow learning
from the optional extension's explicit tools. The README package name matches
@logician/log-tui. All nine runtime/TUI architecture checks pass. Documentation
source paths verify 82 references across 30 pages, and the VitePress production
build renders successfully. Logs: `optional-architecture-checks.log` and
`optional-architecture-docs-build.log` under
`/home/seman/.cache/logician-validation/`. The build retains a bundle-size warning;
this documentation pass does not change runtime performance or model behavior.

## Separate model experiments from coding kernels (2026-12-11)

The default tool factory no longer registers completion and wait or receives the
coding model configuration. The optional completion extension owns their explicit
endpoint/model/chat-template configuration and separate lazy kernels. Coding eval,
workpool, and Python commands remain available. SessionKernels moved into the eval
feature so both hosts share conversation handoff and cancellation without an
extension depending on the application layer. Changing conversations discards
experiment handles; unload closes admission and requests kernel stop. Cleanup is
synchronous and does not await exit; failures publish completion_cleanup_error.

A real loopback-provider/kernel test checks no requests on activation or invalid
input, successful completion and consumption, conversation handle isolation, and
rejection after unload. The coding runtime test checks that changing its selected
model leaves completion/wait absent and makes no experiment request. Standalone
completion factories and their tests remain. All 11 focused completion tests pass;
three session-kernel handoff checks also pass. Full CI: 2,240 Bun, 71 EoH, and
30 autoresearch tests (2,341 total), zero failures. Final log:
`/home/seman/.cache/logician-validation/optional-completion-ci-verified.log`.

The first CI attempt caught the moved source path in the package docs; the next
caught the obsolete default-completion expectation. Both were updated to the new
ownership contract. Extension and kernel guides describe activation/accounting
limits. The reasoning guide also no longer recommends removed pre-turn settings.

## Verify the complete optional workflow boundary (2026-12-11)

Expanded the real project-extension loader fixture to activate all six workflows
together: memory, retrieval, advanced reasoning, heuristic evolution, autoresearch,
and separate model experiments. It asserts all 13 tools and four commands, and
that the same untrusted project activates none. Activation needs neither a model
request nor a memory worker or embedding download. Feature execution continues
to have separate focused tests; this fixture proves registration and trust gating.

The runtime import-graph guard now also excludes autoresearch and the completion,
wait, and completion-program modules, alongside memory, retrieval, reasoning,
and heuristic evolution. The TUI's cross-package autoresearch guard remains.
All 11 focused loader and architecture checks pass. Current real CLI smoke matches
10/10 expected outcomes. Report:
`/home/seman/.cache/logician-validation/prompt-simplification-tmp/logician-harness-smoke-CbMR4J/smoke-report.json`.
Logs: `all-optional-boundary-tests.log` and `all-optional-boundary-smoke.log` under
`/home/seman/.cache/logician-validation/`. Production source is unchanged since
the preceding 2,341-test full CI; this pass changes regression coverage only.

The model endpoint still refuses connections. Live current-source task quality,
continuation/evaluator calibration, and the broader historical modernization
verification remain unproven; passing these architectural checks does not replace
them. Native edited-module reload and independent extension distribution also
remain distinct from activation/removal coverage.

## Reload edited extension entry files (2026-12-11)

A real-loader regression first reproduced stale entry code after /reload:
changing a command from original to updated still returned original. Loading an
entry now uses its content hash as the ESM URL revision and clears the resolved
entry's require cache, which Bun also uses for source loading. A URL revision
alone did not fix the reproduced Bun failure. The same test now verifies edits
and a revert, using a filename with spaces and a # character.

This refreshes the entry file and factory-wrapper configuration; imported helpers
retain normal module caching and need a restart after edits. ESM revisions may
remain cached, so this is not a module-cache memory bound or full dependency-graph
hot reload. The extension guide states those limits.

All nine focused extension tests pass, including failure rollback, state,
invocation context, pending-activation invalidation, and combined optional activation.
Full CI passes: 2,241 Bun, 71 EoH, and 30 autoresearch tests (2,342 total), zero
failures. Logs: `edited-extension-before.log` and `edited-extension-ci.log` under
`/home/seman/.cache/logician-validation/`.

## Preserve retrieval permissions through extension adapters (2026-12-11)

The RAG extension now preserves its underlying tools' read-only classification:
search/list are read-only, ingestion/deletion remain mutating. Memory's recall
and memory_get declare read-only intent, while retain remains mutating. This
metadata reaches the actual runtime Tool through native loading and adaptation.
The permission engine continues to apply explicit deny rules before mode policy;
Ask/Plan can admit read-only retrieval without admitting retention or deletion.

All eight focused memory/retrieval/loading checks pass, including direct factory
metadata and the combined native loader plus runtime adapter. Full CI remains
2,241 Bun, 71 EoH, and 30 autoresearch tests (2,342 total), zero failures. Log:
`/home/seman/.cache/logician-validation/optional-retrieval-policy-ci.log`.

## Cancel optional retrieval before startup and retire blocked memory calls (2026-12-11)

Memory tools now reject pre-aborted calls, close the shared worker generation on
active cancellation, remove abort listeners on settlement, and reject canceled
results. The next valid call may start a new worker. Unload disables the gateway
and rejects retained tool/command references, preventing a removed extension from
restarting its worker. Retain checks cancellation between batch items, and its
standalone readOnly flag now correctly declares mutation.

RAG rejects pre-aborted calls before lazy engine initialization and rejects a
canceled result after execution. Its underlying pipeline does not expose an
interrupt API, so in-flight operations may complete and ingestion is not rolled
back. Memory cancellation also does not roll back completed writes. Canceling
one memory call retires all requests sharing that serial worker; synchronous
close requests termination without awaiting process exit. These limits are in
the extension guide.

All eight focused memory/RAG tests pass. A real blocked SDK fixture verifies
cancellation rejection and a successful request through a fresh generation.
Other cases verify pre-abort and retained references after unload. Full CI passes:
2,244 Bun, 71 EoH, and 30 autoresearch tests (2,345 total), zero failures. Log:
`/home/seman/.cache/logician-validation/optional-memory-cancellation-ci.log`.

## Send optional workflow notifications through runtime events (2026-12-11)

Native extension command and lifecycle contexts now deliver ui.notify through a
host callback. Runtime composition maps that callback to ordinary Extension
notice events, including warning-to-warn severity conversion. The existing TUI
and headless event consumers receive those events without an extension-specific
presentation path. An activation-owned UI facade suppresses notifications after
unload or pending-activation invalidation; captured command handlers retain that
facade instead of using an unrelated invocation UI.

This repairs silent progress notifications from optional controllers such as EoH.
It adds no interactive confirmation/input/selector implementation: those retain
headless defaults. Core integration checks command/hook delivery and suppression
after unload. A real project-extension/runtime-composition fixture checks all
three notice levels. All four focused tests pass. Full CI passes: 2,246 Bun,
71 EoH, and 30 autoresearch tests (2,347 total), zero failures. Log:
`/home/seman/.cache/logician-validation/extension-notices-ci-final.log`.

## Report extension failures without bypassing runtime presentation (2026-12-11)

Factory-load, activation-cleanup, lifecycle-handler, and message-handler failures
now use the extension host's error notification callback. Standalone runners
without a notification host keep stderr diagnostics. Invalid default exports
are reported as activation failures. Synchronous and asynchronous message-handler
errors take the same route, while later callbacks remain runnable. A broken
notification callback falls back to diagnostics rather than aborting remaining
extension loading.

The real project/runtime fixture loads an invalid factory beside a working
extension, triggers failing lifecycle and synchronous/asynchronous message
callbacks, verifies notices and continued command/handler execution, and asserts
no direct console-error writes with a working host. Both notice integration tests
pass; core failure/cleanup tests remain green. Full CI passes: 2,247 Bun, 71 EoH,
and 30 autoresearch tests (2,348 total), zero failures. Log:
`/home/seman/.cache/logician-validation/extension-error-notices-ci.log`.

## Honor the explicit base prompt and refresh sustained runtime evidence (2026-12-11)

The soak initially failed at step 1: its resource helper called standalone bash
without an artifact owner but asserted an artifact ID. The helper now constructs
its bash adapter with an explicit fixture-owned artifact store. Reports include
up to 16 tool failures, with bounded result previews, rather than hiding the cause
behind a generic terminal-state assertion.

The next preflight completed all 120 steps but correctly failed its compaction
coverage gate. Its workspace inherited about 219 KB of ancestor instructions,
causing automatic compaction almost every turn and leaving manual checkpoints
with no savings. Runtime construction also ignored its systemPrompt option. A
real provider-request regression reproduced that omission; AgentRuntime now
honors an explicit base prompt. Omitting it preserves normal prompt/instruction
loading. Plugin, skill, and session additions remain separate. The soak explicitly
records its fixture prompt, avoiding location-dependent ancestor instructions.
The repaired 120-step preflight passes without relaxing compaction assertions.

The subsequent source-pinned mixed run passed 1,000/1,000 turns in 523.821 seconds:

| Observation | Result |
| --- | --- |
| Scripted HTTP requests | 2,000 |
| Disk history restores | Three exact round trips, with provider-confirmed evidence |
| Manual checkpoint compaction | 6,643 / 7,520 / 0 tokens saved |
| Retained large output | 200 MiB foreground + about 125 MiB persistent-shell output |
| Background jobs | 333 |
| Completed task metadata | At most 64 retained; 77 evictions recorded |
| Direct-process cancellation | 25 checks; p95 0.68 ms, maximum 1.13 ms |
| Event-loop lag | p95 0.60 ms, maximum 29.64 ms |
| Sampled descriptors | 17–21 during work; 14 after shutdown |
| Sampled JS heap | 9.8–42.8 MiB |
| Sampled RSS | 117.3–180.0 MiB; 250-turn medians 148.9 → 160.8 → 163.7 → 163.1 MiB |

All resource, tool, recovery, and journal assertions passed. Start/end scoped
fingerprints match across 952 source/manifest files. Source scope excludes native
artifacts, external dependency contents, non-src assets, and symlinks. RSS flattened
late in this finite workload; neither leak freedom nor a universal memory bound
is proved. A forced-GC post-shutdown diagnostic is labeled separately in the report.
Disk use was about 329 MiB, largely verified retained output. Turn latency includes
two fixed 250 ms provider delays and is not live-model performance evidence.
This run uses an explicit fixture prompt and changed artifact ownership, so it
cannot establish an improvement over the older fixture's measurements.

Full CI passes: 2,248 Bun, 71 EoH, and 30 autoresearch tests (2,349 total).
Logs under `/home/seman/.cache/logician-validation/`: `custom-system-prompt-before.log`,
`custom-system-prompt-ci.log`, `simplified-runtime-soak.log`,
`simplified-runtime-soak-preflight.log`, `simplified-runtime-soak-preflight-fixed.log`,
and `simplified-runtime-soak-1000.log`. Final report:
`prompt-simplification-tmp/logician-harness-soak-bDy3H9/soak-report.json` under that
directory; derived summary: `simplified-runtime-soak-summary.json`.

## Refresh repeated goal crash recovery on the simplified source (2026-12-11)

The real HTTP goal recovery integration passed 1,000/1,000 repetitions in 219.59
seconds: 500 orderly interruptions/restores and 500 SIGKILL/fresh-process restores.
Each case checks admitted-attempt persistence, paused restoration, explicit resume,
checkpoint evidence reaching the provider, final filesystem contents, achieved
state with the original objective and attempt count, and upstream disconnect of
the interrupted request. SIGKILL occurs after the admitted attempt is on disk;
this does not test power loss, torn atomic rename, or exactly-once external effects.

The source fingerprint from the preceding 1,000-turn soak, an in-run observation,
and the post-run observation all match:
`17ae7d239ac1ac6218bd2e8609034c3ec2eb02158fdcdf2ef30d193c3452c645`
across 952 selected source/manifest files. External dependencies, native artifacts,
non-src assets, and symlinks are outside that scope. Matching observations do not
prove the absence of transient reverted edits. No source edits were made in this
validation pass.

A fresh real CLI smoke run also matches 10/10 expected outcomes. Its report is
`prompt-simplification-tmp/logician-harness-smoke-gws0dm/smoke-report.json` under
`/home/seman/.cache/logician-validation/`. Logs there:
`simplified-goal-recovery-1000.log` and `simplified-current-smoke.log`; scoped
manifests: `simplified-goal-recovery-source-start.json` (in-run observation) and
`simplified-goal-recovery-source-end.json`. Latest full CI remains 2,349 tests.
The local live-model endpoint still refuses connections. Repetition verifies
these short-fixture invariants, not prolonged goal behavior or evaluator calibration.

## Make real PTY input measurements reproducible from the checkout (2026-12-11)

Moved the previous external PTY probe into portable repository tooling:
`bun run bench:pty-input -- --output <artifact-directory>`. The Python driver uses
repository-relative paths and the actual InputBar/TUI frame pipeline. It fixes
terminal dimensions at 120×40, alternates insert/backspace at 20 ms arrival spacing,
checks input state at each render-end acknowledgement, and excludes 20 warmup
keys before recording 100 keys at each of 0, 600, and 2,500 synthetic turns.

The driver bounds traces at 16 MiB per case, requires acknowledgements within
15 seconds, and gives child shutdown two seconds before SIGKILL. Reports retain
raw samples, traces, Bun/Python/platform metadata, driver/probe hashes, and a scoped
source manifest with matching pre/post fingerprints. Driver/probe hashes cover
the tooling outside the package-source fingerprint. No performance threshold is
used as a correctness gate.

The final observation measured p95 2.1535 / 2.3048 / 2.3218 ms respectively;
all 300 measured keys passed state/render checks. The largest transcript contains
about 16.1 million synthetic content characters. This measures stdin through
render-write acknowledgement, excluding initial transcript rendering and terminal
emulator painting; it is not full application/model latency or a controlled
comparison with the older external probe.

Python Ruff checks and explicit TypeScript Biome checks pass. Full CI passes
unchanged at 2,349 tests. Report:
`/home/seman/.cache/logician-validation/simplified-pty-input-final/pty-input-report.json`.
Logs: `simplified-pty-input-final.log` and `pty-benchmark-command-ci.log` under
`/home/seman/.cache/logician-validation/`. Source fingerprint:
`8a58c98f8595050b114f242a5e29f035071f7c357840e590069ac835268750ab`.

## Reconcile simplification acceptance evidence and live-model availability (2026-12-11)

Audited the current default/optional boundary, loader/UI lifecycle tests, prompt
and startup changes, coding execution/recovery, and PTY measurements against the
selected small-coding-workflow direction. Modernization Status now maps each to
its authoritative check and limits. Historical soak references in the summary
matrix no longer stand in for current-source observations. The major composition
and input-routing modules were checked by responsibility; line count alone does
not justify another facade or arbitrary file split.

Read-only global configuration inspection found a second configured endpoint
origin at 127.0.0.1:8787 for headroom/legroom, in addition to 127.0.0.1:8080.
Bounded model-catalog requests to both failed to connect. Only origin/model
metadata was printed, not credential values. A working base URL/model has been
requested for the remaining live task comparison and evaluator calibration.
These remain unproved, and this audit does not mark the full goal complete.
No runtime source changed; latest full CI remains 2,349 passing tests.

## Close native contribution admission at unload (2026-12-11)

A real native-module regression reproduced retained tool references executing
after destroy and a later activation. The runner now wraps registered tools and
commands with the activation's existing generation/lifetime guard. Stale tool
calls return an error result; stale commands return an unloaded message. Fresh
contributions remain usable. Tool admission also rejects a pre-aborted signal
before extension code runs. Active operations still require feature-owned
cancellation/cleanup; this does not add awaited extension shutdown.

The regression uses an execution counter across old and fresh activation
references, so notification suppression alone cannot satisfy it. All 13 focused
extension, runtime-notice, and project-loader tests pass. The earlier adapter
signal test now expects pre-canceled work to reject rather than enter the tool.

The first full CI attempt caught a missing test-side undefined guard. The next
passed all 2,249 Bun tests but was terminated by SIGTERM before Node suites ran;
its process handle was subsequently absent. A fresh full run with extension test
state isolated under the validation cache completed successfully: 2,249 Bun,
71 EoH, and 30 autoresearch tests (2,350 total). Logs under
`/home/seman/.cache/logician-validation/`: `extension-admission-before.log`,
`native-extension-admission-focused.log`, `native-extension-admission-ci-final.log`,
and `native-extension-admission-ci-complete.log`. The earlier soak/recovery/PTY
measurements retain their recorded source fingerprints; this gate does not
retroactively rerun them after the admission change.

## Live-validation blocker audit (2026-12-11)

After the completed 2,350-test native-admission CI run, re-resolved both global
and project model configuration and made bounded model-catalog requests. Both
still resolve to the same unavailable origins, 127.0.0.1:8080 and 127.0.0.1:8787.
No alternate project endpoint was found. The working base URL/model request is
still pending. No live inference or endpoint provisioning was performed.

The implementation, extension boundary, major composition/input ownership,
architecture prose, scripted reliability, repeated recovery, and reproducible
PTY checks have concrete evidence. Current-source task comparison, representative
live latency/recovery, continuation calibration, and evaluator calibration remain
unproved. The same external prerequisite has persisted across multiple goal
continuations. Further scripted repetition or unrelated code changes cannot
establish those remaining live outcomes. Record the goal as blocked rather than
complete, retaining the full objective and the existing worktree for resumption.

## Apply queued steering before admitting more tools (2026-12-12)

Previously, steering submitted during tool execution waited for the entire
assistant-requested batch to execute. Tool admission now polls the existing
steering hook serially before starting each top-level call. Once input is
captured, remaining unstarted calls receive explicit skipped results. Active
parallel calls and their nested composition finish normally. Preflight hooks and
permission checks still occur before batch execution; this change does not make
them interruptible by queued steering.

Results remain paired and ordered for every assistant call. Steering is recorded
after those results, before the next request, so cancellation or an iteration
limit cannot silently discard captured input. A captured instruction takes
precedence over tool termination, and the next queue message retains one-at-a-time
delivery. Skipped calls do not consume execution evidence or increment the tool
failure counter. Immediate steering cancellation and idle follow-ups keep their
existing mechanisms.

Seven new regression checks cover sequential and bounded parallel execution,
nested composition, cancellation, the iteration limit, termination and a real
loopback HTTP session. The HTTP check uses the public AgentSession queue and real
provider adapter, inspects the next requests, and requires a completed terminal
event and idle session. Disabling the new phase wiring reproduces the failures.
These are deterministic harness checks, not live-model task-quality evidence.

Final full CI passes: 2,259 Bun tests, 71 EoH tests and 30 autoresearch tests
(2,360 total), with package types, lint/formatting, dependency/cycle checks and
documented source paths. Log: `/tmp/logician-steering-ci-final.log`.

## Bound discovery selection and retain default-tool identity (2026-12-12)

Tool search now includes display labels and compact prompt snippets, gives exact
dispatch names priority, and passes the requested limit into ranked selection.
A bounded heap avoids sorting and materializing every result when only a few are
needed. Score accumulation remains proportional to matching postings. Unlimited
search retains full ordering. ToolRouter now projects default visibility once
per tool, preserving identities and discovery across unrelated catalog changes
without mutating caller-owned metadata. The new refresh regression failed before
that fix.

The offline default-catalog profile is reproducible with
`bun run bench:default-tools`; scaled synthetic retrieval remains available with
`bun run bench:tool-discovery`. Three isolated runs per query implementation,
source fingerprints, default schema sizes and scope limitations are recorded in
`docs/design/tool-discovery-measurements.json` and explained in
`docs/design/tool-discovery.md`. This measures lexical retrieval and registry
payloads, not live-model quality or provider-token savings.

Full CI passes with 2,265 Bun, 71 EoH and 30 autoresearch tests (2,366 total),
including workspace type checks, lint/formatting, dependency/cycle gates and
documented source paths. Log: `/tmp/logician-discovery-ci.log`. The broader
improvement goal remains active; these checks do not establish completion of
startup, library organization, context efficiency or real-task quality work.

## Separate tool-library imports and defer idle process storage (2026-12-12)

Default ask/todo assembly now has its own coding-tool module; delegation's default
factory lives with the delegation feature. The old builtin-blocks entry point
remains a compatibility facade. A focused core cancellation export and direct
configuration-contract imports stop tool-library consumers from loading the
whole agent engine through utility, transport and hook-adapter imports.

The static workspace closure of default-tools drops from 263 modules to 121,
including a reduction from 115 core modules to three. Fresh-process import-only
measurements, limitations, source fingerprints and the reproducible
`bun run bench:module-loading` command are documented in
`docs/design/module-loading.md` and `docs/design/module-loading-measurements.json`.
This is a library-import result, not a full TUI startup speedup. The default-tool
catalog and serialized definition sizes remain unchanged in the offline profile.

An isolated subprocess test exposed eager background-task storage as well as hub
storage creation. Both managers now defer directory creation until first use;
ToolRouter reserves its unique hub path in memory. Tests verify no idle process
storage, actual first-use logs and private directory modes, pre-launch validation
and cancellation, explicit background log paths, independent runtime ownership
and shutdown. Five new tests pass. Full CI passes with 2,270 Bun, 71 EoH and 30
autoresearch tests (2,371 total), including types, lint/formatting, dependency/cycle
gates and documented source paths. Log: `/tmp/logician-module-loading-ci.log`.
The broader harness improvement goal remains active.

## Correct grep request semantics and use engine-provided context (2026-12-12)

Grep now preserves prepared ignoreCase, applies case precedence to resource
searches, honors resource skip/context, advertises limit, and validates numeric
and boolean options before resource work. File ranges filter before pagination;
streaming rg stops admitting buffered extra matches at the page limit while
retaining the selected page's following context. Argument/schema handling,
native adaptation, rg process ownership and pure rendering now have separate
modules behind the existing public search entry point. Cached path metadata
replaces per-match stat calls, and context rendering no longer reads/splits
entire source files.

Oversized-file tests exposed a native metadata gap: successful prefix reads were
not included in skippedOversized. A rebuild confirmed the behavior rather than
fixing it. The additive prefixLimited field now identifies partial reads. The
runtime uses streaming rg for explicit oversized files and retries incomplete
native directory results when the requested match budget remains unfilled.
Tests require finding the only match beyond the native prefix in both modes.

The reproducible `bun run bench:grep` fixture verifies 100 matches in a
3,244,200-byte file. Five paired retained samples after warmups show median
native context-search latency of 3.66 → 1.56 ms and multi-path latency of
9.76 → 8.82 ms. Individual samples, scope, source/binding fingerprints and the
updated default-catalog profile are in `docs/design/grep-measurements.json`;
`docs/design/grep-tools.md` documents contracts and remaining limits. These are
local tool measurements, not live agent quality or process-wide memory bounds.

Seven new runtime regressions pass. Full CI passes with 2,277 Bun, 71 EoH and
30 autoresearch tests (2,378 total), including type/lint/formatting, architecture
and documentation gates. All 143 native unit tests also pass after rebuilding
the bindings. Logs: `/tmp/logician-grep-ci.log` and
`/tmp/logician-native-prefix-tests.log`. The broader goal remains active.

## Bound rg records before JSON parsing while retaining long-line previews (2026-12-12)

The rg adapter no longer hands arbitrary-length readline records to JSON.parse.
An incremental preview decoder retains short text/base64 line prefixes, discards
unused submatch arrays and caps reconstructed metadata at 65,536 UTF-16 units.
Paths and line numbers remain intact. A size-checked fast path handles complete
small frames; the streaming path carries UTF-8 and JSON escape state across
chunks. Decode/metadata failures terminate the owned process and return failed
tool results instead of successful empty searches. Page completion stops decoding
buffered records as well as further input.

Seven decoder checks and two real-tool regressions cover the behavior, including
a 12 MiB matching line with a similarly large submatch and a malformed-output
subprocess. The line still returns its labeled truncated preview and following
context. Ordinary-search latency is rechecked with `bun run bench:grep`; results,
source fingerprints and scope are recorded in
`docs/design/grep-json-measurements.json` and `docs/design/grep-json-records.md`.
These bound record reconstruction, not total RSS or external process memory.

Full CI passes with 2,286 Bun, 71 EoH and 30 autoresearch tests (2,387 total), plus
types, lint/formatting, dependency/cycle, architecture and documentation gates.
Log: `/tmp/logician-grep-json-ci.log`. The broader improvement goal remains active.

## Package consolidation (2026-12-12)

Reduced the workspace from ten packages to six by keeping package boundaries for
an embeddable engine, application composition, terminal executable, native build,
heavy retrieval dependencies, and evaluation tooling. Compaction and bitmap
compaction now belong to core's context module; research workflows belong beside
their runtime extensions. No compatibility packages or forwarding barrels remain.

The compaction move removes the surrogate message/provider contracts and the
backend double cast. Canonical core contracts now cross context/provider/session
boundaries directly. Core's only workspace dependency is the native binding.
Autoresearch tool wrappers now live with their workflow, removing a feature/tools
cycle exposed by the existing architecture checks. Dashboard assets and all 101
Node workflow tests moved with the workflows. Root CI retains both Node suites.
The unused root tsconfig.base.json and four package configurations were retired.
Default startup import checks follow feature paths rather than old package names.

Untracked or local files from retired package directories were preserved intact
under /tmp/logician-retired-compaction-6jdyguq6 and
/tmp/logician-retired-workflows-2bng631l. Historical benchmark snapshots above
retain their original package names; they describe the source measured then.

Validation: full `bun run ci` passed after consolidation: workspace type checks,
lint and warning ratchet, formatting, dead-code/dependency checks, documented
source paths, 2,286 Bun tests and 101 Node workflow tests (2,387 total). Focused
core/runtime architecture and optional startup checks also passed (16 tests).
Full CI output: `/tmp/logician-architecture-ci-final.log`.

## Explicit package interfaces and legacy removal (2026-12-12)

Core and runtime no longer export arbitrary source files through wildcard
subpaths. Core's package interface is 18 explicit entries, including focused
configuration, model, cancellation, acceptance, and context-compaction modules.
The root interface owns shared public contracts and the registry. Removed the
unused flattened aliases rather than adding compatibility wrappers. Updated all
workspace consumers, including literal dynamic imports, types and benchmarks.
A workspace contract test checks these consumers against explicit exports.
White-box extension integration tests use explicit relative implementation paths;
they do not cause private helpers to become package entry points.

Removing wildcard entry points made the dead-code checker report previously
hidden source. The unused legacy EohSession, dashboard, session persistence,
compaction helpers, assets and their old JSONL-only types have been retired.
Their 48 tests were removed with that implementation; the active file-based EoH
controller and evolution engine retain their tests. Remaining Node workflow
suites contain 53 tests. Retired files are preserved in
`/tmp/logician-retired-eoh-legacy-0yo3njvl`.

The documented SDK RAG URL handler is a real opt-in interface, so it moved into
`features/rag/protocol.ts` and gained the explicit
`@logician/log-runtime/optional/rag-protocol` export. It retains lazy retrieval
loading and remains absent from default startup. Internal tool execution now
receives its nested batch executor from the batch module, removing the
batch/execution circular module import while preserving recursive tool behavior.
Nine existing nested-accounting and steering tests pass after the change.

Import verification still proves truncation/transport avoid the engine barrel
and default tools avoid compaction, providers, persistence and delegation. A
fresh-process import measurement (15 measured samples after two warmups) found
truncation reaches 3 workspace modules (p50 3.977ms), and default tools reach 126
(p50 34.441ms). These are current observations, not a speedup claim. Raw results:
`/tmp/logician-explicit-exports-imports.json`.

Final verification after legacy removal: `bun run ci` passed with 2,287 Bun tests
and 53 Node workflow tests (2,340 total), all workspace type checks, lint/ratchet,
formatting, dead-code/dependency/cycle checks, architecture contracts, and source
path checks. Log: `/tmp/logician-exports-ci-verified.log`. `git diff --check` also
passed. This supersedes the pre-retirement test count; the 48 removed tests
belonged exclusively to the retired implementation.

## Tool registration lifecycle correctness (2026-12-12)

The in-place registration path previously retained discovery promotion and
cache entries when a different tool replaced an existing name. It also allowed
retired in-flight calls to overwrite results cached by the replacement. The
registry now resets promotion and invalidates only that tool's cache entries on
replacement/removal. Private registration identities fence late cache writes,
including removal followed by reuse of the exact same object. Running calls
retain their original result; they simply cannot update the current cache.
Unchanged object registration preserves discovery/cache state and skips index
reconstruction.

Cache invalidation matches stored tool names exactly rather than using a key
prefix; it cannot accidentally invalidate a similarly prefixed tool. Removal
uses the existing byte-accounting path and does not count as LRU eviction.
Regression coverage exercises replacement schema visibility, cached results,
unchanged registration, old/new execution overlap, object reuse after removal,
exact-name invalidation, unrelated results, and released retained bytes.

Validation: full `bun run ci` passed with 2,291 Bun tests plus 53 Node workflow
tests (2,344 total), including type, lint/ratchet, formatting, dependency/cycle,
source-path and architecture checks. Focused registry/cache/search tests: 43 pass.
Default-tool benchmark still resolves AST grep, AST edit, sandbox and file diff
to the intended first result. Logs: `/tmp/logician-tool-lifecycle-ci.log` and
`/tmp/logician-tool-lifecycle-defaults.json`. `git diff --check` passed.

## Unified grep targets and page ownership (2026-12-12)

Removed the duplicate internal-resource resolution branches from the public grep
factory. They previously treated an entire semicolon list beginning with a URL
as one resource, returned early at the first virtual source, and applied one URL
label to unrelated file results. Targets now resolve once, before search, with
per-target labels, authoritative filesystem kinds, independent repeated-file
ranges and proper relative session-cwd resolution.

Native content/filesystem and ripgrep adapters now return bounded raw pages,
including consumed skip count. Backend errors propagate to one failed-tool-result
handler. A coordinator owns the global skip/limit and one output rendering pass.
Mixed targets retain input order; distinct filesystem-only targets preserve the
one-process ripgrep path. No temporary files, subprocess per virtual resource,
new dependency, or new public export was introduced.

Nine behavior regressions cover mixed order, global pagination/context, local and
backed labels, directory-backed children, repeated selectors, invalid later
targets, relative default cwd, and shared output truncation. Existing search,
range/context, oversized-prefix fallback and bounded JSON decoder tests continue
to pass. Offline grep benchmark still verifies 100 matches in each native and
multi-path profile; raw measurements: `/tmp/logician-multi-search-bench.json`.
These measurements do not claim a task-quality or end-to-end latency gain.

Final validation: full `bun run ci` passed with 2,300 Bun tests and 53 Node
workflow tests (2,353 total), including type checks, lint/ratchet, formatting,
dependency/cycle checks, documented paths and architecture contracts. Final log:
`/tmp/logician-multi-search-ci-final.log`. `git diff --check` passed.

## Current-source acceptance and endpoint audit (2026-12-12)

Reviewed the full objective against the harness comparison's acceptance criteria
and updated Modernization Status with the package consolidation, explicit
interfaces, current tool/discovery/search ownership, request-level steering,
latest full CI and measurement limits. Removed stale current-suite counts and
kept earlier soak/recovery/PTY runs explicitly tied to their historical source
fingerprints rather than relabeling them as current measurements.

A fresh real CLI scripted evaluation matched 10/10 expected outcomes (four
positive scenarios and six negative controls), report
`/tmp/logician-harness-smoke-o7vuFu/smoke-report.json`, command log
`/tmp/logician-current-harness-smoke.log`. These are controlled provider responses,
not live-model quality evidence. Current production source retains the completed
2,353-test CI gate from `/tmp/logician-multi-search-ci-final.log`.

Re-resolved global and project configuration through the real config loader:
default-model uses origin http://127.0.0.1:8080; headroom and legroom use
http://127.0.0.1:8787. No model/base-URL environment override was present.
Bounded requests to both /v1/models endpoints failed with ECONNREFUSED. Printed
only model/origin metadata, not credentials. Requested a working base URL/model
for current-source matched task trials, continuation/evaluator calibration, and
representative live latency/recovery. These outcomes remain unverified, and the
full objective remains active. This is the first fresh blocker audit after the
completed architecture/tool improvements; no blocked status was set here.

## Restore live validation through Intel Strata (2026-12-12)

The user supplied Intel's Tailscale address and bearer credential. The service
at http://100.102.123.74:8080 authenticated /v1/models and advertised
qwen3.8-flash-next-iq3_xxs. A tiny inference returned OK in 255 ms. The public
CLI lacked bearer configuration despite the backend supporting custom headers;
added process-only LOGICIAN_API_KEY translation through existing streamOptions.
The value is not a persisted config key and is excluded from settings/source
and provenance. Unit coverage verifies this behavior. Documentation describes
CLI and explicit SDK header ownership; no credential was written to the repo.

A real CLI calculator smoke passed both graders in 8.463 seconds. Then 18 live
trials compared Minimal and Auto over three pinned tasks, three repetitions per
profile/task, fresh workspaces and alternating order. The 954-file source and
manifest fingerprint matched at start/end. Both profiles used the same explicit
iteration/output/context/time budgets, with continuation and compaction off.
No aggregate token budget or independent model-build attestation was enforced.

Original grades: Minimal 6/9, Auto 8/9. The refactor naming grader required the
literal text `function parse`, rejecting a valid shared helper named
readConfigFromEnv. Replaced that requirement with task-specific delegation
inspection, accepting ordinary/arrow wrappers or delegation to an existing
exported reader. Six controls accept valid shapes and reject unused declarations,
distinct helpers and recursion. This is not general program equivalence.

All 18 saved workspace snapshots were checked against original provenance. The
six refactor workspaces were reassessed with the corrected rule; no model rerun
or workspace/report mutation occurred. Reassessed counts are Minimal 7/9 and
Auto 8/9. The remaining three slug failures modified tests/README outside allowed
scope, so they remain failed despite passing resulting test commands. Median
trial durations were 19.833 s and 18.220 s respectively, with zero timeouts.
These small trials do not establish a reliable profile advantage or parity.

Portable evidence: docs/design/intel-live-validation-measurements.json and
intel-live-validation-2026-12.md. Raw original runs, transcripts, snapshots,
original/corrected corpus and explicit regrading metadata are retained under
outputs/intel-live-2026-12-12/; the smoke is in
outputs/intel-live-smoke-2026-12-12/. Exact-key scans found no retained credential
in the run artifacts. Live continuation/evaluator calibration, eager/deferred
outcome comparisons, sustained live recovery and held-out tasks remain open.

Final Intel/auth/grader gate: full `bun run ci` passed 2,307 Bun and 53 Node
workflow tests (2,360 total), all types/lint/ratchet/format/dependency/cycle and
architecture/source-path checks. Log: `/tmp/logician-intel-ci-final.log`.
`git diff --check` also passed.

## Consolidate the product and rename maintained native crates (2026-12-12)

Combined core, runtime, TUI, retrieval and evaluation into @logician/logician.
Only @logician/log-natives remains a separate workspace package because it owns
an independent Rust/N-API build. Retrieval's heavy dependencies are optional;
evaluation lives under tools/evaluation. CLI/headless ownership was moved out of
presentation into src/cli. Internal imports, assets, build/release scripts,
workflows, tests and current documentation follow the unified layout. No old
package forwarding wrappers or compatibility aliases were introduced.

Module-layer/cycle and presentation/import checks replace package-name
assumptions. The stricter engine/evaluation compiler rules remain a scoped
overlay. All seven maintained native crates now use log-* names, including
Cargo/lockfile/Rust references and Bazel labels; upstream attribution/licenses
and original fixture content remain. Full Cargo tests passed: 1,353 tests.
The native addon rebuilt and loaded successfully. Full TypeScript CI passed
2,308 Bun plus 53 Node workflow tests (2,361 total), alongside static checks.

Standalone Linux x86-64 build and isolated release-archive verification passed.
The scripted CLI harness passed 10/10 serially after native compilation. An
initial overlapping build/smoke attempt had two transient native-binding load
failures and was retained as diagnostic evidence. Direct CLI entry, corpus
validation, frozen-lock installation, current import/catalog benchmarks and
source-path checks passed. A stale checkout-owned local command symlink was
repaired to point at the new verified executable.

A real Intel calculator smoke also passed independent test/scope graders in
7.835 seconds. Its scoped source hashes matched start/end, and the supplied key
was absent from retained artifacts. This one task does not replace the earlier
matched profile study or establish a speedup. Detailed rationale, checks,
measurement provenance and preserved original-state locations are in
architecture-consolidation-2026-12.md and consolidated-layout-measurements.json.
