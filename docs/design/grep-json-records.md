# Bounded ripgrep JSON records

Ripgrep JSON can include the entire matching line twice: once as line content
and again inside submatches. Truncating the final displayed line did not prevent
readline and JSON.parse from first materializing those enormous records.

`packages/log-runtime/src/tools/search/json-preview.ts` now reconstructs records
incrementally before the process adapter parses them. It retains 501 UTF-16 code
units of line text, enough for the existing 500-unit formatter to report
truncation. Base64 line previews retain 2,672 encoded characters, enough to
preserve the displayed Unicode prefix. Submatch arrays are unused by the adapter
and discarded. Paths and line numbers remain intact.

Reconstructed JSON is capped at 65,536 UTF-16 code units. A complete incoming
record is parsed on a fast path only after checking that size; fragmented or
larger records use the streaming lexer. The lexer carries UTF-8 and escape state
across chunks and never splits a JSON escape when selecting its preview. This is
an adapter for rg's output, not a general-purpose JSON schema validator.

The process adapter decodes base64 line content, stops decoding when its page
finishes, and reports decode failures as failed tool results. A metadata overflow
or incomplete record terminates the owned rg process and settles the request
with an explicit diagnostic. It cannot become a successful no-match response.

## Verification

Seven decoder tests cover fragmented Unicode/escaping, oversized line and
submatch payloads, path preservation, nested discarded arrays, base64 previews,
metadata/incomplete-record failures and stopping with more records buffered.
The large-payload test checks the actual JSON delivered to the consumer stays
small. Two real-tool regressions additionally require a short labeled preview
and following context from a 12 MiB matching line, and a failed result from a
subprocess emitting malformed rg output.

```sh
bun test packages/log-runtime/src/__tests__/resources/grep-json-preview.test.ts \
  packages/log-runtime/src/__tests__/resources/search-regressions.test.ts
bun run bench:grep
```

The ordinary context-search benchmark retains five fresh-worker samples after
two warmups and checks all 100 fixture matches. Current measurements and source
fingerprints are in `docs/design/grep-json-measurements.json`. A size-checked fast
path avoids running the streaming lexer over every small record. The benchmark
is a local latency check, not an agent-quality score or peak-memory measurement.

Full CI passes: 2,286 Bun tests, 71 EoH tests and 30 autoresearch tests (2,387 total),
including type, lint/formatting, dependency/cycle, architecture and documentation
gates. Log: `/tmp/logician-grep-json-ci.log`.

## Scope

These limits bound reconstructed record storage and preview retention. Incoming
stream chunks, JSON parser overhead for bounded small frames, the rg child,
native buffers, and resource handlers' own materialized content are separate.
No process-wide RSS bound is claimed. Non-UTF-8 filename handling, mixed
filesystem/resource path composition, and live task-quality comparisons remain
further work under the broader improvement goal.
