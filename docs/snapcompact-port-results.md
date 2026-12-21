# SnapCompact port: implementation and verification

The core port is implemented against Oh My Pi **v19.8.6**, revision
`d2bc257862d32a378efb5d776714949235aa3153`. It uses Python for the host pipeline
and an adapted copy of the actual upstream Rust glyph rasterizer. Production
compaction does not require Bun or the upstream npm package.

## Fidelity checks

The pinned npm package was used as an independent executable reference on the
same host and fonts:

- Normalization matched on all eleven diagnostic inputs.
- Decoded RGBA pixels and dimensions matched on all nine renderable inputs,
  including multiple-page text and a dim span crossing page boundaries.
- Both implementations refused the two inputs the installed fonts could not
  cover within the 5% fallback threshold. These are matching refusals, not
  successful CJK rendering claims.
- Scope serialization, tool call/result merging, head/tail caps, and four atomic
  data-URL elision cases match committed upstream-generated fixtures.
- PNG compressed bytes can differ while pixels match. Native bytes are stored
  verbatim afterward, including dimensions and the `original` detail hint.

[Pixel parity report](evaluations/snapcompact-port-pixel-parity.json).
The Rust tests also cover bundled-font rendering without installed fonts, cmap
selection, malformed glyph indices, wide-cell layout, height bounds and budgets.

## Live Qwen recall

All cases used the same endpoint/model, generated transcript, question, and
settings as their paired upstream reference. Each input contained 30,866 characters
and three exact values. Temperature was zero and thinking disabled.

| Seed | Plain text | Port | Actual upstream |
| --- | ---: | ---: | ---: |
| 0 | 3/3 | 3/3 | 3/3 |
| 1 | 3/3 | 1/3 | 1/3 |
| 2 | 3/3 | 2/3 | 2/3 |
| 3 | 3/3 | 2/3 | 2/3 |
| 4 | 3/3 | 2/3 | 2/3 |
| Total | 15/15 | 10/15 | 10/15 |

Reports: [seed 0](evaluations/snapcompact-port-qwen-seed-0.json),
[seed 1](evaluations/snapcompact-port-qwen-seed-1.json),
[seed 2](evaluations/snapcompact-port-qwen-seed-2.json),
[seed 3](evaluations/snapcompact-port-qwen-seed-3.json),
[seed 4](evaluations/snapcompact-port-qwen-seed-4.json).

Across all five seeds the port and upstream returned the same answers, and each
bitmap request reported 4,765 prompt tokens. Plain text used about 5,324 prompt
tokens. The bitmap misses are exact-value OCR misreads shared with the pinned
upstream renderer, not port divergences. This is
limited diagnostic evidence, not a general recall, cost or performance guarantee.
The original 0/3 prototype result should not be attributed to this renderer.

A separate live Agent/Shell continuation check archived generated history,
elided the middle of an old tool result, then requested four exact values. It
recovered **4/4** by reading the durable archive source through bash.
[Continuation report](evaluations/snapcompact-port-continuation.json).
The recorded temporary paths no longer exist; reproduce with the script below.
This checks source recovery, not a guarantee that a model always notices OCR errors.

## Offline and packaging checks

- 329 Python tests passed with the optional renderer built.
- 12 Rust tests passed, including adapted upstream tests.
- Ruff, rustfmt and Clippy with warnings denied passed.
- Python source distribution and wheel build succeeded with Rust sources, lockfile,
  font, rule table and licenses included.
- An isolated production-only wheel environment built its own helper from the
  packaged sources and created bitmap pages without Bun or the MCP SDK.

## Reproduce

```sh
make snapcompact
make snapcompact-test
uv run --extra dev pytest -q
```

Install the pinned reference separately, outside production dependencies:

```sh
reference_dir=$(mktemp -d)
bun add --cwd "$reference_dir" --exact @oh-my-pi/snapcompact@19.8.6
cp scripts/snapcompact-reference.ts "$reference_dir/reference.ts"
uv run --extra dev python scripts/check_snapcompact_parity.py \
  --reference-renderer "$reference_dir/reference.ts" \
  --output /tmp/snapcompact-parity.json
```

For each desired seed, run the opt-in three-request live comparison:

```sh
uv run --extra dev python scripts/compare_snapcompact.py \
  --base-url http://YOUR_LLAMA_SERVER:8080/v1 --model YOUR_VISION_MODEL \
  --reference-renderer "$reference_dir/reference.ts" --seed 0 \
  --output /tmp/snapcompact-recall.json
```

For a live continuation with generated state and source recovery:

```sh
uv run --extra dev python scripts/check_snapcompact_continuation.py \
  --base-url http://YOUR_LLAMA_SERVER:8080/v1 --model YOUR_VISION_MODEL \
  --output /tmp/snapcompact-continuation.json
```

These diagnostics explicitly use the selected endpoint. The continuation check
can issue shell reads in a temporary generated workspace. It requests no workspace
edits. They do not use existing sessions or change installed configuration.

## Fixture continuation

The fixture task asks Qwen to create a JSON regression fixture from the previous
investigation without mentioning retrieval in the new request. The ordinary archive
header still describes the source. The experimental hybrid adds up to twelve short
uppercase key/value lines extracted from generated tool logs. In this synthetic
case those lines include all four answers.

| Run | Correct fields | Usage reports | Prompt tokens summed | Generated tokens | Elapsed |
|---|---:|---:|---:|---:|---:|
| [Archive](evaluations/snapcompact-fixture-archive.json) | 4/4 | 4 | 55,611 | 1,196 | 12.17 s |
| [Hybrid](evaluations/snapcompact-fixture-hybrid.json) | 4/4 | 4 | 56,954 | 1,184 | 11.60 s |
| [Archive 2](evaluations/snapcompact-fixture-archive-2.json) | 4/4 | 4 | 66,210 | 880 | 9.85 s |
| [Hybrid 2](evaluations/snapcompact-fixture-hybrid-2.json) | 4/4 | 2 | 23,347 | 351 | 4.69 s |

Each variant ran twice on Qwen4-35B-A3B with low reasoning effort. Only the
second hybrid run skipped the archive read. The second pair used stricter
scoring for valid JSON and successful reads. The source-use indicator checks
for a command naming the archive file and a corresponding successful result
containing at least one recorded value. It may miss
indirect reads. Prompt sums include cached prefixes. These runs establish no
latency or quality advantage. Hybrid remains confined to this diagnostic.

Run the fixture comparison in a disposable environment with a trusted endpoint.
The model has shell access and creates a file in the generated workspace.

```sh
for variant in archive hybrid
do
  uv run --extra dev python scripts/check_snapcompact_continuation.py \
    --base-url http://YOUR_LLAMA_SERVER:8080/v1 --model YOUR_VISION_MODEL \
    --task fixture --variant "$variant" --output "/tmp/fixture-$variant.json"
done
```

## Remaining limits

Keep `summary` as the default. The core port matches the tested upstream path,
but image-only exact recall on this model is still unreliable. Broader coding
continuation evaluations and model-specific profiles remain project work.

Logician adapts the upstream pipeline to its own smaller image budgets and
OpenAI-compatible provider. It exposes four grayscale grid profiles with explicit
frame-size overrides, not the complete OMP provider catalog or legacy color/doc
variants. It refuses over-budget archives and uses text fallback instead of
silently evicting frames or importing the larger foveated planner. These choices
are documented in the design and do not change the pinned glyph rasterizer.
