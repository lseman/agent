# SnapCompact port design

Reference: Oh My Pi v19.8.6, revision
`d2bc257862d32a378efb5d776714949235aa3153`.

Keep the agent, archive lifecycle, normalization, shape selection, and request
integration in Python. Adapt the upstream Rust rasterizer into a small JSON
subprocess, preserving its fontdue glyph rasterization, font/cmap selection,
embedded font fallback, palette, and PNG encoder. This avoids substituting
FreeType/Pillow glyphs for the actual renderer that passed recall checks.

The optional helper requires Rust/Cargo to build; the resulting binary has no
Bun or Node runtime. `logician snapcompact build` builds it into the selected
state directory. Development builds may use `build/snapcompact-native`. Normal
text summarization does not build or run Rust. A missing helper produces an
explicit error for manual SnapCompact and a text fallback for automatic runs.

Use the `regex` package's Unicode properties to port the JavaScript normalizer
faithfully. Rules retain upstream attribution and licenses. Pin Rust versions in
Cargo.lock and ship sources and font/license assets in Python distributions.

Keep draft attachment limits separate from generated archive pages. Preserve
native PNG bytes, dimensions, image detail hints, and estimated image tokens in
stored attachment references. Archive pages share the existing total image cap
with other images; no frames are silently discarded. Retain v1 archive readers
while adding explicit new renderer metadata to v2 source records.

Default rendering follows the existing OpenAI-compatible wire's upstream
`8on22-bw` profile at 1568px, with CJK auto selection and explicit supported shape
and frame-size overrides. Hosted provider catalog identities are not inferred
from arbitrary model-name substrings. Additional profiles must be explicit and
validated. Per-page estimates use actual frame dimensions and are distinguished
from measured usage.

Validation: compare normalized text, fitted text, pagination, geometry, and decoded
pixel matrices against the pinned package on identical inputs and fonts. Then
run exact-identifier and structured-output recall across multiple generated seeds
on the Qwen endpoint, followed by real continuation and repeated-compaction checks.
Keep text summarization as the default.
