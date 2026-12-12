# Grep correctness, context and backend ownership

Grep argument handling, engine adaptation, process ownership and rendering now
have separate modules under `packages/log-runtime/src/tools/search/`. The public
`packages/log-runtime/src/tools/search.ts` entry point still exports grep,
createGrepTool and SearchDetails. `targets.ts` resolves filesystem and resource
targets once; `run.ts` owns backend selection and the shared page budget.
No additional tool or dependency is introduced.

## Request contract

Prepared calls preserve ignoreCase, with an explicit case value taking priority.
The same rule applies to files and in-memory resources. Resource searches also
honor skip and context. The schema now advertises limit, which the implementation
and previous truncation guidance already accepted but did not expose to models.

Arguments are checked before filesystem or resource work: limit is 1–1000
(default 100), context is 0–20 (default zero), and skip is a nonnegative 32-bit
integer. Case and literal options require booleans. Invalid requests and already
cancelled calls return failed results without invoking resource resolvers.

File:START-END selectors filter matching lines before pagination. Previously,
early matches outside the selected range could exhaust the native match limit,
leaving no result even when later selected lines matched. Selectors require a
file and an ordered positive range. Context may include adjacent lines outside
the selected match range.

## Context without whole-file rereads

Native grep/search results already carry context. The adapter now requests and
renders those lines directly, with bounded line previews at the native interface.
A narrow leading-window recovery handles the native offset behavior that omits
context preceding the first selected match. File recovery uses the existing
bounded text reader instead of retaining every line in the file.

Streaming ripgrep now supplies its own context events. The process adapter keeps
only nearby rows for pending context, applies range/skip/limit at admission, and
waits for the last selected match's following context before terminating the
page. Buffered events arriving after termination cannot add extra matches.
Stderr retention is capped at 64 KiB characters. Source-path metadata is reused
instead of performing a stat for every rendered match. The output formatter
performs no filesystem reads.

## Complete oversized-file results

The native engine intentionally searches a leading window of oversized files.
Its existing skippedOversized field did not report successful prefix reads,
including a prefix that contained no matches. A rebuild confirmed that this was
a metadata gap, rather than a stale binary.

The additive prefixLimited result field in
`crates/pi-natives/src/grep.rs` reports those reads for files and directory walks.
The runtime retries prefix-limited results with ripgrep when the requested match
budget remains unfilled. Explicit files above the current native window size go
directly to ripgrep. A filled page need not scan the remaining tail. The fallback
uses rg's automatic regex engine selection to support PCRE2 patterns when needed.
Existing native prefix prioritization and skipped-file reporting remain intact.

Rebuild the native bindings after updating the source:

```sh
bun run --cwd packages/log-natives build:if-needed
```

The generated declaration adds prefixLimited without changing existing fields.
Rust tests verify prefix reporting for matches and empty prefixes whose unsearched
tails contain the only match. Runtime tests require both file and directory
searches to find that tail match through the fallback.

## Measurement and verification

```sh
bun run bench:grep
```

The offline benchmark uses a 3,244,200-byte, 50,000-line fixture, with 100 verified
matches and one context line on each side. Each trial runs in a fresh process,
after warming the native backend; filesystem caches are warm. It discards two
trials and retains five for native and multi-path searches. Native loading,
inference and complete agent task quality are outside the timed operation.

The paired comparison in `docs/design/grep-measurements.json` alternates the
recorded previous search implementation and current implementation on the same
compiled native binding. The reference source matches the recorded Git revision;
source fingerprints and individual samples are retained. Native context search
has a median of about 3.66 ms before and 1.56 ms after; multi-path search is about
9.76 ms before and 8.82 ms after. These small local samples support this fixture's
improvement, not a universal latency or peak-memory claim.

Seven runtime regressions cover prepared case handling, resource pagination,
range selection, multi-path context/page limits, native offset context,
oversized-file tails and pre-work validation/cancellation. All 143 native unit
tests and full repository CI pass; CI has 2,277 Bun, 71 EoH and 30 autoresearch
tests (2,378 total), plus type, lint/formatting, dependency/cycle and documentation
checks. Logs: `/tmp/logician-native-prefix-tests.log` and
`/tmp/logician-grep-ci.log`.

## Remaining limits

The subsequent [bounded JSON record change](./grep-json-records.md) removes the
readline bottleneck and retains short previews before parsing oversized records.
Resource handlers may still materialize their own source content, and record
limits do not establish a process-wide memory bound. Mixed filesystem/resource
path composition and broader live-model task quality remain separate validation
work. The overall harness improvement goal remains active.


## Multiple files and resources

Semicolon-separated requests now resolve each target independently. A request
such as `notes.txt;memory://entry` searches both instead of returning early after
one virtual resource. Targets with resource backing files retain their own URL
labels, ordinary files retain file labels, and directory-backed URLs append the
relative child path. Repeated files with different line selectors keep separate
ranges.

The native and ripgrep adapters return bounded `SearchPage` values containing
selected matches, consumed skip count and limit status; errors propagate to the
tool entry point as failed results. Backend adapters no longer format output.
The coordinator applies one skip and limit across sources and renders once,
keeping the final byte cap, context and truncation metadata consistent. It
processes mixed sources in input order. Distinct filesystem-only targets retain
the existing one-process ripgrep traversal and its ordering.

All targets are validated before searching, so a missing later file cannot turn
into a successful partial result. Default paths resolve from the session cwd
once, including when that cwd is relative. Tests cover both mixed-source orders,
pagination across native files and virtual resources, backed URL labels,
directory children, repeated ranges, partial-error rejection, relative cwd and
the final shared output byte cap.
