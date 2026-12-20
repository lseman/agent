# SnapCompact port (experimental)

Logician ports the applicable Oh My Pi SnapCompact v19.8.6 pipeline to Python and
adapts its actual Rust glyph renderer. The source revision, original file hash,
adaptations, upstream MIT license, and DejaVu font license ship alongside the
helper sources. See [design](snapcompact-port-design.md) and
[verification results](snapcompact-port-results.md).

## Build and select

The Python application runs normally without a Rust toolchain. To use bitmap
pages, explicitly build the optional helper with Rust 1.97+, Cargo, and a C
compiler/linker:

```sh
logician snapcompact build
logician snapcompact path
# For a separate store:
logician snapcompact build --state-dir /path/to/state
# For development:
make snapcompact
make snapcompact-test
```

Installed Python distributions include the Rust sources, Cargo.lock, font asset,
and licenses. The build goes into a source-fingerprinted cache in the selected
state directory. A development checkout also recognizes its built helper under
`build/snapcompact-native/release`. `LOGICIAN_SNAPCOMPACT_NATIVE` explicitly
selects another binary. No Bun, Node, MCP SDK, or automatic dependency installation
is used by production compaction.

```text
/compact snapcompact
/compact summary
```

A strategy argument applies to that pass. `/compact` uses the configured strategy.
Automatic maintenance opts in through config.json, followed by a restart:

```json
{
  "compaction_strategy": "snapcompact",
  "snapcompact_shape": "auto",
  "snapcompact_frame_size": 1568
}
```

The default strategy stays `summary`. `auto_compact` still controls automatic
maintenance. A missing helper fails explicitly for manual bitmap passes and falls
back to text summarization for automatic passes.

## Ported behavior

- Python ports upstream normalization, scope markers, tool-result merging, and
  2000/500/2000-character tool-result/argument/call caps with 60:40 head/tail
  elisions. Inline data URLs are elided atomically. Full original records remain
  recoverable. Python character caps count Unicode scalars so surrogate pairs
  are not cut; this is an intentional host-language adaptation.
- The Rust core retains font/cmap selection, the bundled font fallback, glyph
  metrics, baseline placement, fontdue rasterization, antialiasing, palette and
  indexed PNG encoding. One face covers each transcript; upstream's frequency
  admission permits at most 5% missing glyphs to become `?`. The reading guide
  reports the replacement count; larger degradation triggers summary fallback.
- Normalization preserves newlines as full black cells, strips ANSI/private-use
  decorations, folds semantic symbols, and keeps renderable Unicode. CJK-heavy
  text selects `cjk16-bw` in auto mode. A suitable CJK font is still needed.
- The supported grids are `8on22-bw`, `8on16-bw`, `11on16-bw`, and `cjk16-bw`.
  The OpenAI-compatible wire defaults to `8on22-bw` at 1568px. Explicit frame
  overrides span 64–2576px; choose an edge the actual host/encoder preserves.
  The entire OMP provider catalog is not imported and model names are not used
  to guess unverified hosted profiles.
- Native PNGs are stored verbatim, with dimensions, `original` detail hints, and
  per-image estimates. The ordinary attachment resizer does not modify archive
  frames. Provider conversion forwards these hints and bytes unchanged.

## Archives and budgets

Group partitioning keeps the latest user request, latest complete exchange, and
recent tail live. Tool-call/result batches are not split. Short histories with
nothing eligible are unchanged.

A default HQ page has 196×71 cells. One page of serialized text is retained at
each chronological edge; the middle becomes images. An archive that fits the text
edges needs no frames. Reading instructions identify roles, dimensions, newline
markers, elisions, and the exact source path.

V2 sources under `<state-dir>/archives/<hash>.json` retain original `messages`, full
serialized `text`, original image references, and renderer/profile metadata.
Sources are hash-checked and bounded to 16 MiB. Version 1 sources remain readable.
Frames use the existing attachment store. Resume/fork preserve references;
recompaction and switching back to summaries reconstruct original records rather
than serializing old screenshots.

Archive images have a separate budget of eight, sharing the sixteen-image context
cap with other images. Ordinary drafts remain limited to four attachments.
Generated frame base64 is capped at 3 MiB. Oversized archives fall back instead of
silently dropping pages. The native bridge additionally bounds normalized source
and render geometry. Unlike OMP's larger foveated archive planner, this port uses
strict refusal at Logician's smaller budgets.

Per-page token estimates use frame dimensions and the upstream OpenAI `original`
patch rule. They are estimates, not this endpoint's actual vision token count;
provider usage refreshes measured context on the next request. A pass must reduce
estimated context and fit below the pressure threshold when the window is known.

## Recovery and limits

Rendering runs off the input event loop. Cancellation or a context edit before
commit preserves active context. A cancelled render can leave unused immutable
files; it does not delete existing files. Snapshots retain rollback until the
provider accepts them. HTTP 400, 413, or 422 can restore prior context, including
new user input, and suppress repeated automatic bitmap attempts for that model.

Known text-only models fall back. Unknown capability is not a guarantee: this is
an explicit opt-in. Llama.cpp properties are used when they report vision support.

The native port matches the upstream renderer in the tested cases. That does not
make image-only exact recall dependable: on three generated inputs the port and
upstream both scored 6/9 on the configured Qwen endpoint. A separate continuation
check recovered all four elided values from source using bash. The model may
still fail to notice a misread glyph, so the exact source is a recovery path,
not a universal correctness guarantee. Summarization remains the default.

## Checks

```sh
make snapcompact
make snapcompact-test
uv run --extra dev pytest -q
uv run --extra dev ruff check src tests scripts/check_snapcompact_parity.py \
  scripts/compare_snapcompact.py scripts/check_snapcompact_continuation.py
```

Python cases that need the optional renderer skip when it has not been built.
Upstream-normalization fixtures and ordinary text/image regressions remain offline.
Run the separate pixel parity and live diagnostics described in the results report
for rendering fidelity and model quality; unit test counts do not establish recall.
