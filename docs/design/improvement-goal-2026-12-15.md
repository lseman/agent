# Logician improvement goal — 2026-12-15

Improve reliability measurement and session storage while preserving the existing
uncommitted ownership, lifecycle, hook, and harness changes.

## Implementation

- Retention accepts only non-negative safe integers. Truncating to zero clears
  the journal and active leaf and permits a new root; invalid counts leave
  history untouched. Session retention validates before deletion.
- Browser listings read metadata instead of constructing every session store.
  Metadata caches the first user message on the selected branch, capped at 240
  characters. Checkout and truncation refresh it. Legacy previews migrate when
  a session is opened; legacy listings can show an empty preview until then.
  Missing/corrupt metadata still takes the exceptional repair path. Journal
  corruption is detected when opening history, rather than while browsing.
- `SessionRegistry.listSessions` and `listSessionInfos` accept `{offset, limit}`,
  with deterministic ordering for equal timestamps. Existing callers retain
  their full-list behavior. Pagination bounds returned summaries; directory
  enumeration and metadata sorting still scale with session count.
- Failed flushes emit `degraded` once per failure episode; a successful retry
  emits `recovered`. Consumers can pass `SessionConfig.onDurabilityChange` or
  subscribe to Node's `logician.session.durability` diagnostics channel. Events
  include `sessionId`, `status`, and the failure `error` where applicable.
  Callback failures are isolated. Failed metadata writes stay pending for retry.
- Pull-request CI checks import graph, latency and RSS budgets. A weekly/manual
  workflow runs the existing mixed-workload soak with latency, memory and file
  descriptor budgets and uploads the combined report.
- Two new live coding tasks cover multi-file arithmetic and a 25-turn acceptance
  requirement. Graders run outside the copied fixture; offline positive and
  mutation controls validate them. `eval:reliability` runs three trials per task.

## Validation

Completed locally on Bun 1.4.5:

- `bun run ci`: type checks, lint and warning ratchet, formatting, dependency and
  cycle checks, documented source paths, 2,375 Bun tests and 53 workflow tests.
- `bun run eval:smoke`: all ten expected scripted outcomes matched.
- `bun run perf:soak`: all budgets passed across 120 verified turns. Turn p95
  was 66.54 ms, event-loop lag p95 3.73 ms, and shutdown 0.47 ms. Final retained
  heap grew approximately 8.49 MiB versus the first turn; final descriptors were
  three below the first measured turn. These are local observations, not portable
  performance guarantees; configured thresholds are documented in the guide.
- Docs build passed, with the existing bundle-size advisory. Diff whitespace
  checks passed. The standalone performance script also passed a strict type check.
- New controls exercise invalid retention, zero-history reopen/new-root behavior,
  metadata-only browsing, pagination, legacy preview migration, branch checkout
  and explicit-parent append, scheduled flush failure and retry, diagnostics
  publication, reference and mutant grading, shared conversation lifecycle and
  failure cleanup, and 25 real HTTP-backed user turns retaining the first request.

GitNexus analysis of the combined dirty tree completed without partial or
truncated results. Its CRITICAL rating includes the earlier runtime/hook work;
new untracked files and dynamic dispatch remain subject to source/test review.
The graph index is dated December 12. No commit was created.

Live-model capability scores require an opt-in run with the user's configured
provider. The new live suite was not run against a paid provider. Offline controls
validate the harness and graders, rather than measuring model coding quality.

Validation logs: `/tmp/logician-improvements-ci-final.log`,
`/tmp/logician-improvements-smoke-final.log`,
`/tmp/logician-improvements-perf-final.log`, and
`/tmp/logician-improvements-docs-final.log`. The combined performance report is
`outputs/performance-report.json`.
