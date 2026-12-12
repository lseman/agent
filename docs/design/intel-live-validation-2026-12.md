# Intel live validation

Date: 2026-12-12. Endpoint: `http://100.102.123.74:8080`, advertised model
`qwen3.8-flash-next-iq3_xxs`. The supplied bearer credential authenticated the
model catalog and a minimal chat request. The latter returned `OK` in 255 ms
(16 prompt and two completion tokens); it is a connectivity check, not a latency
benchmark. The key was supplied through process input/environment and was not
written to settings, source or result artifacts. Exact-key artifact scans found
no retained copy.

The CLI now supports `LOGICIAN_API_KEY` through its existing stream headers.
Settings/source/provenance omit the value. SDK hosts retain explicit
`streamOptions.headers`; optional workflows own their separate endpoint auth.
Configuration tests cover the bearer header, whitespace/unset behavior and
absence from settings/provenance.

## Live runs

A real CLI calculator smoke passed both test and scope graders in 8.463 seconds.
Then three pinned baseline tasks ran three times each under Minimal and Auto:
18 live trials in fresh workspaces, alternating profile order by task/repetition.
The model, provider, task definitions, permissions and explicit limits were held
constant. Runtime source remained unchanged throughout the run; the accompanying
JSON records Git revision plus a fingerprint covering the dirty checkout's
TypeScript/JavaScript source and package manifests. It is not just the Git HEAD.

Limits were 30 iterations, 4,096 maximum output tokens per request, a 32,768-token
configured context window and 180-second task deadlines. Continuation, automatic
compaction, hooks and optional workflows were disabled in both profiles. No
aggregate token budget was enforced. The server build/model weights were not
independently attested beyond the API model identity.

| Profile | Original grader pass | Reassessed pass | Median trial duration | Mean tool calls | Timeouts |
| --- | --- | --- | --- | --- | --- |
| Minimal | 6/9 | 7/9 | 19.833 s | 11.0 | 0 |
| Auto | 8/9 | 8/9 | 18.220 s | 12.2 | 0 |

These are whole-profile trial durations. The reassessment does not alter duration,
execution or tool metrics. Final reported context size averaged 17,488 tokens
for Minimal and 18,543 for Auto; this is harness context size, not cumulative
provider billing or cache savings.

## Grading defect and transparent reassessment

One Minimal refactor was marked failed by the original `file_contains` rule
requiring the literal text `function parse`. Its tests and source scope passed;
inspection found both exported readers delegated to `readConfigFromEnv`. The
grade depended on a helper name the prompt never required. The same rule also
accepted a decoy unused parser declaration beside duplicated implementations.

The corpus now checks that the exported readers return through the same named
helper or one delegates to the other, without a `parse` naming requirement.
Positive and negative controls cover arbitrary helper names, arrow exports,
existing-reader delegation, unused declarations, distinct helpers and recursion. It is a task-specific
structural check, not general call-graph or adversarial program equivalence.
Behavioral tests and scope checks remain independent requirements.

All 18 saved workspaces were verified against their original post-trial snapshots.
The new structural check ran on the six saved refactor workspaces; no model was
rerun. Before/after workspace snapshots and the original report files remained
unchanged. Original results are retained separately from `regrading.json`, which
records original/new grader digests and each reassessed outcome. This corrects
one false negative, producing Minimal 7/9 and Auto 8/9. The remaining three
failures are slug trials that changed tests/README outside the allowed scope.
They remain failures even when the resulting test command passed.

## Evidence and limits

- Portable aggregate and per-trial metrics: `docs/design/intel-live-validation-measurements.json`.
- Raw comparison, trajectories, graders, metadata, workspaces, original corpus and
  reassessment: `outputs/intel-live-2026-12-12/` (local ignored artifacts).
- Initial real CLI smoke: `outputs/intel-live-smoke-2026-12-12/`.

Three toy tasks on one model with three repeats are a bounded sanity comparison.
The sample does not establish a statistically reliable profile advantage,
before/after architecture improvement, or parity with Pi, Codex or Claude.
Server load and prompt-cache effects remain potential confounds despite
alternating order. Continuation/evaluator calibration, matched eager-versus-
deferred tool outcomes, longer recovery workloads and held-out tasks remain open.
The Intel connection removes the model-access prerequisite; it does not prove
those remaining outcomes.

Final verification: `bun run ci` passed 2,360 tests (2,307 Bun and 53 Node
workflow tests), plus type, lint/ratchet, formatting, dependency/cycle, architecture
and source-path gates. Log: `/tmp/logician-intel-ci-final.log`.
