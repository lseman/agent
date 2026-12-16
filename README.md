# Logician

A small Python coding agent inspired by FreeHand. One agent loop,
a bash tool, shell-accessible MCP servers, streaming output, and an append-only conversation journal.
Requires Python 3.12+, bash, and Linux or macOS.

```bash
uv sync --extra dev
uv run logician --workspace .
uv run logician --workspace . "Fix the failing tests and verify the change"
uv run logician --workspace . --jsonl "Explain this repository"
uv run logician --workspace . --resume SESSION_ID
```

By default, connects to llama.cpp at `http://100.102.123.74:8080/v1` using
`unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M`. No API key is needed for this server.
Override with `--base-url` and `--model`, or `OPENAI_BASE_URL` and
`LOGICIAN_MODEL`. For authenticated providers, set `OPENAI_API_KEY`.

## Configuration and appearance

Settings live in `~/.config/logician/config.json`, or
`$XDG_CONFIG_HOME/logician/config.json` when `XDG_CONFIG_HOME` is set. The first run creates this file
with defaults. Use `--config PATH` or `LOGICIAN_CONFIG` to choose another file.
An existing `<state-dir>/config.json` is copied to the new location only when the
new file is absent; the original is retained as a backup. `--state-dir` controls
sessions and snapshots, independently of the settings path.
See [config.example.json](config.example.json).

```json
{
  "model": "unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M",
  "base_url": "http://100.102.123.74:8080/v1",
  "theme": "auto",
  "reasoning_effort": "default",
  "show_thinking": true,
  "bash_timeout_s": 120,
  "checkpoints": true,
  "max_turns": 100
}
```

Precedence is **CLI → environment → config.json → defaults**. Connection environment
variables are `LOGICIAN_MODEL` and `OPENAI_BASE_URL`. Credentials stay in the
environment; set `api_key_env` to the variable holding your API key. Settings never
write API key values. Invalid JSON reports its filename, line and column; invalid
settings stop startup rather than silently resetting them. Writes merge under a
lock and replace the file atomically with mode 0600.

```text
/model                     # choose from the endpoint's model list
/model MODEL_ID            # switch and save a model by name
/effort                    # choose a saved reasoning effort
/effort default            # omit the API field and use the server default
/effort none               # request no reasoning, where supported
/theme                     # choose a theme
/theme light               # save light appearance; dark and auto also work
/thinking                  # toggle and save thinking visibility
```

`/model` and `/effort` take effect for the next model request. Available effort
levels depend on the server; unsupported levels may be rejected. `--model`,
`--effort`, `--theme`, `--bash-timeout`, and `--max-turns` override the saved values
for one run. `--checkpoints` and `--no-checkpoints` override the saved undo setting.
Themes color controls such as the footer, menus, dialogs and input prompt.
Conversation messages keep the terminal’s native foreground and background. Auto reads `COLORFGBG`
when available and otherwise uses dark; `/theme auto` rechecks it. Edit other
settings in the file and restart to apply them. `/status` shows its path.

The model protocol is implemented directly in `provider.py`: HTTP requests,
SSE parsing, streaming text, usage, and fragmented tool calls. There is no OpenAI
SDK dependency. `httpx2` handles HTTP connections, timeouts, and cancellation;
the same HTTP library is used by the MCP SDK. Connection failures and transient
HTTP errors retry before streaming; interrupted streams are never replayed.

When the server emits `reasoning_content` (or textual `reasoning`), its thinking
streams in a muted section above the response. The response remains rendered as
Markdown, and both stay visible above the pinned composer. Both are saved in the
session; resumed history preserves the separate `reasoning_content` field.
Headless text sends thinking to stderr and the answer to stdout. JSONL emits
separate `reasoning` and `text` events. Servers that do not expose reasoning
continue to display just the response; raw `<think>` tags are not parsed locally.

Install the `logician` command with `uv tool install .` from the repository root.
The Python implementation replaces the former TypeScript/Bun application; Bun and
Rust are no longer required. `python -m logician` is also available after installation.

The terminal uses **Rich** for streaming Markdown, syntax highlighting, command
panels, live activity indicators, and usage receipts, and **prompt_toolkit** for
the composer. Input includes persistent history, Ctrl+R history search, slash
command completion, and a context/usage footer. Enter sends; Alt+Enter inserts a
new line. While a task runs, Enter delivers your message at the next model step,
after the current response and complete tool batch. It also works when the model
is finishing its answer. `/queue MESSAGE` instead waits for the task to finish.
Press **↑ on an empty input** to take back the last pending message and its images.
A session or context command queued earlier acts as a boundary: later messages
wait behind it. Steering shares the active task's file checkpoint and turn limit.

Type **@** to complete workspace files and directories, including quoted paths
with spaces; references stay as paths for the model to read. Long bracketed pastes
collapse in the input and expand when sent. **Ctrl+G** or **Ctrl+X Ctrl+E** opens
the full draft in `$VISUAL` or `$EDITOR`; save and exit to return to the input.
Editor failures preserve the original draft. These are also the terminal libraries used by
[FreeHand](https://github.com/microsoft/FreeHand/blob/main/pyproject.toml).

The status bar stays on one row: activity, model, measured context tokens versus
the served window, input/output totals (`↑` / `↓`), generation speed, cached tokens,
and elapsed time. It drops secondary details on narrow terminals; `/status` shows
them all. The context count is the **last measured request** (prompt plus generated
tokens), including provider tool overhead. It refreshes on the next request after
context edits. Before a measurement, the count is unknown; character counts are a
fallback for servers with no context metadata. llama.cpp's `/props` or served
model `n_ctx` supplies the window; training-window sizes are never used.
`--context-window NUMBER` overrides discovery. Speed comes from the server's
`predicted_per_second` timing, and cached tokens come from its usage counters.

The composer and status bar stay pinned at the bottom while the model thinks,
streams replies, and runs commands. You can keep drafting; Enter steers the active
task at its next model step. Ctrl+C interrupts the active task
and preserves your draft. PageUp/PageDown scroll the transcript; Ctrl+End follows
the newest output again. On exit, the visible transcript returns to normal terminal
scrollback. The on-screen transcript retains up to one million characters; the
session journal retains the full conversation.

[Terminal preview](docs/terminal-preview.svg) (sample conversation).
Regenerate with `uv run python scripts/preview.py`.

The interactive interface supports `/help`, `/context`, `/compact`,
`/status`, `/tools`, `/mcp`, `/skills`, `/skill`, and `/exit`.
Consecutive commands fold into a summary such as "Ran 6 commands · 1 failed".
Failed commands keep their details visible. **Ctrl+O** or `/tools` switches earlier
and future command groups between compact and expanded; `/tools hide` and `/tools show`
hide or restore them. `/thinking` toggles thinking throughout the retained
transcript. `/search TEXT` opens hidden blocks, highlights matches, and jumps to
the last matching line. PageUp/PageDown browse; Ctrl+End follows new output.
`/copy` copies the last answer; `/copy code [NUMBER]` copies a fenced code block.
Clipboard support uses an installed native clipboard command or terminal OSC52
(terminal support required). `/open PATH[:LINE]` opens a file with `$VISUAL` or
`$EDITOR` and restores the terminal interface when the editor exits.
Ctrl+C interrupts the current turn and stops the running command; Ctrl+D exits.
Text streams to stdout, command activity to stderr. With `--jsonl`, stdout contains
only versioned JSON events, including text, tools, token usage, elapsed time,
context characters, errors, and completion. No cost estimate is invented for
endpoints that do not supply pricing.

Commands execute directly with your account's filesystem and network permissions.
Use a container or restricted account when isolation is needed. The workspace's
root `AGENTS.md` is included in the prompt. Home skills are discovered as described
below. There are no approval prompts.

The model sees one tool: `bash(command, timeout_s=120)`. Commands return their
exit code and output. `timeout_s` accepts 1–86,400 seconds; timeouts and cancellation
terminate the process group, allowing up to five seconds for clients to clean up
before force-killing survivors. Commands start in the workspace and do not share
shell state. Each result contains a bounded 16 KiB preview (beginning and end for larger output)
and an `output_path` pointing to the complete raw combined stdout/stderr log.
Logs are private files under `<state-dir>/sessions/<session-id>/outputs/`, persist
across resume and remain available after interruption. Standalone shell instances
use `<state-dir>/outputs/`. The expanded terminal view reads up to the last 1 MB
from the log; use the displayed file path for larger output. Missing logs fall back
to the journal's saved preview.

Sessions live under `$XDG_DATA_HOME/logician-python/sessions`, or
`~/.local/share/logician-python/sessions`. Override with `--state-dir`. Each line
is a committed transaction; complete assistant/tool batches are stored together.
A torn final write is discarded on recovery. Concurrent writers are rejected.
Sessions are bound to their original workspace. `/compact` records a summary as
the active context while retaining previous records in the journal. These are
Python sessions; existing TypeScript sessions are not imported. The data directory
keeps its original `logician-python` name so existing Python sessions, images, and
MCP configuration remain available.

## Your own shell commands

Start an input with `!` to run a command yourself:

```text
!git status --short         # hold output for your next message
!!python scratch.py         # show output without sharing it with the model
```

These commands run without an inference request. Shared output enters the journal
only when you send the next model message; private output stays in the terminal.
Switching sessions discards unshared output. Commands use the workspace and saved
bash timeout, stream output, and can be interrupted with Ctrl+C. They wait behind
an active task so shell execution and undo checkpoints do not overlap. Each user
shell command also gets a file checkpoint when undo is enabled. Pending draft
images are kept for your next model message.

## Sessions and context

```text
/sessions                  # browse this workspace's conversations
/sessions parser           # search names and complete conversation journals
/rename Parser repair
/fork Alternative approach
/new Another task
/resume ID_OR_UNIQUE_PREFIX_OR_NAME
/context
/compact
```

Session names and forks are durable. Forks preserve the original journal, including
history removed from active context. Resume redraws up to 500 recent journal
messages; the on-screen transcript remains bounded. Session switching and file
commands wait for the active task.

Following FreeHand, each session has a separate editable file at
`<state-dir>/sessions/<id>.context.json`. It contains a plain JSON array of active
messages, excluding the fixed system instructions. The model edits that file with
bash to summarize, remove, or reorganize context. `/context` opens it in `$VISUAL`
or `$EDITOR`; saved edits are validated and adopted when the editor exits.

Edits are adopted before model requests and after tool batches. Calls must remain
paired with their results, and the current completed batch is retained when a
mid-turn edit is adopted. Invalid JSON, unsupported message fields, broken tool
pairs, and missing images are rejected without replacing the working context.
The rejected file is preserved as `<id>.context.rejected.json`. If the model API
rejects an adopted edit with HTTP 400, 413, or 422, the previous context is restored
with a note for the agent. Pending rollback state survives resume. The append-only
journal preserves earlier messages and accepted edits; forks preserve that history.
The model also sees its last measured runtime meter. `/compact` remains an explicit
convenience command; there is no automatic compaction threshold.

## Images

Paste an image with **Ctrl+V**, or drag image files into the input. Images are
added to your draft; write your message and press Enter. The status bar shows the
pending image count. **Alt+Backspace on an empty input** clears draft images.
Clipboard image paste uses `wl-paste` on Wayland or `xclip` on X11. Drag-and-drop
uses the terminal's bracketed paste of local file paths; if a terminal inserts a
plain path instead, press Enter on that path to add the image to the draft.

Images stay with the message when sent or taken back. Changing sessions clears
unsent images. Image labels and dimensions appear in the transcript; terminal
raster-image rendering is not implemented.

The agent can inspect a screenshot it created by appending a user observation to
the editable context file:

```json
{
  "role": "user",
  "content": "Inspect this screenshot",
  "images": [{"path": "/absolute/path/to/screenshot.png"}]
}
```

Use this object as an entry in the existing message array. Relative image paths
resolve from the workspace. At the next boundary, paths are replaced with stored
image references and actual image parts are sent to the model. No additional
model-facing image tool is needed. MCP image blocks and embedded image resources
are saved by the CLI and returned as file paths; add those paths to context in
the same way to inspect them.

Images are validated and normalized with Pillow: PNG, JPEG, WebP, and GIF (first
frame), up to 16 MiB and 32 megapixels on input. EXIF orientation is applied,
metadata is stripped, and images are resized to a maximum 2,048-pixel side and
8 MiB encoded size. Up to four images per message and sixteen in active context
are supported. Remove older references from the context file when needed.

Normalized images live under `<state-dir>/attachments` by content hash. Journals
and context files contain small references rather than base64. Images survive
source-file deletion, resume, and fork as long as the attachment store is retained.
The provider builds OpenAI-compatible `image_url` content parts containing the
actual bytes. Remote URLs are not fetched automatically. The server must support
vision with its multimodal projector loaded; the configured llama.cpp endpoint
has been verified with real image input.

## Change review and undo

```text
/diff                      # last task's captured changes
/diff list                 # saved task IDs and titles
/diff TASK_ID              # review an earlier task (unique prefixes work)
/undo                      # undo the latest remaining task; repeat to go back
/undo TASK_ID
```

Workspaces are checkpointed before and after each task, including ordinary folders
without a Git repository. Git must be installed for snapshots. A private repository
provides Git ignore handling in ordinary folders; it never creates `.git` in your
workspace. Existing repositories and their indexes are never modified. Dirty files already present at task start are the baseline. Undo checks
every affected file against its completed checkpoint before restoring anything;
later edits and missing/corrupt backups cause refusal. Later unrelated files are
left alone. File contents and modes are restored; symlink targets are not read.
Snapshots persist across resume under `<state-dir>/checkpoints`. History is shared
by sessions using the same resolved workspace, so `/diff list` includes those tasks.
Repeat `/undo` to step backward through completed, not-yet-undone checkpoints.
Existing checkpoints from the earlier per-session layout remain readable when
resuming their session. Checkpoints are disabled when the workspace is your home
directory.

Review covers tracked and nonignored files within the workspace, with a 2 MiB
per-file limit, approximately 32 MiB per snapshot, and at most 5,000 files. Runtime
state, settings, caches, and generated indexes are excluded, and skipped files are reported by
`/diff`. Directory/file type replacements can cause a conservative undo refusal.
Changes made concurrently during a task are part of its before/after snapshot;
`/diff` shows what would be restored. File restoration is atomic per file, not a
filesystem-wide transaction. Outside-workspace and ignored changes are not undone.
Use `--no-checkpoints` to disable snapshots. Review/undo wait for the active task.

## Skills

Skills are discovered from `~/.agents/skills` at startup, including nested folders
such as `python/python-implementation/SKILL.md`. Symlinked skills are supported;
aliases and directory cycles do not create duplicate entries. Hidden folders and
build/cache directories are skipped. Missing skill directories are harmless.

Following [FreeHand's approach](https://github.com/microsoft/FreeHand/blob/main/src/freehand/session.py),
the model receives a catalog of names, descriptions, and absolute file paths.
It reads the relevant `SKILL.md` with bash when a task matches the description.
Full skill bodies are not added to every request, and no new tool is needed.

```text
/skills
/skills reload
/skill python-implementation Fix the parser and verify it
$python-implementation Fix the parser and verify it
```

Explicit `/skill NAME [task]` and `$NAME` invocations load the full instructions
into that user message and preserve them in the session journal. The skill's
directory is included so references and scripts resolve correctly. Skills with
`disable-model-invocation: true` are omitted from the automatic model catalog but
remain available for explicit invocation. If names collide, use the relative path
shown by `/skills`, such as `/skill python/python-implementation ...`.

The frontmatter reader handles the skill format's scalar `name`, `description`,
and `disable-model-invocation` fields, including quoted and multiline descriptions;
it is intentionally not a general YAML parser. Skills without metadata use their
directory name. `/skills reload` refreshes metadata; instructions are read from
disk when explicitly invoked. Scripts are run only if the model chooses to run them.

Override the root with `--skills-dir PATH`, or turn discovery off with `--no-skills`.
Project skill directories are not automatically included. In headless mode, quote
`$NAME` to keep your shell from expanding it:

```bash
uv run logician --workspace . '$python-implementation Fix the parser'
```

## MCP servers

Connect local servers over **stdio** or remote servers over **Streamable HTTP**
using the [official Python MCP SDK](https://github.com/modelcontextprotocol/python-sdk).
Start with [mcp.example.json](mcp.example.json), replacing the executable and
server path with your server's launch command:

```json
{
  "mcpServers": {
    "local": {
      "command": "/absolute/path/to/python",
      "args": ["/absolute/path/to/server.py"]
    },
    "remote": {
      "url": "http://127.0.0.1:8000/mcp"
    }
  }
}
```

```bash
uv run logician --workspace . --mcp-config ./mcp.json
```

MCP servers can also live under `mcp_servers` in the shared `config.json`:

```json
{
  "mcp_servers": {
    "local": {"command": "python", "args": ["/path/to/server.py"]}
  }
}
```

An explicit `--mcp-config` takes precedence. The earlier `<state-dir>/mcp.json`
format remains a fallback when `mcp_servers` is absent from config.json. A present
empty `mcp_servers` object disables that fallback. Workspace configuration files
are loaded only when explicitly passed.

The model sees **only bash**, even with MCP configured. It receives the enabled
server names and shell command syntax; schemas are fetched only when requested:

```bash
logician mcp add local -- python /path/to/server.py
logician mcp add docs --url https://example.com/mcp --header 'Authorization=Bearer ${DOCS_TOKEN}'
logician mcp list
logician mcp tools local
logician mcp tools local add
logician mcp call local add '{"a": 4, "b": 5}'
logician mcp remove local
```

`add` saves a server without connecting. Use `--env NAME=VALUE`, `--cwd PATH`,
`--timeout SECONDS`, and `--connect-timeout SECONDS` as needed; put stdio commands
and their flags after `--`. Environment references are stored literally when
single-quoted and expanded at call time. An existing name requires `--replace`,
which replaces that server's entire entry. `remove` deletes only the named entry.

Edits are validated and merged under the settings lock, preserving other servers
and preferences. By default they go to `~/.config/logician/config.json`; servers
from a legacy fallback file are preserved on the first edit. An explicit
`--mcp-config` edits that file instead. `--config` chooses a different shared
settings file. Open sessions refresh server names before the next model request;
`/mcp` also refreshes the displayed names.

These commands work without a model connection. `list` reads configuration without
connecting. `tools` and `call` connect only to the named server and close it on
completion; stdio servers start fresh for each command. Output is JSON, and tool
or connection failures return a nonzero exit code. `/mcp` shows configured names
and the command syntax. Native model-facing MCP schemas and `search_tools` have
been removed.

Inside the agent's shell, the workspace, state directory, and explicitly selected
MCP configuration are inherited, even after `cd`. Outside a session, supply options
before the action, for example:

```bash
logician mcp --config ./config.json --workspace . tools local
```

Stdio entries accept `command`, `args`, `env`, and `cwd` (relative to the workspace;
the workspace is the default). The child inherits the process environment, with
`env` overrides. HTTP entries accept `url` and `headers`. Values in arguments,
environment overrides, and headers can reference `${ENVIRONMENT_VARIABLE}`;
missing variables produce a server connection error. Optional `timeout` controls
tool calls (60 seconds by default), `connectTimeout` bounds startup and discovery
(10 seconds), and `disabled: true` skips a server. Each CLI invocation rereads configuration.
The enabled server names refresh before model requests.

Local server stderr is saved under `<state-dir>/mcp-logs/<server>.log`, keeping it
out of the pinned terminal and JSONL stream. Tool errors are returned to the model;
Ctrl+C cancels an active request. Results include text, structured JSON, and image
references, with a 64 KiB text capture limit. Each image reference includes a local
`path`; the model can add it to the editable context as shown above. Image bytes use the attachment store;
unsupported audio/video blocks are represented by notices.
This implementation exposes MCP **tools**; resource browsing, prompt menus,
interactive OAuth, and legacy SSE transport are not implemented.

No plugins, subagents, retrieval, browser, or compatibility facade. Context is
managed explicitly with `/compact` or edits to the active-context file; an over-window
provider error preserves the session. `--max-turns` bounds each
task (default 100). A stopped task can be resumed with its session ID.

```bash
uv run pytest -q
uv run ruff check src tests
```
