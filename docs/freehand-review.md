# FreeHand review: useful improvements for Logician

Reviewed 2026-12-21 against FreeHand's `main` branch and the current Logician
workspace. Upstream links are moving references, not a pinned reproduction.
This is a source review; no live model comparison or performance measurement
was run. The comparison itself did not change runtime defaults. The following
implementation increment adds optional interactive command descriptions, overlapping
checkpoints, and opt-in diagnostics. A subsequent increment adds the repeatable
coding-task evaluation runner described below.

Logician already has the important foundation: shell execution, editable context,
MCP access through the shell, durable sessions, cancellation, and compact tool
groups. FreeHand is most useful as a reference for making these pieces observable
and inexpensive. Its reported benchmark results do not establish that changing
Logician's defaults would improve our supported models.

| Priority | Upstream evidence | Current Logician | Proposed increment and acceptance |
| --- | --- | --- | --- |
| 1 | FreeHand's [interactive tool schema](https://github.com/microsoft/FreeHand/blob/main/src/freehand/runtime/agent.py) accepts a readable command description, separate from execution. Its [progress configuration](https://github.com/microsoft/FreeHand/blob/main/docs/config.md#progress-updates) retains the latest description between commands. | [Shell arguments](../src/logician/shell.py) have no description; expanded steps use command text and the collapsed group only counts tools. | Add an optional description for interactive calls, with existing command fallback. Keep completed groups compact; show the current purpose in the footer or expanded step. The title must never modify the executed command. Test old sessions, missing descriptions, rapid commands, failure visibility, and every rendered transition. |
| 2 | FreeHand's [undo documentation](https://github.com/microsoft/FreeHand/blob/main/docs/usage.md#undo) describes overlapping the initial snapshot with the first model request, waiting before the first command. | [Agent.run](../src/logician/agent.py) takes a synchronous task checkpoint before requesting the model. Foreground commands also take before/after snapshots, including external paths. | Measure snapshot time and event-loop stalls on large workspaces first. Move filesystem work off the event loop; overlap the initial checkpoint with inference while preserving the before-first-command barrier. Reuse work only where correctness permits. Test cancellation, failed snapshots, first-command ordering, and unchanged undo behavior. |
| 3 | FreeHand's [runtime meter](https://github.com/microsoft/FreeHand/blob/main/src/freehand/runtime/agent.py) appends context, usage, cache, cost, and elapsed-time information to model context after a turn. | [Agent](../src/logician/agent.py) emits meter events for the interface, but `messages()` sends no equivalent feedback to the model. [Display](../src/logician/ui.py) tracks measured tokens and elapsed time; cost accounting is absent. | Trial a compact model-facing meter behind a setting. Distinguish provider measurements from estimates; omit unknown prices. Persist session totals and include compaction usage. Compare task outcomes, requests, tokens, and elapsed time before enabling by default. |
| 4 | FreeHand has a [deduplicated request trace and reconstruction reader](https://github.com/microsoft/FreeHand/blob/main/src/freehand/runtime/calltrace.py), separate from editable context. | [Session](../src/logician/session.py) journals messages and context changes. It does not reconstruct every provider request, effective configuration, retry outcome, or usage event. | Add an optional local diagnostic trace and offline replay fixtures. Capture request shape and outcomes without authentication headers, with explicit handling of sensitive payloads and storage growth. Replaying a fixture must never execute shell commands. Verify reconstruction and resume continuity. |
| 5 | FreeHand's [benchmark runner](https://github.com/microsoft/FreeHand/blob/main/docs/benchmarks.md) separates task evaluation from successful process exit and records trial settings. | Existing scripts primarily evaluate SnapCompact rendering, recall, and continuation. There is no comparable general coding-task evaluation runner. | Add a small reproducible task pack: bug fix, multi-file change, unfamiliar repository navigation, long-context continuation, and interruption/resume. Use fresh workspaces, the same model/settings, repeated trials, and independent outcome checks. Establish this before judging prompt or tool-schema changes. |
| 6 | FreeHand's [context configuration](https://github.com/microsoft/FreeHand/blob/main/docs/config.md#optional-context-compaction) distinguishes model-managed context from optional automatic summaries and an overflow fallback. | [Configuration](../src/logician/config.py) defaults to automatic compaction; disabling it also disables `_auto_compact(overflow=True)`. Editable context and experimental bitmap compaction already exist. | Evaluate explicit model-managed, automatic-summary, and manual policies. Keep text summaries as the current default and bitmap compaction experimental. Check recovery after overflow, exact-value recall, source retrieval, tool pairing, and cancellation before changing a default. |

## Recommended order

Start with readable command descriptions and snapshot responsiveness. Both improve
everyday use and can be checked offline. Establish diagnostic traces and task
evaluations next, then measure the model-facing meter and context-policy options.
Provider-native APIs and persistent per-session drafts are reasonable later
projects; they need their own scope and compatibility design.

Do not introduce a desktop app, another tool suite, or automatic planning merely
for parity. Keep `ask_user`, local-model support, current retry guarantees, and
workspace undo semantics. Dedicated file editing tools remain an experiment to
compare with shell execution, rather than the assumed next architectural change.

Our rendered-frame tests already go beyond checking only final output. FreeHand's
[interactive test driver](https://github.com/microsoft/FreeHand/blob/main/tests/repl_driver.py)
also uses pipe input and `DummyOutput`; it is not evidence of a real PTY test layer.
A small subprocess/PTY smoke suite would be an additional Logician improvement,
covering terminal restoration, signals, and escape sequences alongside the existing
frame, color, resize, and draft-preservation tests.

## Implemented increment

- Optional interactive command descriptions label steps and activity without changing
  shell execution; legacy calls and headless schemas remain supported.
- Task snapshots overlap inference in a worker thread. The first tool waits for a
  successful snapshot; cancellation drains workers and completion waits for the final
  snapshot. User shell checkpoints use the same asynchronous lifecycle.
- Opt-in bounded traces record sanitized requests, outcomes, retries, context changes,
  tools and checkpoint timings. Offline inspect/replay never executes commands.

Thread/event tests verify overlap and ordering, rather than asserting hardware-specific
latency gains. The test suite also covers cancellation, snapshot failure, trace caps,
redaction, torn append recovery, and display compatibility. Live model task-quality
comparisons remain future work.

## Coding-task evaluation increment

`logician eval list`, `run`, and `compare` provide the five starter tasks proposed
in this review. The runner uses fresh workspaces and the normal headless agent,
records source identity and effective settings, checks completed code independently,
and preserves failures and partial runs. See [the evaluation guide](coding-evaluations.md).
Offline regression tests validate the runner; live model task-quality results have
not been claimed.
