# TUI palettes

Open `/theme` to preview palettes. The six dots show the prompt, assistant,
reasoning, success, warning, and error colors from left to right. Use the
arrow keys to choose a theme and Enter to apply it. Esc closes the picker.

The default dark and light themes pair blue prompts with coral assistant
labels and violet reasoning. Both keep your terminal's background color.

Each bundled theme defines its own speaker accents, reasoning color, syntax
colors, input border, and separate code and tool surfaces. Light themes use dark
ink on pale surfaces; dark themes retain their namesake palette with readable
secondary text and visible borders.

The composer uses `inputBarBorder` for both horizontal rules, `prompt` for the
prompt glyph, and `inputText` / `inputPlaceholder` for its content. Bundled
palettes use neutral gray rules and reserve accent colors for the prompt and `userLabel`.
These colors update immediately when switching themes, including Bash/Python
mode colors in multiline input. Custom themes can set each token independently;
`inputBarBorder` falls back to `border` when omitted.

`canvas` records the intended terminal background. The TUI leaves the terminal's
main background unchanged. Code blocks use `canvasInset`; tool cards use
`canvasSubtle`. For the intended appearance, match your terminal background to
that theme's `canvas` value. User themes in `~/.logician/themes` take precedence
over bundled files with the same name.

The readability tests check normal and secondary block text, syntax colors, and
status colors at a minimum 4.5:1 contrast against both block surfaces. Borders
are checked at 2.5:1. Both truecolor and the renderer's 256-color conversion are
tested. Terminal dimming, custom terminal palettes, and externally supplied ANSI
output can affect the final appearance beyond these checks.

Run from the repository root:

```sh
bun test packages/logician/src/tui/__tests__/theme-readability.test.ts
```

When changing a palette, keep success/error/diff meanings consistent and adjust
foregrounds together with their surfaces. Syntax rendering uses the active
palette; the runtime's cached highlighting remains independent of theme changes.

## Syntax roles

Custom palettes can set dedicated syntax roles without changing JSON output colors:

| Token | Fallback for existing palettes |
| --- | --- |
| `syntaxKeyword` | `jsonKeyword` |
| `syntaxString` | `jsonString` |
| `syntaxComment` | `dim` |
| `syntaxNumber`, `syntaxConstant` | `jsonNumber` |
| `syntaxFunction`, `syntaxAttribute` | `jsonKey` |
| `syntaxType` | `accent` |
| `syntaxOperator` | `jsonPunctuation` |
| `syntaxPunctuation` | `muted` |

Omitting these keys preserves compatibility with older themes. All bundled
palettes are checked for syntax-role contrast in truecolor and 256-color modes.
Multiline comments/strings and soft wraps retain their token color; closing a
nested syntax span restores its enclosing color.
