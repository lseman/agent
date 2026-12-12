# One application, one native build

The core/runtime/TUI package split served one private application and one release.
Retrieval and developer evaluation also had no independent distribution
requirement. They now live in `@logician/logician`; `@logician/log-natives` retains
the distinct Rust compiler, ABI and platform-specific artifact requirement.
The Bun workspace has two explicit members instead of six.

## Result

The engine lives under `src/engine/`; product composition remains in
`src/application/`, with coding tools, resources and features beside it.
`src/cli/` owns executable and headless behavior; `src/tui/` owns presentation.
Retrieval lives under `src/retrieval/`, with transformers/usearch declared as
optional dependencies. Developer evaluation code, corpora and deliberately broken
fixtures live under `tools/evaluation/`. Default startup does not load optional
retrieval/research implementations, and evaluation fixtures are excluded from
the product test/type-check globs.

Internal imports are relative and public embedding interfaces use explicit
`@logician/logician` exports. Old package aliases and the forwarding root barrel
were removed. Engine layers, application module cycles, presentation ownership,
optional import isolation and dependency/exports checks remain enforced as module
contracts. Renderer value imports now target pure configuration/text helpers
rather than the full engine barrel. A shared application tsconfig and strict
engine/evaluation overlay preserve prior checking strength; previously unused
TUI helpers surfaced by the shared noUnused check were removed.

The maintained Rust crates are `log-ast`, `log-diff`, `log-edit`, `log-minimize`,
`log-natives`, `log-snapcompact` and `log-walker`. Cargo names, lockfile, Rust paths,
Bazel labels and build integration were updated. Upstream attribution, original
license notices and fixture text were preserved. Generated N-API entry points
retain the existing JavaScript-facing interface.

Root scripts, CI/release workflows, Makefile, installer, bundled themes,
benchmarks, evaluation entry paths and current architecture documentation follow
the new layout. Obsolete TUI architecture/benchmark files were retired in favor
of the current guide and executable benchmark commands. Source fingerprints now
include development tooling as well as ordinary source modules.

## Verification

- Full CI: 2,308 Bun tests plus 53 Node workflow tests, 2,361 total; types,
  lint/ratchet, formatting, dependency/cycle, source-path and architecture checks
  passed. Log: `/tmp/logician-unify-ci-final.log`.
- All seven renamed Cargo crates: 1,353 passing Rust tests under
  `cargo test --workspace --locked`. Log: `/tmp/logician-renamed-crates-tests.log`.
- Native addon release build and capability smoke passed. Frozen Bun lockfile
  installation passed without dependency changes.
- Real CLI scripted harness: 10/10 expected outcomes after the build finished.
  One earlier run overlapped native artifact replacement and returned 8/10 with
  two native-binding load errors; the serial rerun passed all scenarios. Report:
  `/tmp/logician-harness-smoke-wsk6yj/smoke-report.json`.
- Standalone Linux x86-64 executable compiled. Its release archive passed an
  isolated installation check for native capabilities, themes and revision
  metadata. Log: `/tmp/logician-unify-release-final.log`.
- Direct executable CLI help and evaluation corpus validation passed. The
  existing checkout-owned `~/.local/bin/logician` link was repaired from the
  obsolete `apps/tui/dist/logician` path to the new verified executable.
- A fresh real Intel calculator task passed both test and source-scope graders
  in 7.835 seconds, with seven tool calls. The scoped source fingerprint matched
  at start/end; an exact-key artifact scan found no retained credential. Raw
  artifacts: `outputs/intel-consolidated-layout-2026-12-12/`.

`consolidated-layout-measurements.json` retains current offline import/catalog
results, source inventory and the live smoke receipt. Truncation imports remain
three workspace modules; default-tool discovery still resolves AST grep/edit,
sandbox and file diff to the intended first result. These measurements and one
live task are regression evidence, not a controlled speedup or task-quality
comparison. Earlier live/soak/benchmark records keep their original provenance.

## Original state

Original package source and local state were preserved outside the workspace at
`/tmp/logician-consolidation-original-v5z1ze0s` and
`/home/seman/logician-retired-packages-c46sdz_9`. A root-owned local state folder
prevented cross-filesystem removal; its remaining directory was moved intact on
the home filesystem. Nothing from those directories remains an active workspace
package. The path map is `/tmp/logician-consolidation-map.json`.
