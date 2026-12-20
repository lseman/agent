# SnapCompact: historical comparison before the port

The renderer has since been ported. See [current results](snapcompact-port-results.md).
The table below records the original prototype, not the current renderer.

The first Logician bitmap probe did not test Oh My Pi's implementation. It tested
our much denser Pillow bitmap font. A failure there did not establish that the
Qwen model cannot use SnapCompact.

We inspected the local Oh My Pi checkout and its current upstream source, then
installed the published `@oh-my-pi/snapcompact` **19.8.6** into a temporary directory
and called its actual `renderMany` API. No upstream dependencies were added to
Logician's production runtime at that point. The renderer was subsequently ported.

## Controlled live comparison

All three cases used the same generated 30,866-character transcript, three exact
hexadecimal test values placed at the beginning/middle/end, the same question,
and `unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M` through the same llama.cpp endpoint.
Temperature was zero, thinking disabled, and output limited to 512 tokens.
Answers were parsed as JSON and values compared for exact equality.

| Input | Frames | Exact values correct | Prompt tokens |
| --- | ---: | ---: | ---: |
| Plain text | 0 | 3/3 | 5,324 |
| Initial Logician bitmap prototype | 1 | 0/3 | 2,154 |
| Actual Oh My Pi 19.8.6 renderer | 3 | 3/3 | 4,765 |

[Saved report](evaluations/snapcompact-qwen-comparison.json).
An earlier generated input also gave text 3/3, Logician 0/3, and upstream 3/3.
These are two small recall probes, not a representative model benchmark or a
validation of long-session compaction. More frames also cost more tokens; the
aggressively compressed case's lower token count was not useful recall.

A separate temporary Pillow approximation of the larger layout scored 2/3.
Matching a grid's dimensions is not evidence of equivalent glyph rendering.

## Important implementation differences

The installed upstream package selected an **8-pixel cell advance, 22-pixel row
pitch, and 1,568-pixel frame edge**, with the `original` image detail hint. Our
renderer uses a 6-pixel bitmap font, a 14-pixel row pitch, and a 2,048-pixel edge.

Upstream resolves a font that covers its normalized text, rasterizes glyphs on a
fixed grid, and accounts for the model/provider when selecting shapes and image
hints. It collapses whitespace while preserving newlines as solid block cells.
It includes provider-aware image/token budgets, archive source reconstruction,
plain text edges, and reading instructions. These details should be evaluated as
part of the implementation, not treated as decoration around a text screenshot.

Sources:
[renderer and shapes](https://github.com/can1357/oh-my-pi/blob/main/packages/snapcompact/src/snapcompact.ts),
[native glyph rasterizer](https://github.com/can1357/oh-my-pi/blob/main/crates/natives/src/snapcompact.rs),
[reading guide](https://github.com/can1357/oh-my-pi/blob/main/packages/snapcompact/src/prompts/snapcompact-summary.md).

## Reproduce

From the Logician repository, using Bun 1.4.4 or newer:

```sh
reference_dir=$(mktemp -d)
bun add --cwd "$reference_dir" --exact @oh-my-pi/snapcompact@19.8.6
cp scripts/snapcompact-reference.ts "$reference_dir/reference.ts"
uv run --extra dev python scripts/compare_snapcompact.py \
  --base-url http://YOUR_LLAMA_SERVER:8080/v1 \
  --model YOUR_VISION_MODEL \
  --reference-renderer "$reference_dir/reference.ts" \
  --output /tmp/snapcompact-comparison.json
```

This is an opt-in live diagnostic. It sends three inference requests using only
generated test content, writes archives only in temporary storage, and does not
alter saved sessions or configuration. The adapter and package run from the
separate temporary dependency installation. The diagnostic uses llama.cpp's
thinking switch; other providers may need a different request setting.

The current port matches upstream in the tested cases, including upstream's
mistakes on additional inputs. The default remains `summary`; see the current
port report for the expanded checks and their limits.
