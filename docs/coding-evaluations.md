# Repeatable coding evaluations

`logician eval` runs a small, versioned task pack through the normal headless
`Agent`, `Provider`, `Shell`, and `Session` lifecycle. It is a development harness
for comparing Logician revisions and settings. It is not a published benchmark
score or evidence of general superiority over another agent.

Listing tasks does not contact a model:

```bash
logician eval list
```

## Run a small trial

Supply an exact model ID and endpoint explicitly. Personal Logician configuration,
home skills, and MCP servers are not loaded. Use `--api-key-env NAME` for authenticated
custom endpoints. Only `https://api.openai.com/v1` implicitly uses
`OPENAI_API_KEY`. Missing keys omit the Authorization header. Credentials are not written into the
manifest or forwarded to task shell commands.

```bash
logician eval run \
  --model MODEL_ID --base-url http://localhost:8080/v1 \
  --task bug-fix --trials 1 --seed 0 \
  --output outputs/evaluations/baseline
```

This command makes real model requests and can incur usage charges. Omit `--task`
to select all five tasks; the default is three trials per task, or 15 trials.
Repeat `--task` to select a subset. The output directory must be new: existing
results are never overwritten or reused as task workspaces.

Trials run sequentially. Each starts with a fresh fixture, session state, and
private home directory. Git is initialized in the fixture when available; no
commits are made. Fresh directories isolate trial state, not OS permissions:
commands still run as your account. Use a container or VM for untrusted code.

## Task pack version 1

| Task | What the independent grader checks |
| --- | --- |
| `bug-fix` | Inclusive ranges, uniqueness, sorting, whitespace, and invalid inputs. |
| `multi-file` | An exported API and CLI feature, exact decimal comparisons, and preserved formatting. |
| `navigation` | The active package/CLI path, Unicode behavior, and an unchanged legacy implementation. |
| `continuation` | Exact earlier decisions recovered from a seeded conversation and implemented as code. |
| `interrupt-resume` | A real foreground command is cancelled after its readiness marker; a fresh provider/agent reopens the same session and finishes while preserving the checkpoint. |

Every task also checks protected user-owned fixture files. Graders run separately
with isolated Python startup, outside the workspace, using the completed code.
The model's final claim and its own test output do not determine the score. The
fixture's starting implementation must fail, and a reference implementation must
pass, in offline regression tests. These are small functional checks, not a
protected adversarial grading service.

Continuation uses a fixed generated history, not a measured context-window stress
sweep. It can exercise automatic compaction with a sufficiently small configured
window. It does not guarantee compaction on every model or prove compaction quality.
The interruption task deliberately specifies a slow first command so cancellation
and saved-session recovery can be exercised reproducibly.

## Settings and time limits

Use identical settings for comparisons unless a setting is the experimental variable:

- `--effort`: `default` by default, which leaves the provider's default in force.
- `--max-turns`: 20 per `agent.run`; the resume task has two phases.
- `--timeout`: 300 seconds per trial across provider initialization and both phases.
- `--bash-timeout`: 30 seconds per foreground command.
- `--context-window`: explicit override; otherwise discover the served limit.
- `--no-auto-compact`: legacy automatic-compaction switch; default remains enabled.
- `--context-mode auto|model|manual`: explicit policy, taking precedence over that legacy switch.
- `--compaction-strategy`: `summary` by default; `snapcompact` is experimental.
- `--no-checkpoints`: disable task/file snapshots; default remains enabled.
- `--trace-requests`: additionally save the existing opt-in request diagnostics.

The fixed normal provider retry defaults are recorded in `effective_settings`.
Grading has its own 10-second process limit. Cancellation and timeout cleanup may
extend wall time while command groups, snapshots, and background supervisors drain.
Ctrl+C stops the suite and preserves the current interrupted result and summary.

Seeds are `--seed + trial_index`, reused consistently across tasks. Model responses
are not guaranteed deterministic, and the runner does not invent a provider seed
parameter. Repeat trials to inspect variance.

## Saved artifacts

All artifacts are retained under the selected output directory:

```text
manifest.json                         # source/revision, dependencies, settings, task list
summary.json                          # aggregate and per-task outcomes, timing, requests, usage
bug-fix/trial-001/
  task.json                           # prompt, seed, fixture/history and grader fingerprints
  result.json                         # status, independent checks, timing, usage, session IDs
  events.jsonl                        # sanitized runtime event timeline, bounded to 32 MiB
  workspace/                          # resulting files
  state/                              # sessions, context, outputs, snapshots, optional traces
  grading/                            # independent grader output log
  home/                               # private trial HOME
```

JSON artifacts use atomic mode-0600 writes; run directories are mode 0700. Treat
artifacts as private: they include code, prompts, tool output, and reasoning when
provided. Recognized credentials are redacted in the event timeline; arbitrary
text cannot be guaranteed secret-free. `events_truncated` signals that recording
stopped, while in-memory measurements continue.

`status: completed` means the harness finished normally. `passed` additionally
requires every independent check to pass and resource cleanup to succeed. A normal
model reply with no code change can therefore be a failed task. Timeouts and errors
remain failures even if some output checks pass. Independent subsequent trials
continue after ordinary model errors and timeouts.

`elapsed_seconds` includes provider initialization, agent work, and cleanup;
fixture preparation and grading are reported separately. Mean elapsed time covers
all trials; mean successful elapsed time is also reported to avoid rewarding fast
failures. `requests` counts inference HTTP attempts, including retries and
compaction requests, excluding metadata discovery. Token totals sum provider
reports; missing fields are `null`, never assumed zero. Compare request/report
counts before treating reported usage as complete. Cost remains unknown (`null`).

## Compare two runs

Run the candidate revision with the same task selection, trials, seed, model,
endpoint, and other settings, using a different output directory:

```bash
logician eval compare \
  outputs/evaluations/baseline outputs/evaluations/candidate
```

Comparison requires complete runs with matching trial sets, seeds, task inputs,
and graders. It reports pass-count changes, per-task summaries, elapsed time,
request counts, reported usage, and configuration/environment differences. Changed
settings or discovered context limits make `conditions_match` false; the comparison
still exposes the results so deliberate policy experiments remain inspectable.
A matching manifest does not prove the remote model deployment or host load stayed
unchanged. Small samples do not establish statistical significance.

Exit status is 0 when all planned trials pass, 1 for task failures, 2 for invalid
arguments or setup errors, and 130 for interruption. The `list` and `compare`
subcommands are offline. The `run` command is always explicit.

## Offline development verification

```bash
uv run pytest tests/test_evaluate.py -q
```

The tests use scripted providers and a local fake SSE endpoint. They execute real
fixture commands and graders, including cancellation, session reopening, failures,
timeouts, background cleanup, input isolation, and comparison validation. They do
not call the configured model service. Their success validates the runner, not
live model task quality.
