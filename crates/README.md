# Native crates

Local crate identities now use the `log-*` prefix: `log-ast`, `log-diff`,
`log-edit`, `log-minimize`, `log-natives`, `log-snapcompact` and `log-walker`.
The upstream names below describe provenance, not current Cargo package names.
License and copyright notices remain intact.


Rust crates vendored from [oh-my-pi](https://github.com/can1357/oh-my-pi)
(`crates/pi-ast`, `crates/pi-walker`, `crates/pi-edit`),
forked at commit `4999b98bd51d5e9cd68be16af9b3a6dec1111865` (2026-09-13).
A few extras came along because the requested crates depend on them:

- `pi-diff` — a direct dependency of `pi-edit`.
- `pi-natives` — the N-API bindings crate wiring `pi-ast` and `pi-edit` up
  to TypeScript, ported from oh-my-pi's own `pi-natives` (its `ast.rs` and
  `edit.rs`, plus the small internal helpers those two depend on: cancel,
  crash_handler, glob_util, iofs, js, prof, task). The JS-facing package
  is `packages/log-natives`; see its README for build/use.
- `pi-minimize` — vendored from upstream `crates/pi-minimize` on
  `origin/main` (8360f48, 2026-09-20), i.e. later than the fork snapshot
  above. It is a pure-Rust library (no napi dependency); `pi-natives`
  exposes it through logician-written bindings in `log-natives/src/minimize.rs`
  (not vendored), and the JS wrapper lives at
  `packages/logician/src/utilities/minimize.ts`.
  The bash tool runs it over chatty command output before settlement
  (`LOGICIAN_MINIMIZER=0` disables it). Its full test suite runs in CI via
  `cargo test --locked --workspace`.

These are source-only vendored copies (no shared git history with upstream).
`cargo check --workspace --all-targets` passes, and `pi-natives` builds into
a working native addon via `bun run build` in `packages/log-natives` —
verified end to end by calling `astMatch` and `editDiffString` from Bun.
See `LICENSE` (MIT) for the upstream copyright notice, which must be
preserved per its terms.

This workspace requires the nightly toolchain pinned in `rust-toolchain.toml`
(matching oh-my-pi's own pin) because `pi-edit`'s `xutf` dependency uses
`#![feature(portable_simd)]` starting at 1.4.0 — stable Rust can't build it.

## Known quirks from extraction

- `pi-ast`'s `pruned_walk_matches_unpruned_on_repo_corpus_sample` test
  scans `CARGO_MANIFEST_DIR/../..` (this repo's root) for `.ts`/`.py`/`.rs`
  files as a fuzz corpus. It guards on a `packages/` directory existing,
  which is also true here, so it will sweep logician's own sources instead
  of oh-my-pi's — harmless for the test's purpose (any large real-world
  corpus works) but worth knowing if it's ever slow or its failure is
  confusing.
