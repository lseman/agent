# Logician

A small Python coding agent inspired by FreeHand. One agent loop,
native Bash and interactive question tools, shell-accessible MCP servers, streaming output,
and an append-only conversation journal.
Requires Python 3.12+, bash, and Linux or macOS.

```bash
uv sync --extra dev
uv run logician --workspace .
uv run logician --workspace . "Fix the failing tests and verify the change"
uv run logician --workspace . --jsonl "Explain this repository"
uv run logician --workspace . --resume SESSION_ID
logician -c
logician -c "Verify the last change"
git diff | logician -p -
```

After installing with `uv tool install .`, use `logician` directly.
`-c` or `--continue` resumes the most recent conversation in this workspace.
Empty sessions, renames and trashed conversations do not count. If no conversation
exists or the latest one is locked, Logician reports the problem. Use `-p TEXT`
for a single task or `-p -` for a prompt read from stdin. Both work with `-c`
and `--jsonl`. Include instructions with the data when piping a diff, for example
`{ echo 'Review this diff for regressions'; git diff; } | logician -p -`.

By default, connects to llama.cpp at `http://100.102.123.74:8080/v1` using
`unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M`. No API key is needed for this server.
Override with `--base-url` and `--model`, or `OPENAI_BASE_URL` and
`LOGICIAN_MODEL`. Only `https://api.openai.com/v1` uses `OPENAI_API_KEY` automatically.
For an authenticated custom endpoint, save its URL and `api_key_env` together
in [connection settings](docs/connections-context-retry.md).

### Direct Legroom compression

Enable optional context compression inside Logician, before requests go directly
to your configured model server:

```bash
uv sync --extra dev --extra legroom
uv run --extra legroom logician --legroom -p "Investigate the failing tests"
uv run --extra legroom logician --no-legroom -p "Investigate the failing tests"
```

For a standalone installation, use `uv tool install '.[legroom]'` from this
checkout. Compression defaults to off. Set `"legroom": true` in config.json to
enable it by default; either CLI flag overrides that setting for the process.
No proxy is needed. By default, Logician uses the installed Legroom package.
To use a local checkout instead, set its root directory in config.json:

```json
{
  "legroom": true,
  "legroom_path": "/home/seman/llm/legroom"
}
```

`legroom_path` defaults to `null`. It accepts `~` and paths relative to the
config.json directory, with either `legroom/` or `src/legroom/` inside the
checkout. Install Legroom's dependencies in Logician's environment (the
`legroom` extra above supplies them); the checkout's virtual environment is
not used. Invalid paths or missing dependencies stop compression with an error.
Restart Logician after changing the checkout path. `logician doctor` checks that
compression loads from the configured source, and the status panel shows whether
Legroom is on and where it loads from.

In the terminal, `/legroom` opens an **on / off** picker with the current state
selected. Use `/legroom on` or `/legroom off` to set it directly. The command
prints the resulting state and saves it for this session and new sessions;
`/status` also displays `Legroom: on` or `off`. During an active task, the change
waits in the queue until the task finishes.

Only outgoing message copies are compressed; session history, tool definitions,
and streaming responses remain intact. Compression runs off the event loop,
once per request before HTTP retries, and also applies to child-agent requests.
CCR retrieval and read-lifecycle replacements are disabled because this
integration has no retrieval tool. Existing context limits and automatic
compaction still apply. Provider metrics and request traces include Legroom's
estimated before/after token counts; billing usage still comes from the server.
An unavailable dependency or compression error stops the request with an error.

## How the agent works

![Logician runtime architecture](docs/architecture.svg)

*[Interactive version](docs/architecture.html) — click nodes for source citations and details.*

The system prompt guides the agent to inspect the workspace, preserve existing edits,
verify changes, and report failed or missing checks. The model chooses the checks.
Put project-specific instructions such as the preferred test command in the workspace
root's `AGENTS.md`. Run `/refresh` to reload that file, the skills catalog and MCP
servers together. During a task the command waits in the queue. A failed reload
leaves the previous prompt intact.

The agent runs commands through `bash`, with an explicit background option for
servers, watchers, and long builds. In interactive sessions it can also call
`ask_user` to collect decisions. Calls run in order. After a question, Logician
skips all remaining calls from that response and returns the results to the model.
This applies even if the question was dismissed or invalid. Earlier commands
remain in effect. The model must issue any further commands in a new response.
Questions open directly above the input bar: arrows or a click select a choice,
Enter confirms, Esc dismisses, and Ctrl+C interrupts. Closing the picker restores
the draft and typing focus. Model, effort, and theme pickers use the same screen.

Use [skills](#skills) for specialized workflows and [MCP servers](#mcp-servers)
for external integrations. [Sessions](#sessions-and-context) keep the conversation
and tool results available across restarts. For guidance that should apply to
every new session in a project, use `AGENTS.md`.

## Read-only subagents

In the terminal, ask Logician to delegate independent questions. For example:

> Have an explorer map session recovery and a reviewer check cancellation paths.
> Wait for both, then summarize findings with file and line references.

The model decides when to delegate. Each child uses the active model connection
and its own conversation. It receives the assignment and role, without the
parent transcript. An explorer maps behavior and a reviewer checks for problems.
Both can list directories, read text and search for literal strings. They have
no Bash, MCP, editing, questionnaire or delegation tools. They see the current
workspace as it changes, so verify findings against any edits made in parallel.

Running agents appear above the input. Click a live row for activity or a
finished row to expand its findings. These commands work during a task:

| Command | Effect |
| --- | --- |
| `/agents` | List agents for the current or most recent task |
| `/agents a1` | Show an assignment, activity and findings |
| `/agents stop a1` | Cancel one child |
| `/agents stop all` | Cancel all children while keeping the parent running |

Delegation defaults to on interactively and off in headless runs. Use
`--subagents` or `--no-subagents` to override either mode. A boolean
`subagents` in config.json sets the default for both. Set `max_subagents` to
1–4 (default 2) to limit concurrent children, independently of the parent.
Reported child tokens count toward terminal task totals.

With `"subagent_scheduling": "auto"` (default), Logician checks the server's
`/props` endpoint for `total_slots` when delegation is enabled, even with an
explicit context window. The parent and its children share that many concurrent
model requests. On a one-slot server they take turns, and Logician encourages
the parent to handle routine work directly. File reads and searches can still
overlap. The limit applies within this Logician instance. Other clients may
also use the server.

Run `/agents` to see the scheduling mode, detected capacity and child limit.
If capacity is unknown, only the configured child limit applies. Set
`"subagent_scheduling": "fixed"` to ignore server capacity and use that limit
alone. Neither mode changes the server's settings.

```sh
logician --subagents -p "Use a reviewer to check src/logician/session.py for data loss."
```

The parent delegates through Bash. These commands run inside an active
Logician task with subagents enabled.

```bash
logician agent spawn explorer 'Map the session recovery code'
logician agent spawn reviewer 'Check cancellation paths for resource leaks'
logician agent list
logician agent show a1
logician agent stop a2
logician agent wait all
```

Each command returns JSON. Command errors return a nonzero exit code.
`list` and `show` return immediately. Both `wait` and `stop` accept an ID or
`all` and report each child's final state and findings. For long investigations,
set the Bash tool's `timeout_s` to 310 when waiting. If Bash times out, the
child keeps running and the parent can wait again.

Logician sets `LOGICIAN_AGENT_SOCKET` in the task's shell to connect commands
to the parent over a private Unix socket. The socket closes when the task
ends. IDs start at a1 for each task.
Each task can start up to eight children. A child has five minutes and at most
15 turns, further limited by the parent's configured turn limit. Returning a
final answer, interrupting, or exiting cancels outstanding children. A retry
starts a fresh team. Only collected findings are available in the parent
conversation. Separate child journals live under
`sessions/<parent-id>/agents/sessions/` in the state directory, outside
the session picker. JSONL events include `agent_started`, `agent_activity`,
`agent_usage` and `agent_finished`.

The child reader skips hidden paths, symbolic links, runtime state, configured
settings files and common dependency/build directories. Searches are bounded
and can report truncated results. Regular visible workspace files may contain
sensitive data and are sent to the configured model when read. The parent
retains normal shell access.

## Configuration and appearance

Logician keeps two files in `~/.config/logician/`, or `$XDG_CONFIG_HOME/logician/`
when `XDG_CONFIG_HOME` is set. The first run creates both files.

- [config.json](config.example.json) stores preferences, model connections and hooks.
- [mcp.json](mcp.example.json) stores [MCP servers](#mcp-servers) under `mcpServers`.

Use `--config PATH` or `LOGICIAN_CONFIG` to select a settings file. Logician looks
for `mcp.json` in the same directory. Use `--mcp-config PATH` or `LOGICIAN_MCP_CONFIG`
to choose a different server file. `/status` shows both paths.

An existing `<state-dir>/config.json` is copied to the new location only when the
new file is absent; the original is retained as a backup. `--state-dir` controls
sessions and snapshots, independently of the settings path.

```json
{
  "model": "unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M",
  "base_url": "http://100.102.123.74:8080/v1",
  "theme": "auto",
  "reasoning_effort": "default",
  "show_thinking": true,
  "auto_compact": true,
  "auto_recap": true,
  "progress_updates": true,
  "bash_timeout_s": 120,
  "checkpoints": true,
  "max_turns": 100
}
```

For new sessions using flat settings, precedence is **CLI → environment → config.json → defaults**.
Named connections and resumed session snapshots follow the explicit selection rules
in [the connection guide](docs/connections-context-retry.md). Connection environment
variables are `LOGICIAN_MODEL` and `OPENAI_BASE_URL`. Credentials stay in the
environment; set `api_key_env` to the variable holding your API key. Settings never
write API key values. Invalid JSON reports its filename, line and column; invalid
settings stop startup rather than silently resetting them. Writes merge under a
lock and replace the file atomically with mode 0600.

```text
/settings                  # browse and edit settings
/settings timeout          # open with a search across all tabs
/model                     # choose from the endpoint's model list
/model MODEL_ID            # switch and save a model by name
/legroom                   # choose on/off; current state is selected
/legroom on                # enable and save direct context compression
/legroom off               # disable and save
/effort                    # choose a saved reasoning effort
/effort default            # omit the API field and use the server default
/effort none               # request no reasoning, where supported
/theme                     # choose a theme
/theme light               # save an appearance; dark, auto and named themes also work
/thinking                  # toggle and save thinking visibility
```

In `/settings`, use ←/→ to switch tabs, ↑/↓ to select a setting, and Tab or
Shift+Tab to jump between sections. Type to search across tabs. Enter opens
the editor or picker. Enter again applies the change. Esc backs out of an edit,
clears the search, or closes the menu. Ctrl+C closes it directly. Changes
use the same config and session rules as the individual commands.

`/model` and `/effort` take effect for the next model request. Available effort
levels depend on the server; unsupported levels may be rejected. `--model`,
`--effort`, `--theme`, `--bash-timeout`, and `--max-turns` override the saved values
for one run. `--checkpoints` and `--no-checkpoints` override the saved undo setting.
Themes color controls such as the footer, menus, dialogs and input prompt.
Conversation messages keep the terminal’s native foreground and background. Auto reads `COLORFGBG`
when available and otherwise uses dark; `/theme auto` rechecks it. Beyond `light` and `dark` the
named themes `ayu-mirage`, `github-dark`, `github-light`, `monokai`, `nord`, `gruvbox`,
`tokyo-night`, `solarized-light` and `dracula` set the control palette and the syntax colors of
code blocks. Edit other settings in the file and restart to apply them. `/status` shows its path.

The model protocol is implemented directly in `provider.py`: HTTP requests,
SSE parsing, streaming text, usage, and fragmented tool calls. There is no OpenAI
SDK dependency. `httpx2` handles HTTP connections, timeouts, and cancellation;
the same HTTP library is used by the native MCP client. Connection failures and transient
HTTP errors retry before streaming; interrupted streams are never replayed.
Connection activity shows **Connecting**, **Waiting**, or **Retrying**, including
the next attempt and retry delay. **Ctrl+C** cancels connections, retry waits, and
streams immediately while preserving the draft. Headless activity goes to stderr;
JSONL exposes these transitions as `connection` events.

Recovery settings in `config.json`:

| Setting | Default | Meaning |
| --- | ---: | --- |
| `request_max_retries` | `2` | Additional attempts for connection failures or HTTP 429/500/502/503/504; `0` disables retries. |
| `retry_budget_s` | `30` | Maximum sum of retry delays per model request; `0` disables positive retry waits. |
| `stream_idle_timeout_s` | `120` | Maximum wait for response headers, network reads, or the next SSE data event. Heartbeat comments do not reset the SSE timer. |

Connection establishment has a separate 10-second timeout per attempt. Retry
delays grow from 0.5 seconds and respect the server's `Retry-After` seconds or HTTP
date. If a requested delay exceeds the remaining budget, recovery stops rather
than retrying early. The wait budget excludes network request time. A timeout or
disconnect after a stream starts closes it and reports an error; send another
message to continue. Already completed tools remain in the session.

When the server emits `reasoning_content` (or textual `reasoning`), its thinking
streams in a muted section above the response. Both sections render Markdown,
including **bold**, *italic*, headings, lists, tables, and fenced code blocks.
Hex color literals such as `#ffffff` or `#f0a` appear as color chips with readable
contrasting text, including when the literal alone is in backticks. Code blocks,
general inline code, and link labels remain unchanged. Styling survives streaming
and resume; the saved text and headless/JSONL output retain the original Markdown.
Both sections stay visible above the pinned composer. Both are saved in the
session; resumed history preserves the separate `reasoning_content` field.
Headless text sends thinking to stderr and the answer to stdout. JSONL emits
separate `reasoning` and `text` events. Servers that do not expose reasoning
continue to display just the response; raw `<think>` tags are not parsed locally.

The Python implementation replaces the former TypeScript/Bun application; Bun and
Rust are no longer required. `python -m logician` is also available after installation.

The terminal uses **Rich** for streaming Markdown, syntax highlighting, command
panels, live activity indicators, and usage receipts, and **prompt_toolkit** for
the composer. Input includes persistent history, Ctrl+R history search, slash
command completion, and a context/usage footer. Enter sends; Alt+Enter inserts a
new line. With a menu entry selected, Enter confirms the completion first; press
Enter again to send. Slash lookup also searches descriptions when no command
prefix matches: `/reasoning` finds `/effort`. While a task runs, Enter delivers your message at the next model step,
after the current response and complete tool batch. It also works when the model
is finishing its answer. `/queue MESSAGE` instead waits for the task to finish.
Pending messages appear above the input bar, labeled **Steer** or **Queued**.
Click **Steer now** on the first pending message to interrupt current work and
send that message next. This also works for an explicitly queued follow-up.
Cleanup completes before the next task starts; stopping a command does not undo
its partial edits. Earlier session/context commands remain ordering boundaries.
The composer grows to eight rows and shows **Send**, **Steer**, or **Queue**
for ordinary messages. **Alt+Q** adds or removes the `/queue ` prefix while
you edit. File references and collapsed pastes are highlighted in place.
The shortcut row adapts to your draft and hides on short terminals.
Press **↑ on an empty input** to take back the last pending message and its images.
A session or context command queued earlier acts as a boundary: later messages
wait behind it. Automatic steering shares the active task's file checkpoint and turn limit;
**Steer now** interrupts that task and starts the follow-up after cleanup.

Background commands return a job ID immediately. Active jobs appear above the
input with **View logs** and **Stop** actions. `/jobs` lists the current session's
jobs; `/jobs logs JOB_ID`, `/jobs status JOB_ID`, and `/jobs stop JOB_ID` inspect
or stop one, including while the model works.

The model starts one with `{"command":"python -m http.server 8000","background":true}`.
It can manage jobs through the same Bash tool using `{"action":"list"}` or
`{"action":"logs","job_id":"..."}` (also `status` and `stop`). Use an ordinary
foreground server command; the supervisor handles detachment, so `nohup`, `&`,
and daemon flags are unnecessary. Launch success is not a readiness check: verify
the listening port or health endpoint before claiming a server is ready.

Background jobs survive steering, Ctrl+C, session changes, and terminal exit.
They belong to their original session and reappear when it is resumed; stop them
explicitly. They have no default runtime limit; an explicit `timeout_s` applies a
deadline. Stop sends TERM to the process group, then KILL after five seconds if
needed. A session allows up to sixteen active jobs. Log views return the last
16 KiB; complete output and exit status remain under the session's
`outputs/jobs/JOB_ID/` directory. `gc` leaves job logs untouched.

Outside the interactive terminal, use
`logician jobs --session SESSION_ID list` (or `status`, `logs`, `stop` with a job ID);
`--state-dir` selects another data directory. If the detached supervisor is
unreachable, status is **unknown** and stop refuses to signal an unverified PID.

Type **@** to complete workspace files and directories, including quoted paths
with spaces; references stay as paths for the model to read. Long bracketed pastes
collapse in the input and expand when sent. **Ctrl+G** or **Ctrl+X Ctrl+E** opens
the full draft in `$VISUAL` or `$EDITOR`; save and exit to return to the input.
Editor failures preserve the original draft. These are also the terminal libraries used by
[FreeHand](https://github.com/microsoft/FreeHand/blob/main/pyproject.toml).

The status bar keeps activity and model on the left and context usage on the right.
When the context window and token count are known, it also shows the percentage
used as space allows, highlighted from 80% onward.
During a task, it adds speed, token totals and elapsed time as space allows.
Wide terminals also show cached tokens and retain details while idle.
Use `/stats` for the latest task's completed turns, elapsed time, time to first
response (including reasoning or a tool call), completed tool time, reported token
totals and the last request's prompt cache ratio. Missing counts appear as `?`.
Totals cover only reported usage. Use `/status` for connection and session details.
The context count covers the latest request when measured (prompt plus generated
tokens), including provider tool overhead. It refreshes on the next request after
context edits. Before a measurement, the count is unknown; character counts are a
fallback for servers with no context metadata. llama.cpp's `/props` or served
model `n_ctx` supplies the window; training-window sizes are never used.
`--context-window NUMBER` overrides discovery. Speed comes from the server's
`predicted_per_second` timing, and cached tokens come from its usage counters.

The composer and status bar stay pinned at the bottom while the model thinks,
streams replies, and runs commands. You can keep drafting; Enter steers the active
task at its next model step. Ctrl+C interrupts the active task
and preserves your draft. The mouse wheel and PageUp/PageDown scroll the transcript. Ctrl+End follows
the newest output again. On exit, the visible transcript returns to normal terminal
scrollback. The on-screen transcript retains up to one million characters; the
session journal retains the full conversation.

[Terminal preview](docs/terminal-preview.svg) (sample conversation).
Regenerate with `uv run python scripts/preview.py`.

The interactive interface supports `/help`, `/connection`, `/context-mode`, `/legroom`, `/retry`, `/context`, `/compact`,
`/recap`, `/status`, `/stats`, `/refresh`, `/tools`, `/mcp`, `/skills`, `/skill`, and `/exit`.
Consecutive tools fold into a clickable summary such as "▸ Ran 6 tools · 1 failed".
With checkpoints enabled, foreground Bash commands also show **Edited**, **Added**,
or **Deleted** file rows with added/removed line counts. These remain visible when
tool output is folded. Compact previews show changed lines first and fold unchanged
context. When more content is available, click **Show details** (or the file row) to
reveal context and wrap long lines. Complete short previews have no expansion control.
Diff colors follow the selected theme’s light or dark palette. These previews survive
session resume. Detection compares the actual workspace immediately before and
after the command, including failed commands, and follows checkpoint ignore rules
and size limits. External file and directory paths written explicitly in the command
(such as `/tmp/example.txt` or `cd /tmp/project`) are also compared and shown with
absolute path labels. These external summaries do not extend workspace undo.
Paths constructed entirely at runtime and background writes are not watched;
concurrent edits can be included in the observed delta. Diff previews show up to
64 KiB, with the full diff retained in the session's `diffs` directory.
Click the summary to reveal a list, then click any tool to expand or collapse its
arguments and output independently. Each group remembers its own expanded tools.
Collapsed groups stay compact during execution. When you scroll back to read, the
viewport stays anchored while output arrives or earlier tools expand; Ctrl+End
resumes following new output.
After one second, a running Bash command appears below the working indicator
with its own elapsed time. The preview disappears when the command ends.
Expand a group to inspect the full command. Failed and interrupted commands keep
their details visible even when the group is collapsed.
**Ctrl+O** or `/tools` remains a shortcut to switch earlier
and future command groups between compact and expanded; `/tools hide` and `/tools show`
hide or restore them. `/thinking` toggles thinking throughout the retained
transcript. `/search TEXT` opens hidden blocks, highlights matches, and jumps to
the last matching line. PageUp/PageDown browse; Ctrl+End follows new output.
In interactive sessions the model is asked for one-sentence updates while it works. After
five responses in a row without any text, or a minute of silence, a short reminder is added
to the next tool result, at most three times until the model says something. Reminders
never start a request of their own. Turn this off under **Behavior** in `/settings` or with
`"progress_updates": false`. Headless runs and subagents are unaffected.
After three idle minutes, Logician prints a short recap: the goal, what was done, what is
unverified or blocked, and any agreed next step. It needs at least three model turns since
the last recap and an empty input box; sending a message cancels it. `/recap` writes one on
demand. A recap is one extra model request over the active context. It is shown only on
screen, never added to the conversation, and not counted in `/stats`. Turn the automatic
one off under **Display** in `/settings` or with `"auto_recap": false`.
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

The model sees one execution tool: `bash(command, timeout_s=120)`. Interactive calls
also accept an optional `description` (up to 200 characters), such as “Run parser
tests”. Descriptions appear in expanded steps and the activity footer, remain
visible between requests, and never become shell code. Older calls without a
description keep their command labels. Headless requests keep the existing schema.
Commands return their exit code and output. `timeout_s` accepts 1–86,400 seconds; timeouts and cancellation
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

## Cleaning up shell logs and undo snapshots

`logician gc --dry-run` lists full shell logs older than 30 days across **all
workspaces** in the state directory. Preview is the default. Use `--days 60` to
change the age or `--state-dir PATH` to select another store. Repeat with
`--apply` instead of `--dry-run` to permanently remove eligible logs. Open session
journals are skipped. Older commands in closed sessions and their forks fall back
to saved previews. Cleanup leaves journals, trash and images intact.

The same command removes undo checkpoints older than that age, plus stored file
copies that no remaining checkpoint uses. `/undo` and `/diff` no longer reach tasks
whose checkpoints were removed. Snapshots are skipped while any task is active, and
nothing is removed from them if a checkpoint cannot be read.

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

## Your own slash commands

A command file is a message you keep. Put one in `~/.config/logician/commands/`
for yourself or in `<repository>/.logician/commands/` for the project, and typing
`/name more words` sends its text to the model with the words placed at
`$ARGUMENTS`, or appended after the body when the file has no placeholder.

```markdown
---
description: Deploy the site
---
Deploy the $ARGUMENTS environment. Run the test suite first and report the result.
```

The front-matter `description` is what the completion menu and `/help` show; the
first line of the body is used when there is none. Logician's own commands keep
their meaning and are never shadowed, and a project file replaces your file of
the same name. Commands are found from a subdirectory too, through the repository
root. A command decides nothing for the model: it is what you would have typed,
so it steers, queues, and carries draft images like any other message.

Two commands come with Logician: `/init` writes or improves this repository's
`AGENTS.md`, and `/review` reviews the uncommitted changes without editing them.
Every discovered skill is also callable by name as `/skill-name task`; it tells
the model to read that skill first and follow it. `/refresh` reloads the command
list after you add or edit a file.

## Lifecycle hooks

Hooks let you wire notifications, audit logs or policy checks around the agent
without changing its tools or prompt. They are read only from your user
`config.json`, never from a repository, so a checkout cannot run your programs.

```json
{
  "hooks": {
    "on_session_start": ["~/.config/logician/hooks/start.sh"],
    "pre_bash": [{"command": "~/.config/logician/hooks/check.sh", "timeout_s": 10}],
    "post_bash": "~/.config/logician/hooks/log.sh",
    "post_turn": "~/.config/logician/hooks/notify.sh"
  }
}
```

Every hook runs in the workspace and receives one JSON event on stdin:
`on_session_start` gets `session` and `cwd`; `pre_bash` and `post_bash` add
`command` and `background`, and `post_bash` also reports `exit_code`,
`duration_s`, or `job_id` for a background launch; `post_turn` adds `status`
(`done`, `error` or `interrupted`), `turns` and `elapsed_s`.

`pre_bash` runs before any command, including background jobs and your own `!`
commands. A non-zero exit blocks the command and returns its stderr, or stdout
when stderr is empty, to the model as the refusal reason; the command never runs.
A timeout or a program that cannot start also blocks, with the reason reported.
The other three events are observational: a slow, failing or missing hook never
fails a task. Each hook waits up to `timeout_s` (default 15, maximum 120);
processes a hook starts in the background keep running after it exits.

Hooks are read when Logician starts and again on `/refresh`, so editing a script
or the configuration needs no restart.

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

`/sessions`, `/resume` without a name, or ← on an empty input opens the session
sidebar beside the transcript, including during a task. Type to search names and
complete journals, use ↑/↓ to select and Enter to resume. A resume waits for the
active task. Terminals with at least 30 rows also preview the last exchange. Ctrl+R
edits the selected name. Ctrl+D moves a closed session to Trash. Tab switches between
sessions and Trash, where Enter restores the selection. Esc cancels a rename, then
clears the search, then closes the sidebar; Ctrl+C closes it directly. Trash adds a
marker beside the journal and preserves all files. Switch away from the current
session before trashing it. Your draft is kept throughout.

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

Runtime measurements stay in the terminal and JSONL events. Keeping them out of
the system prompt lets llama.cpp reuse the unchanged conversation prefix. Cache
reuse depends on the server, model template and available cache space.
Missing cache counters are shown as unknown rather than zero cache hits.

### Automatic context management

When context reaches roughly 80% of a known window, Logician asks the model to
summarize older messages before the next turn. It uses reported token counts plus
an estimate for new input. After a restart or an edit it estimates the full request.
The budget includes tool schemas and estimated message framing. Requests reserve
20% of the window for generation, with an explicit output-token limit. Token
estimates remain approximate, especially for images; they are not a tokenizer.

The latest user message and last exchange stay intact. Logician also keeps recent
complete exchanges up to about a quarter of the window. Tool calls stay paired
with their results. The full journal remains available even if a summary misses
details. Summarization uses tools-disabled requests, splitting oversized histories
into bounded excerpts and combining their summaries. Empty, failed, larger, or
insufficient summaries leave the active messages intact. Pending context edits
awaiting server validation defer automatic compaction.

Before sending, Logician checks the budget again, including any steering received
during compaction. If the retained input still exceeds the budget, it stops with
instructions to shorten or edit the active context. The full journal is preserved.
This check also applies when automatic compaction is disabled.

If the server explicitly rejects a prompt for context length before streaming,
Logician can summarize older messages and retry the rejected request once.
Recovery needs a known window, automatic compaction and enough older history
to shorten. It preserves the newest user instruction and assistant exchange,
including tool results. It never retries a partially streamed response.
Automatic compaction reports estimated token counts before and after the change.

Set `"auto_compact": false` in `config.json` to opt out. Without a known window,
automatic compaction stays off. Use `/compact` to summarize the entire active
context manually. Both modes ask the model to organize the summary by objective,
user constraints, decisions, modified files, completed work, verification results,
remaining work, and known problems. Empty sections may be omitted.

### SnapCompact port (experimental)

`/compact snapcompact` uses a port of
[Oh My Pi SnapCompact 19.8.6](https://github.com/can1357/oh-my-pi/tree/v19.8.6/packages/snapcompact).
The pipeline runs in Python; the upstream Rust glyph renderer preserves its font
selection, spacing, baseline, antialiasing, palette, and PNG behavior. No Bun or
Node runtime is needed.

Build the optional renderer once with Rust 1.97+, Cargo, and a C toolchain:

```bash
logician snapcompact build
# In a development checkout: make snapcompact
```

Use `--state-dir PATH` with the build command when using a separate state store.
`logician snapcompact path` reports the selected binary. Text summarization needs
no Rust installation. A missing renderer gives a manual error or automatic summary
fallback; compaction does not install dependencies or build code implicitly.

```text
/compact snapcompact        # local archive pass
/compact summary            # model-written text summary
```

`/compact` uses the configured strategy. To opt into bitmap maintenance, set
`"compaction_strategy": "snapcompact"` and restart. The default remains `"summary"`.
`snapcompact_shape` defaults to `auto` (the OpenAI-compatible `8on22-bw` profile,
with CJK auto selection); `snapcompact_frame_size` defaults to 1568.

Recent complete exchanges stay live. Older history uses scoped serialization,
explicit head/tail caps for long tool data, text edges and a bitmap middle, with
original records saved for exact recovery. Archives survive resume and fork and
are rebuilt from source during repeated compaction. Provider rejection retains
rollback behavior. Generated PNGs and image detail hints reach the provider intact.

The port matched upstream pixels on 11 reference cases and matched upstream Qwen
recall on three generated seeds, including its errors: **6/9 exact values** for
both. A live continuation recovered **4/4** elided values by reading the exact
source. These are limited diagnostics, not proof of general task quality; keep
summaries selected for dependable exact recall. See [port details](docs/snapcompact.md)
and [verification results](docs/snapcompact-port-results.md).

## Exporting a conversation

`/export` writes the whole session as one self-contained HTML file: every message
in order, tool calls with their arguments, each tool result collapsed and bounded
to its last 400 lines, and attached images inlined so the file travels alone. It
shows the conversation as it was lived, including what the model later cut from
its own context, which the journal keeps and the active context does not.

Without an argument the file is `<state directory>/sessions/SESSION_ID.html`.
Give a path to choose another: `/export report.html` writes into the workspace,
and an absolute path is used as given. Re-exporting replaces the earlier file.
The command waits behind a running task like the other session commands.

## Images

Paste an image with **Ctrl+V**, or drag image files into the input. Images are
added to your draft; write your message and press Enter. The status bar shows the
pending image count. The composer shows filenames as space permits.
**Alt+X** removes the last image without changing your text.
**Alt+Backspace on an empty input** clears draft images.
Clipboard image paste uses `wl-paste` on Wayland or `xclip` on X11. Drag-and-drop
uses the terminal's bracketed paste of local file paths; if a terminal inserts a
plain path instead, press Enter on that path to add the image to the draft.

Images stay with the message when sent or taken back. Changing sessions clears
unsent images. Ghostty and Kitty show inline PNG previews up to 60 columns
wide and 20 rows tall. This also works in Herdr when it forwards Kitty graphics
and identifies the outer terminal through `TERM_PROGRAM`. Other terminals,
including tmux and GNU Screen sessions, use colored quadrant characters.
Click **Open image** or the preview to view the stored attachment at full
resolution in your desktop image viewer. Preview adjustments leave the stored
file unchanged.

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

## Connection diagnostics

Run `logician doctor` to check connection settings, credential availability, the model
catalog, and the configured or discovered context limit. It does not run inference.
Use `logician doctor --connection NAME` to check a saved connection.

`logician doctor --probe` also makes two small inference requests to check streaming
and tool calls. These requests may incur provider charges. Returned tools are never
executed, and no conversation is created. `--timeout 15` bounds each operation;
`--json` emits a structured report. Errors exit with status 1, while warnings (such
as an unknown context limit or an unset credential on a local server) do not fail
the check. A successful probe can compensate for an unavailable model catalog.
Credentials, response bodies, and generated text are excluded from reports.

## Connections, context modes, and retry

Save named model endpoints and select them per session:

```bash
logician connection add Local --model MODEL_ID --base-url http://localhost:8080/v1
logician connection default Local
logician --connection Local
```

```text
/connection Remote
/context-mode model
/retry
```

Sessions retain their selected connection across resume and fork. Context modes
are `auto` (the existing default), `model` (model-managed with last-resort overflow
summaries), and `manual` (explicit compaction only). `/retry` repeats a failed model
request from saved conversation progress, preserving completed tool results and
file changes. Headless use: `logician --resume SESSION_ID --retry`.

See [connections, context, and retry](docs/connections-context-retry.md) for profile
management, configuration precedence, credential handling, policy persistence,
and recovery boundaries.

## Coding-task evaluations

Use the normal headless agent on fresh, repeatable coding fixtures, with independent
checks of the resulting code:

```bash
logician eval list
logician eval run --model MODEL_ID --base-url http://localhost:8080/v1 \
  --task bug-fix --trials 1 --output outputs/evaluations/baseline
logician eval compare outputs/evaluations/baseline outputs/evaluations/candidate
```

Only `run` calls a model. The pack covers bug fixes, multi-file features, unfamiliar
code navigation, seeded continuation, and interruption/resume. It saves settings,
source identity, sessions, per-trial outcomes, timing, and reported usage. Personal
Logician settings, skills and MCP servers are excluded. See the
[evaluation guide](docs/coding-evaluations.md) for full runs, budgets, artifacts,
comparison rules, and offline verification.

## Optional request diagnostics

Set these keys in `config.json` before starting or resuming a session:

```json
{
  "trace_requests": true,
  "trace_max_bytes": 33554432
}
```

Tracing is off by default. Each enabled session appends to
`<state-dir>/traces/<session-id>.jsonl`, separate from editable context and excluded
from file checkpoints. Records include the effective request payload, endpoint and
retry settings, normalized model responses, reported usage, retry events, context
changes, tool observations, and checkpoint timings. Failed or cancelled streams
retain up to the last 32,768 characters of text and reasoning separately.

Authentication headers are not recorded. The configured API key, structured
credential fields and Bearer/Basic values are redacted; inline image data is
omitted. Endpoint credentials and query parameters are removed. Traces still
contain task text, code and tool output: redaction cannot identify every secret in
arbitrary text. Keep them private and review them before sharing. Trace files use
mode 0600 and newly created trace directories use 0700.

The default limit is 32 MiB per session, including resumed runs; `trace_max_bytes`
accepts 64 KiB–1 GiB. Records over 4 MiB are replaced by an explicit omission record.
At the session limit or on a write error, tracing stops with a warning while the
agent continues. A resumed writer discards a torn final append. Traces are retained
until explicitly removed; `logician gc` does not remove them.

```bash
logician trace inspect /path/to/state/traces/SESSION_ID.jsonl
logician trace replay /path/to/state/traces/SESSION_ID.jsonl
```

Inspect reports counts, incomplete requests and omitted records. Replay emits the
sanitized recorded timeline as JSONL. Both commands work offline: they do not send
model requests, execute recorded commands, or modify the workspace. Replay is a
diagnostic playback, not a new agent run or byte-exact recovery of redacted payloads.

## Change review and undo

```text
/diff                      # last task's captured changes
/diff list                 # saved task IDs and titles
/diff TASK_ID              # review an earlier task (unique prefixes work)
/undo                      # undo the latest remaining task; repeat to go back
/undo TASK_ID
```

Workspaces are checkpointed before and after each task, including ordinary folders
without a Git repository. The initial snapshot runs in a worker alongside the first
model request; no tool executes until that snapshot succeeds. Final snapshots also
run off the UI thread, and task completion is reported after they finish. Cancellation
drains checkpoint workers before the next task or session can start. Git must be installed for snapshots. A private repository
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
When two checkpointed tasks share a workspace and state directory and overlap,
both remain available through `/diff`, but automatic undo refuses both. Undo also
waits for local work and refuses while another checkpoint is active. External
editors, tasks with checkpoints disabled and sessions using separate state
directories can still contribute changes to the same snapshot. Inspect `/diff`
before undoing work in a shared folder. File restoration is atomic per file, not a
filesystem-wide transaction. Outside-workspace and ignored changes are not undone.
Use `--no-checkpoints` to disable snapshots. Review/undo wait for the active task.

## Skills

Skills are discovered from `~/.agents/skills` at startup, including nested folders
such as `python/python-implementation/SKILL.md`. Symlinked skills are supported;
aliases and directory cycles do not create duplicate entries. Hidden folders and
build/cache directories are skipped. Missing skill directories are harmless.

The model gets a compact directory list with one shared root, skill names where
they differ from the directory, and short hints. Logician builds this list at
session setup and on `/skills reload`. The model reads the relevant `SKILL.md`
with bash on demand. Longer descriptions remain available in `/skills`.

```text
/skills
/skills reload
/skill python-implementation Fix the parser and verify it
$python-implementation Fix the parser and verify it
```

Name skills anywhere in a message with `/NAME`, for example
`Fix the parser with /python-implementation, then check it with /code-review`.
Typing `/` after a space offers matching skills; Tab picks one and Enter closes the
menu without sending. Paths and Markdown code are left alone.

Explicit `/skill NAME [task]`, `$NAME` and mid-message `/NAME` invocations load the full instructions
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
using Logician's native MCP client, without an MCP SDK at runtime.
It implements JSON-RPC initialization, version negotiation, cancellation, tool
discovery and calls, and JSON/SSE HTTP responses. See [client details](docs/mcp-client.md).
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

An explicit `--mcp-config` takes precedence over `LOGICIAN_MCP_CONFIG`, followed
by the `mcp.json` alongside your settings. An existing server file wins even
when its catalog is empty. Logician does not search the workspace for servers.

When the server file is missing, Logician moves any legacy `mcp_servers` entries
out of `config.json` after validating and saving them in `mcp.json`. Otherwise it
copies the catalog from `<state-dir>/mcp.json` if present, leaving the original
as a backup. A fresh installation starts with `{"mcpServers": {}}`.

MCP tools are accessed through Bash. The model receives the enabled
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

Edits are validated and merged under the server file's lock. By default,
`add` and `remove` edit `~/.config/logician/mcp.json` without rewriting preferences.
An explicit `--mcp-config` edits that file instead. Open sessions refresh server names before the next model request;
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

Context is
managed explicitly with `/compact` or edits to the active-context file; an over-window
provider error preserves the session. `--max-turns` bounds each
task (default 100). A stopped task can be resumed with its session ID.

```bash
uv run pytest -q
uv run ruff check src tests
```
