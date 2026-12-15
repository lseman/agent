---
title: Terminal UI
description: TUI features, keybindings, layouts, and terminal compatibility.
---

# Terminal UI

The Logician TUI is designed for real terminal environments — SSH sessions,
tmux, and local terminals. Its layout adapts to narrow terminals while keeping
the transcript, composer, and current execution state visible.

Startup shows a compact summary of the active agent and model, workspace,
shortcuts, and loaded integrations. Skill commands, integration notices, and
startup-hook messages appear below the summary when present.

## Layout

```text
› Check the parser tests.

◆ Logician
  I found the failing boundary and updated the parser.

  ✓ read src/parser.ts done                                         18ms

──────────────────────────────────────────────────────────────────────────
  › Ask Logician…
──────────────────────────────────────────────────────────────────────────
● READY · workspace · sandbox code       act · exec: minimal         local
```

Prompts and replies share a left edge. Bundled themes use gray lines above
and below the composer. Custom themes can override `inputBarBorder`.
The footer groups workspace details on the left and model information on
the right. It hides missing cache telemetry and inactive thinking mode.
The `graphician` and `fffgrep` footer widgets are available as opt-ins.

The main transcript is scrollable. Tool activity is rendered as compact cards
that can be focused and expanded, while longer-lived workflows can open a work
surface or fullscreen overlay without replacing the conversation. An empty
session shows project-aware starting actions; typing `/` opens the searchable
command palette, `@` starts file mention completion, and internal resource
URLs (`skill://`, `memory://`, `local://`, `log://`, `ssh://`) get inline
completion as you type the token before the cursor.

## Keybindings

| Key | Action |
|---|---|
| `Enter` | Submit instruction |
| `Ctrl+E` | Send the draft now, or flush queued steering when the composer is empty |
| `Esc`, `Esc` | Clear the composer, then safely interrupt the active turn and restore its prompt |
| `Ctrl+C` | Immediately request interruption |
| `Ctrl+O` | Expand or collapse all tool results |
| `Alt+J` / `Alt+K` | Focus the next or previous tool result |
| `Alt+Enter` | Expand or collapse the focused tool result |
| `Ctrl+L` | Open the model selector |
| `Ctrl+S` | Open the session manager |
| `Ctrl+K` | Cycle the sandbox command/device profile |
| `Ctrl+P` | Toggle plan/act permission mode |
| `Ctrl+I` | Toggle autonomous/minimal execution policy (enhanced keyboard protocol) |
| `Ctrl+M` / `Alt+M` | Open the inference-mode selector |
| `Ctrl+G` | Jump to a file in the current working set |
| `Ctrl+Shift+T` | Cycle the thinking display mode |
| `/` | Open command palette |
| `/help` | Show the live command reference; `/help session` browses a category and `/help /theme` shows command usage, subcommands, and examples |

## Goals, Auto, and sandbox commands

`/goal <objective>` starts work immediately and checks the outcome after each
agent turn using the configured provider and actual conversation/tool results.
For example, `/goal fix the failing parser tests or stop after 5 turns` sets a
five-turn budget; the default is 50. Use `/goal status`, `/goal pause`,
`/goal resume`, or `/goal clear` to control it. Interrupting pauses the goal and
cancels its work. The explicit `/goal pause` command waits for its queued paused
checkpoint save before returning; storage failures produce a warning. A blocked
run or a request for user input pauses it too. Goals
are saved per conversation under `.logician/goals` and restore paused; returning
to a saved session never starts unattended work. The last evaluator finding and
its turn number survive pause/restore separately from status messages. Resuming
includes that historical checkpoint and asks the agent to revalidate it against
current state. Fresh and restored findings are bounded, quoted evidence; they
do not change the original objective or grant new permissions. Attempt counts are saved before admitted turns begin. If a save
fails, active goal work pauses; restore storage access and use `/goal resume`
to retry. It does not automatically resume when storage becomes writable.
Completion is a model judgement
from bounded recent evidence, including explicit tool outcome flags, so review
the reported verification results. Completion checks have a 15-second default
wall-clock deadline; expiry pauses the goal. Pause or interruption releases a
pending completion check, and a late response cannot mark the paused goal achieved.

`/auto status` explains the execution mode and iteration limit. `/auto on` enables
the harness's built-in continuation and verification policies, subject to their
individual settings; `/auto off` selects Minimal. `/auto toggle` switches modes.
The TUI saves changes to the execution preference. Changes apply to the next
submitted turn; the active run retains its starting policy. Permissions and
sandbox settings remain independent. A saved `/goal` has its own
turn budget and explicit pause/resume controls.

`/sandbox echo "hello world"` or `/sandbox run <command>` executes the complete
shell expression directly, with no model request. `/sandbox profile code` selects
a profile for this runtime; `/sandbox status` reports its scope and Bubblewrap
availability. Profiles are `none` (host execution), `code` (read-only host and
workspace, private writable temporary files and home, no network, private
process namespace), and `full` (the same filesystem policy with additional
namespaces). Isolated profiles use a small inherited environment without provider
API credentials, hide the host `/run` directory and its D-Bus or container-daemon
sockets, and fail closed when Bubblewrap cannot run. They still expose the rest
of the host filesystem for reading, including any Unix sockets stored there;
this is not a secret-files isolation boundary. The default command timeout is
60 seconds, and interruption terminates the child process group. The sandbox
tool's numeric `timeout` field accepts 0.001–2,147,453.647 seconds; the registry
adds 30 seconds of cancellation grace within the timer limit. Invalid types or
out-of-range values are rejected before command execution.

The explicit `none` profile executes without checking Bubblewrap. Its result
metadata omits Bubblewrap availability/path rather than implying a probe ran.

`/sandbox status` refreshes the executable/version probe, so installing or
replacing Bubblewrap can be detected without restarting Logician. Concurrent
status requests share a probe already in progress. This reports binary/version
availability; actual namespace setup is attempted when a sandbox command runs.

The footer's `sandbox` indicator applies to `/sandbox` and the `sandbox` tool.
Ordinary tools such as bash, Python, MCP, and file editing use their own execution
and permission policies. Sandbox profiles are user controlled; model arguments
cannot select a weaker profile.

## Terminal compatibility

Works with any VT100-compatible terminal:
- `xterm`, `gnome-terminal`, `konsole`, `alacritty`, `kitty`
- SSH sessions (local or remote)
- tmux and screen
- Windows Terminal

## Input modes

Tool headers use `▸` for collapsed output and `▾` for expanded output. Click a
card to toggle it and move keyboard focus to that tool. `Alt+J` and `Alt+K`
move focus, and `Alt+Enter` toggles the focused card. `Ctrl+O` expands or
collapses all tools and resets individual expansion choices. An individual
card can still be collapsed after expanding all tools.

Rule reminders appear as violet cards with the rule name, source, and instruction.
Rules that interrupt generation use amber cards marked `RULE INTERRUPT`.
The display hides the XML envelope and summarizes enforcement boilerplate while
preserving the full rule instruction sent to the model.

- **Normal** — type instructions naturally
- **Steering** — press `Ctrl+E` during a turn to interrupt and steer now
- **Paste** — pasted text is processed as a single instruction
- **Bash** (`$` prefix) — input bar highlights in bash mode color
- **Python** (`$` with Python prompt) — input bar highlights in Python mode color

During active work, Enter queues a message. Ctrl+E interrupts the current request
and applies the draft immediately. With an empty composer, Ctrl+E sends all queued
steering now. Clicking a steering row sends that entry once. Other queued steering
and follow-ups survive the interruption. A delivered correction appears in the
transcript before the replacement reply. Ctrl+Q opens the live queue manager.

Escape first dismisses an open dialog or completion popup. In the composer,
Escape clears a draft and a second press interrupts the run. Ctrl+C interrupts
immediately. Dismissing a permission dialog denies that request.

Queued steering is checked before each top-level tool starts. Once steering is
received, active calls finish and unstarted calls return explicit skipped
results. The next model request receives the updated instruction after those
results. Nested calls inside a running tool finish with that tool. Follow-ups
retain their normal idle-time delivery. Immediate steering with `Ctrl+E` still
uses cancellation.

The input bar uses theme-aware color caching: mode colors, placeholder text, and clipping indicators are re-rendered only when the theme or width changes, reducing flicker during rapid typing.

## Streaming output

Provider output and tool progress stream in real time:
- Thinking content appears when the provider exposes it and thinking is enabled
- Tool calls show before execution
- Results display immediately after completion
- Tool cards remain compact by default and can be focused or expanded with the
  keybindings above

## Code, files, and diffs

Fenced code in responses and expanded reasoning uses the same compact frame:
its header shows the language and logical line count, and open blocks show their
streaming state. Both backtick and tilde fences are supported, including longer
fences containing shorter backtick runs. Blank source rows and indentation are
preserved. Long code lines soft-wrap at the available terminal width, with ANSI
colors and Unicode graphemes carried across the wrap.

File previews have padded line-number gutters. Continuation rows leave the line
number blank, so a long source line remains visibly one logical line. Collapsed
previews highlight only their visible prefix. Diffs keep addition/removal markers
in their semantic colors while preserving syntax colors and repeated spaces in
wrapped code.

Highlighting follows the active palette and updates when the theme changes.
Unknown language labels remain readable as plain code. Nix, Dart, Dockerfile,
and CMake join the common language set; extensionless build files and modern
module filename extensions are recognized. Vue, Svelte, and Astro currently use
XML highlighting rather than framework-specific grammars.

Automatic grammar detection is skipped for inputs over 12,000 characters;
explicit-language highlighting is skipped over 200,000 characters. The source
still renders as plain code. The parsing cache is bounded by both entry count
and retained text size so long sessions do not retain every historical block.

For visual review of the actual renderers in dark and light palettes:

```sh
bun packages/logician/src/tui/__tests__/preview-code-surfaces.ts /tmp/logician-code-surfaces.html
```

Open the generated HTML in a browser. This fixture renders the same response,
file, diff, and streaming surfaces as the TUI; it is not a screenshot of a live
terminal session.


## Persistent evaluation kernels

Python and JavaScript evaluation execute in host subprocesses with persistent
state in the configured workspace. Interpreter state belongs to the active
conversation: switching to a different conversation stops its kernels and starts
fresh state for later evaluations. Returning to an earlier conversation does not
restore its variables; files written to the workspace remain. Re-selecting the
same conversation preserves state. They do not inherit the `/sandbox` profile.
Direct Python commands participate in interruption and shutdown, and an active
command blocks conversation switching. Eval/workpool tools forward their execution
signals to the kernel manager. A kernel deadline or in-flight cancellation
terminates its process group and waits for closure before reporting the result.
A request cancelled before execution leaves existing state intact. Termination resets
that language’s state and rejects other pending evaluations on the same kernel;
a later call starts a fresh kernel. Runtime shutdown also waits for kernel exit.

Managed print/console output is limited to 256 KiB per evaluation; Python
stdout and stderr share this budget. Python stderr is labeled in the result,
including on failure. Exceeding
that capture limit returns an error; small later evaluations remain usable.
Kernel response frames are limited to 2 MiB. Malformed or oversized protocol
output stops the kernel and resets its state before reporting failure. These
limits protect output handling, not arbitrary memory allocation by host code.

Raw kernel stderr retains only its most recent 64 KiB, with an omission marker
when truncated. It appears as `[kernel stderr]` in subsequent results or kernel
exit errors, and is not printed chunk-by-chunk to the terminal. OS stdout/stderr
pipes are independent, so raw diagnostics may belong to earlier or background
work and may arrive with a later result. Managed Python stderr is attributed to
its actual evaluation instead.

Workpool accepts 1–32 evaluations and validates the whole batch before starting
any code. Each item requires `language` (`python` or `js`), non-empty `code`, and
an optional `timeout_ms` integer from 100 to 2,147,483,647. Unknown fields and
malformed items are errors, rather than silently skipped or coerced.

Within a workpool call, each language runs its items in input order while the
Python and JavaScript queues overlap. They share persistent language state. A
deadline resets that language kernel; later queued items restart it. Results
retain their original input positions, and any failed item marks the tool result
as an error. Interruption stops admission of queued items.

Single eval uses the same language/code/timeout validation as workpool, and its
optional `reset` field must be a boolean. Invalid arguments, kernel errors,
cancellation, and deadlines produce tool error results; successful evaluations
retain their normal output. Missing code or string-valued reset/timeout fields
are rejected before execution.

Compaction notices distinguish token reductions from completed attempts that
save no tokens. Incomplete records without valid before/after counts do not
produce a completion notice or reset the context count. The compacted indicator
is set only when the final count is lower.

The shared kernel manager admits evaluations through one FIFO gate per language.
Its default limits are four admitted calls and 32 waiting calls per language;
embedding configuration can set `maxConcurrent` and `maxQueued`. This bounds
pending requests, not CPU parallelism inside one language process.

Evaluation deadlines cover admission waiting, startup, and execution. Cancelling
or timing out while queued does not reset active kernel work. A full queue
returns an explicit error. Manager shutdown closes admission, cancels queued
requests, drains active work, and stops both language processes; further work
requires a new manager. In-flight cancellation can still reset shared language
state and affect other admitted calls on that kernel.
