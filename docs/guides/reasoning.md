---
title: Reasoning and Inference
description: Provider defaults, thinking levels, inference presets, and structured reasoners.
---

# Reasoning and Inference

The coding session exposes inference presets and model-native thinking. Advanced
reasoning strategies are available through an optional explicit-tool extension.

| Control | Purpose | Default |
|---|---|---|
| Inference mode | Sampling parameters sent to the provider | `none` (**Provider**) |
| Thinking level | Provider-specific reasoning effort | `off` |
| Advanced reasoning | Optional `reason` tool using a separate backend | Extension absent |

## Inference modes

`none` leaves provider sampling parameters untouched. Other presets include `auto`, `thinking-general`, `thinking-coding`, `instruct-general`, `instruct-reasoning`, `instruct-coding`, `deterministic`, `creative`, and `analytical`.

Open the selector with `/mode` or `Ctrl+M`/`Alt+M`. `/inference-mode-cycle` advances through presets.

## Thinking level

Supported values are `off`, `minimal`, `low`, `medium`, `high`, and `xhigh`. Availability depends on the selected model; Logician clamps unsupported levels when models change.

Use `/thinking <level>` or the settings overlay. Thinking level is independent of whether reasoning text is collapsed, summarized, or expanded in the transcript.

## Structured reasoners

Reasoners execute only when the optional `reason` tool is called, using the
extension's configured backend. They do not run before ordinary coding turns.
Available strategy IDs include `ssr`, `tot`, `got`, `reflexion`, `self_consistency`,
`best_of_n`, `auto_cot`, `in_context_cot`, and `cover`.

Configure `createReasoningExtension` as described in the
[extension guide](./plugins.md). Its backend is independent of the coding model
selector and token accounting. Old `reasoner`/`reasonerConfig` settings and
`/reasoner` controls no longer activate strategies. Native thinking levels and
sampling presets remain available without an extension.

## A practical starting point

Keep Provider mode, thinking off, and no structured reasoner until a task benefits from tighter sampling or additional deliberation. For an ambiguous design decision, try `tot`; for revision after a failed attempt, try `reflexion`; for output diversity with selection, try `best_of_n`.
