# FreeHand review: useful improvements for Logician

## Current implementation

Items 1–6 below are implemented. Checkpointed tasks sharing a state directory
record overlap and refuse ambiguous undo. Credentials follow endpoint bindings,
empty responses offer manual retry, and taking back an explicit /queue message
retains its delivery mode. Two subprocess tests cover real terminal cleanup.
Doctor reuses the model catalog and explains missing credentials, unknown
connections and malformed settings. The original findings below describe the
behavior before these changes.

## Review findings

Reviewed [FreeHand at d9feaa6](https://github.com/microsoft/FreeHand/tree/d9feaa6ac6102d75e39293385e6c9cf4fed4ab20)
against the Logician working tree including named connections, context modes,
retry and doctor. This review covered upstream source, documentation and tests.
Three local reproductions used temporary data, synthetic credentials and a fake
streaming server. No live model comparison or upstream suite was run.

### Fix three observed failures first

1. **Keep undo from deleting another session's work.** In a temporary workspace,
   start A, start B, create b.txt, finish B, create a.txt, finish A. Calling
   `Review.undo(A)` deleted both files. [Review](../src/logician/review.py)
   compares against the end snapshot, so it catches edits made afterward but
   cannot attribute edits made during the task. Follow FreeHand's
   [overlap rule](https://github.com/microsoft/FreeHand/blob/d9feaa6ac6102d75e39293385e6c9cf4fed4ab20/docs/workbench.md#undo-and-rewind-safety).
   Record overlapping checkpoint intervals for the same workspace under a short
   metadata lock. Refuse automatic restore for ambiguous tasks, keep /diff
   available and explain why. Test both finish orders, interrupted checkpoints,
   and ordinary sequential undo. Avoid locking the workspace throughout inference.
   This only detects cooperating sessions sharing the same state directory.
2. **Tie credentials to their endpoint.** With a dummy OPENAI_API_KEY and a
   custom loopback --base-url, the [provider](../src/logician/provider.py)
   constructed a Bearer header with that key. This was inspected in memory.
   Adopt FreeHand's [key selection rule](https://github.com/microsoft/FreeHand/blob/d9feaa6ac6102d75e39293385e6c9cf4fed4ab20/src/freehand/runtime/providers.py#L1914).
   Use an implicit OpenAI key only for the official endpoint. Require an explicit
   api_key_env for custom services and clear inherited credentials when overriding
   a saved endpoint. Apply the same resolver to discovery, doctor, resume, switching
   and evaluations. Test with two local servers. Older snapshots store the default
   variable name even when implicit, so document migration and let doctor explain
   how to rebind an authenticated proxy without printing the key.
3. **Reject empty completions.** A reasoning-only SSE response ending in stop and
   [DONE] produced exit 0 and a done event. FreeHand
   [bounds empty retries](https://github.com/microsoft/FreeHand/blob/d9feaa6ac6102d75e39293385e6c9cf4fed4ab20/src/freehand/runtime/agent.py#L2003).
   In Logician, reject blank text with no tool calls before committing the
   response and use [existing retry handling](../src/logician/agent.py).
   Check null, whitespace and reasoning-only replies, valid tool-only replies,
   and retry after completed tools. No additional automatic requests are needed.

### Next small improvements

| Priority | Change | Acceptance |
| --- | --- | --- |
| 4 | Preserve delivery mode on take-back. [The queue](../src/logician/ui.py) removes the /queue prefix and restores plain text. | Queue a separate follow-up, take it back, edit and resend during a running turn. It stays separate and keeps images. Test duplicate messages and ordinary steering too. |
| 5 | Add two subprocess tests using a [real pseudo-terminal](https://github.com/microsoft/FreeHand/blob/d9feaa6ac6102d75e39293385e6c9cf4fed4ab20/tests/pty_driver.py). | Check resize then exit, and interrupt a running command then exit. Verify terminal modes, cursor and child cleanup. Keep frame tests for layout. |
| 6 | Make [doctor](../src/logician/doctor.py) more actionable. FreeHand [tests discovery separately](https://github.com/microsoft/FreeHand/blob/d9feaa6ac6102d75e39293385e6c9cf4fed4ab20/tests/test_connection_checks.py). | Reuse catalog data for context discovery when possible. Distinguish unknown connection, invalid JSON and an absent key with safe hints. Verify request counts and redaction. |

### Keep the scope small

- Keep /diff, /undo, /fork and /retry. A read-only undo preview can reuse
  the same conflict checks if users need it. Avoid a second change browser.
- Keep shell execution, ask_user, MCP pagination guards and compact tool groups.
  Add persistent drafts only if restart loss is a recurring problem. A private
  per-session file with attachment references would suffice.
- Continue the [SnapCompact goal](../GOAL.md) with the existing continuation
  case. Record whether compaction actually occurred, exact contract recovery,
  retrieval calls, tokens and elapsed time on identical seeds. Keep summaries
  as default pending evidence. Defer paid cache refreshes and model-facing
  meter text until a measured benefit justifies them.
- Defer desktop, daemon, editor protocol, additional provider stacks and a
  runtime rewrite. None is required for the failures above.

## Earlier comparison before implementation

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

## Connections and recovery increment

Named OpenAI-compatible connections now retain per-session snapshots. Explicit
context policies separate automatic summaries, model-managed overflow recovery,
and manual compaction. Request retry resumes saved progress without automatically
replaying completed tool calls. See [the feature guide](connections-context-retry.md).
These changes have offline lifecycle coverage; live policy comparisons remain
separate evaluation work.

## FreeHand 0.1.5 delta

Reviewed 2026-12-23 against the installed [freehand-ai 0.1.5](https://github.com/microsoft/FreeHand)
package (22,231 lines, `runtime/` 5,315) and the Logician working tree. The six
findings above are implemented; this section lists what upstream has that
Logician still does not, in the order worth doing. Each entry names the upstream
file, the current Logician state, and the acceptance check.

| Priority | Upstream evidence | Current Logician | Proposed increment and acceptance |
| --- | --- | --- | --- |
| 1 | [Progress updates](https://github.com/microsoft/FreeHand/blob/main/src/freehand/runtime/progress.py) are 52 lines: a prompt block appended when `progress_updates` is true (interactive default), plus a bounded reminder injected on an existing request after 5 silent responses or 60 seconds, at most 3 per turn, journalled as `progress_reminder`. | No equivalent. `agent.py` and `ui.py` contain neither the prompt text nor any reminder; long turns stay silent. | Add the config flag, append the prompt block, and inject the reminder into the next real request only. Never start a request for a reminder. Test the silence thresholds, the cap, headless runs, and that a reminder survives retry without duplicating. |
| 2 | **Implemented.** [Hooks](https://github.com/microsoft/FreeHand/blob/main/src/freehand/hooks.py) are 113 lines, configured only in the user config and never read from a repository. Events `on_session_start`, `pre_bash`, `post_bash`, `post_turn` receive a JSON event on stdin; a non-zero `pre_bash` exit blocks the command and returns its output to the model as the refusal reason, other hooks are observational. | No hook support anywhere in `src/logician`. | `src/logician/hooks.py` validates and runs the four events; `shell.py` fires `pre_bash` before every command, including background jobs and user `!` commands, and `post_bash` after each; `agent.py` fires `on_session_start` once per session and `post_turn` with its status. `/refresh` reloads them. See [the guide](../README.md#lifecycle-hooks) and `tests/test_hooks.py`. |
| 3 | **Implemented.** [User commands](https://github.com/microsoft/FreeHand/blob/main/src/freehand/usercommands.py) are 106 lines: `~/.freehand/commands/NAME.md` and `<repo>/.freehand/commands/NAME.md`, a front-matter `description` for the menu, `$ARGUMENTS` substitution, and two builtins `/init` and `/review`. Skills are reachable by name from the same menu. | `commands.py` is a fixed dictionary of about twenty builtins; skills are a separate model-invoked catalog and appear in no `/` menu. | `src/logician/usercommands.py` reads `<config directory>/commands/` and `<repository>/.logician/commands/`, expands `/name words` at submit time in both the terminal and headless runs, and merges skills and the two builtins into one live completion menu that `/refresh` and `/skills reload` update. See [the guide](../README.md#your-own-slash-commands) and `tests/test_usercommands.py`. |
| 4 | [Shell environment policy](https://github.com/microsoft/FreeHand/blob/main/src/freehand/runtime/shellenv.py) is 43 lines: `inherit` all, core or none, with optional exclusion of `*KEY*`, `*SECRET*` and `*TOKEN*`. It is explicitly not a sandbox. | `shell.py` passes the parent environment through unchanged, so an inherited key can appear in a command's output and reach the model. | Add an opt-in policy applied to background and foreground commands alike. Keep the default permissive so existing workflows keep working. Test each inherit mode, that the policy never touches the agent's own credentials, and that background jobs use the same filter. |
| 5 | [Stats](https://github.com/microsoft/FreeHand/blob/main/src/freehand/stats.py) reads token use over a period from local session logs, separates cached tokens, and prices with a table that omits unknown models rather than estimating. | Measured tokens live in the display only; `evaluate.py` records `cost_usd: None` and nothing aggregates across sessions. | Add a usage reader over the session journals with a small price table, reported per session and per period, marking estimates as estimates. Test empty periods, sessions without usage records, and that no price is invented for an unknown model. |
| 6 | **Implemented.** [Export](https://github.com/microsoft/FreeHand/blob/main/src/freehand/export.py) rebuilds a session from its journal into HTML, including attached images and what the model later cut from its context. | `/copy` and `/open` cover the text; there is no export and no image inclusion. | `src/logician/export.py` renders the journal into one self-contained file with inlined attachments, collapsed tool results and context-edit notes; `/export [PATH]` writes it and waits behind a running task. See [the guide](../README.md#exporting-a-conversation) and `tests/test_export.py`. |

### Not worth porting now

The web app and its server, the daemon, ACP and the Copilot bridge, `gitflow.py`,
`limits.py` (it reads another program's plan limits), the meter animation and
`suggestions.py`. The last needs a second background model call per turn, which
only pays off once the progress work above is measured. Keep the runtime small:
items 1 to 4 together are under 350 upstream lines and cover the observed gaps.
