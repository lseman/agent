"""Rich terminal presentation; runtime events also support plain text and JSONL."""

import json
import os
import time
from dataclasses import dataclass
from pathlib import Path

from rich import box
from rich.console import Console, Group
from rich.live import Live
from rich.padding import Padding
from rich.panel import Panel
from rich.spinner import Spinner
from rich.syntax import Syntax
from rich.table import Table
from rich.text import Text

from . import brand
from .commands import COMMANDS
from .composer import compact_count, fit_label, status_bar
from .config import context_mode, default_config_path
from .control import StreamCleaner, clean
from .events import JsonlDisplay
from .images import ImageStore
from .imageview import KittyImage, block_text
from .markdown import Markdown
from .shell import command_description
from .themes import code_theme as resolve_code_theme
from .themes import palette, rich_styles


def response_view(reasoning, content, code_theme="ansi_dark", styles=None):
    answer = Markdown(content or "", code_theme=code_theme)
    if not reasoning:
        return answer
    return Group(_reasoning_view(reasoning, code_theme, styles), answer)


def _reasoning_view(reasoning, code_theme, styles):
    return Padding(Markdown(reasoning, code_theme=code_theme,
                            style=(styles or {}).get("muted", "dim")), (0, 0, 1, 2))


def tool_result_view(result, expanded=False, styles=None):
    styles = styles or {"tool": "cyan", "success": "green", "warn": "yellow", "muted": "dim"}
    parts = []
    if "agents" in result:
        for item in result["agents"]:
            parts.append(Text(f"{item['agent_id']} · {item['role']} · {item['state']}", style=styles["tool"]))
            if expanded:
                parts.append(Text(item["output"]))
    elif "agent_id" in result:
        parts.append(Text(f"{result['agent_id']} · {result['role']} · {result['state']}", style=styles["tool"]))
    output = result.get("output", "").rstrip()
    if expanded and result.get("output_path"):
        try:
            with Path(result["output_path"]).open("rb") as stream:
                stream.seek(0, 2)
                size = stream.tell()
                stream.seek(max(0, size - 1_000_000))
                output = stream.read(1_000_000).decode(errors="replace").rstrip()
            if size > 1_000_000:
                parts.append(Text("Showing the last 1 MB; the complete output is in the log file.", style=styles["muted"]))
        except OSError:
            parts.append(Text("Full output log is unavailable; showing the saved preview.", style=styles["warn"]))
    lines = output.splitlines()
    if lines:
        parts.append(Text(output if expanded else "\n".join(lines[-6:]), style=styles["muted"]))
        if not expanded and len(lines) > 6:
            parts.append(Text(f"  … {len(lines) - 6} earlier lines hidden · /tools to expand", style=styles["muted"]))
    if result.get("output_path"):
        parts.append(Text("  Full output: " + result["output_path"], style=styles["muted"]))
    elif result.get("truncated"):
        parts.append(Text("  Output exceeded the capture limit; use a log file.", style=styles["warn"]))
    if result.get("background"):
        if result.get("job_id"):
            parts.append(Text(f"  Job {result['job_id']} · {result['state']} · /jobs for logs and stop", style=styles["tool"]))
        if result.get("error"):
            parts.append(Text("  × " + result["error"], style="red"))
    elif "answers" in result:
        answers = result["answers"]
        if answers == "__dismissed__":
            parts.append(Text("  ~ user dismissed the questionnaire", style=styles["warn"]))
        else:
            parts.append(Text("  " + json.dumps(answers, ensure_ascii=False), style=styles["tool"]))
    elif "error" in result:
        parts.append(Text("  × " + result["error"], style="red"))
    elif "is_error" in result:
        failed = result["is_error"]
        parts.append(Text("  × tool failed" if failed else "  ✓ tool completed",
                          style="red" if failed else styles["success"]))
    elif result.get("timed_out"):
        parts.append(Text("  × command timed out", style=styles["warn"]))
    elif "exit_code" in result:
        code = result["exit_code"]
        parts.append(Text(f"  {'✓' if code == 0 else '×'} exit {code}",
                          style=styles["success"] if code == 0 else "red"))
    parts.append(Text(""))
    return Group(*parts)


def edit_summary(result, styles=None):
    styles = styles or {"tool": "cyan", "warn": "yellow"}
    rows = []
    for change in result.get("file_changes", []):
        label = f"{change['kind'].capitalize()} {fit_label(change['path'], 4096)}"
        if "added" in change:
            label += f" +{change['added']} −{change['removed']}"
        rows.append(Text(label, style=styles["tool"]))
    if result.get("file_changes_unavailable"):
        rows.append(Text("File change summary unavailable; use /diff.", style=styles["warn"]))
    return Group(*rows)


@dataclass(slots=True)
class _PendingOutput:
    display: "Display"

    def __rich__(self):
        styles = self.display.styles
        return Group(Spinner("dots", text="Running command…", style=styles["tool"]),
                     Text(self.display._output, style=styles["muted"]))


@dataclass(frozen=True, slots=True)
class _PendingReasoning:
    # Reasoning is append-only until finish_live clears the frame cache.
    display: "Display"
    chunk_count: int

    def __rich__(self):
        return _reasoning_view("".join(self.display._thinking), self.display.code_theme,
                               self.display.styles)


class _PendingReply:
    """Let Rich parse only the latest reply when the terminal draws a frame."""

    def __init__(self, display):
        self.display = display
        self.prefix = (_PendingReasoning(display, len(display._thinking))
                       if display.show_thinking and display._thinking and display._reply else None)

    def __rich__(self):
        if self.prefix is not None:
            return Markdown("".join(self.display._reply), code_theme=self.display.code_theme)
        return self.display._response_view()


def legroom_state(agent):
    """Describe compression state and the source it loads from, when enabled."""
    if not getattr(agent.config, "legroom", False):
        return "off"
    source = getattr(agent.provider, "legroom_source", None)
    return f"on ({source})" if source else "on"


class Display:
    def __init__(self, jsonl=False, *, interactive=False, console=None):
        self.jsonl = jsonl
        self.interactive = interactive and not jsonl
        self.console = console or Console(stderr=True)
        self.theme = "auto"
        self.show_tools = False
        self.show_thinking = True
        self.last_tool_result = None
        self.model = ""
        self.state = "ready"
        self.activity = None
        self.context_characters = 0
        self.context_tokens = self.context_limit = self.cached_tokens = self.tokens_per_second = None
        self.reset_stats()
        self._live = None
        self.screen = None
        self.state_dir = None
        self.pending = 0
        self.pending_images = 0
        self._mode = None
        self._running_command = None
        self._reply = []
        self._thinking = []
        self._headless_thinking = False
        self._streams = {name: StreamCleaner() for name in ("reasoning", "text", "shell_output")}
        self._output = ""
        self._last_refresh = 0

    @property
    def code_theme(self):
        return resolve_code_theme(self.theme)

    @property
    def styles(self):
        return rich_styles(self.theme)

    def _show_live(self, renderable, full=None):
        self.screen.show_live(renderable, kind="tool" if self._mode == "tool" else "reply",
                              full=full, prefix=renderable.prefix if isinstance(renderable, _PendingReply) else None)

    def _start(self, renderable, mode, *, transient=False):
        self._stop()
        self._mode = mode
        if self.screen:
            self._show_live(renderable)
            return
        self._live = Live(
            renderable, console=self.console, refresh_per_second=8,
            transient=transient, vertical_overflow="visible",
        )
        self._live.start()

    def _spinner(self, label, mode="thinking"):
        self._start(Spinner("dots", text=label, style=self.styles["tool"]), mode, transient=True)

    def _stop(self, *, discard=False):
        self._running_command = None
        if self.screen and self._mode:
            self.screen.finish_live(transient=True)
            if self._mode == "reply" and not discard:
                if self._thinking:
                    self.screen.print_block("thinking", response_view("".join(self._thinking), "", self.code_theme, self.styles))
                if self._reply:
                    self.screen.print_block("answer", Markdown("".join(self._reply), code_theme=self.code_theme))
        if self._live:
            if discard:
                self._live.update(Text(""))
            elif self._mode == "reply" and (self._reply or self._thinking):
                self._live.update(self._response_view())
            self._live.stop()
            self._live = None
        self._mode = None

    def _frame_due(self):
        # The persistent screen coalesces updates itself. For Rich Live, throttle
        # before constructing Markdown or scanning command output.
        if self.screen:
            return True
        now = time.monotonic()
        if now - self._last_refresh < 0.1:
            return False
        self._last_refresh = now
        return True

    def _refresh(self, renderable, full=None):
        if self.screen:
            self._show_live(renderable, full)
        elif self._live:
            self._live.update(renderable)

    def _reply_view(self):
        if self.screen and (self.show_thinking or self._reply):
            return _PendingReply(self)
        return self._response_view()

    def _response_view(self):
        if not self.show_thinking and not self._reply:
            return Spinner("dots", text="Thinking… (hidden)", style=self.styles["tool"])
        return response_view("".join(self._thinking) if self.show_thinking else "", "".join(self._reply), self.code_theme, self.styles)

    def close(self):
        self._stop()

    def working_status(self):
        if self.state == "ready":
            return []
        now = time.monotonic()
        started = self._task_started
        if self._running_command and self._tool_started is None:
            started = self._running_command[1]  # A user shell command has no model turn.
        elapsed = max(0, int(now - started)) if started is not None else 0
        # Pulse the dot without changing its width or shifting the label.
        pulse = "class:status-muted" if int(now * 4) % 2 else "class:status-model"
        status = [(pulse, " ● "), ("class:status-muted", f"Working ({elapsed}s · "),
                  ("class:status-model bold", "esc"), ("class:status-muted", " to interrupt)")]
        if self._running_command and self.screen and "tool" not in self.screen.hidden_kinds:
            command, start = self._running_command
            seconds = int(now - start)
            # Avoid flashing a second row for quick commands.
            if seconds >= 1:
                minutes, seconds = divmod(seconds, 60)
                duration = f"{minutes}m {seconds:02d}s" if minutes else f"{seconds}s"
                suffix = f" · {duration}"
                width = self.screen.app.output.get_size().columns
                available = width - 5 - len(suffix)
                if available > 0:
                    status.extend([("class:status-muted", "\n │ "), ("class:prompt", "$ "),
                                   ("class:status-model", fit_label(command, available)),
                                   ("class:status-muted", suffix)])
        return status

    def footer(self):
        return status_bar(
            self.state + (f" · {self.pending} pending" if self.pending else "")
            + (f" · {self.pending_images} img" if self.pending_images else ""),
            self.model, self.context_characters,
            self.input_tokens if "prompt_tokens" in self._reported else None,
            self.output_tokens if "completion_tokens" in self._reported else None, self.elapsed,
            context_tokens=self.context_tokens, context_limit=self.context_limit,
            cached_tokens=self.cached_tokens, tokens_per_second=self.tokens_per_second,
            activity=self.activity if self.state != "ready" else None,
        )

    def connection(self, agent, room):
        """The model, effort, context window, server and key state: what this session talks to, one row per line
        that fits *room* columns, broken between the details rather than inside one."""
        colors = palette(self.theme)
        config = agent.config
        model = getattr(config, "model", "").rsplit("/", 1)[-1].split(":", 1)[0].removesuffix("-GGUF")
        parts = [model]
        if effort := getattr(config, "reasoning_effort", None):
            parts.append(effort)
        parts.append(f"{compact_count(self.context_limit)} ctx" if self.context_limit else "auto ctx")
        parts.extend([getattr(config, "base_url", ""), "API key" if getattr(config, "api_key", "") else "no API key"])
        rows, current = [], []
        for part in parts:
            if current and len(" · ".join([*current, part])) > room:
                rows.append(current)
                current = [part]
            else:
                current.append(part)
        rows.append(current)
        lines = []
        for row in rows:
            line = Text()
            line.append(row[0], style="bold")
            for part in row[1:]:
                line.append(" · " + part, style=colors["muted"])
            lines.append(line)
        return lines

    def placement(self, agent):
        """The workspace under the home directory, and the journal this conversation appends to."""
        path = str(agent.config.workspace)
        home = str(Path.home())
        if path == home:
            path = "~"
        elif path.startswith(home + os.sep):
            path = "~" + path[len(home):]
        return Text(f"{path} · session {agent.session.id}", style=palette(self.theme)["muted"])

    def welcome(self, agent):
        self.model = agent.config.model
        self.context_limit = getattr(agent.provider, "context_limit", None) if hasattr(agent, "provider") else None
        self.context_characters = len(json.dumps(agent.messages()))
        styles = self.styles
        colors = palette(self.theme)
        hint = Text("/help for commands · Ctrl+C interrupts · Ctrl+D exits", style=colors["muted"])
        drawn = self.console.width >= len(brand.indent()) + hint.cell_len
        column = brand.indent(drawn)
        lines = [*self.connection(agent, max(24, self.console.width - len(column))), self.placement(agent), Text(), hint]
        for row in brand.banner(colors, lines, drawn=drawn):
            self.console.print(row)
        servers = getattr(agent, "mcp_servers", [])
        if servers:
            self.console.print(f"{column}MCP: {len(servers)} servers available through bash · /mcp for details", style=styles["muted"])
        if skills := getattr(agent, "skills", []):
            self.console.print(f"{column}Skills: {len(skills)} available · /skills to browse", style=styles["muted"])
        if agent.session.messages:
            self.console.print(f"\n{column}Resumed: {getattr(agent.session, 'name', '')}", style=styles["muted"])
            history = agent.session.history() if hasattr(agent.session, "history") else agent.session.messages
            for message in history[-500:]:
                if message["role"] == "user":
                    text = str(message.get("content", "")).rsplit("User request:\n", 1)[-1]
                    self.console.print(Text("\n❯ " + text[:2000], style=styles["user"]))
                    for image in message.get("images", []):
                        if not self.show_image(image):
                            self.console.print(Text(f"  Image: {image.get('name', 'attachment')} "
                                                    f"({image.get('width', '?')}×{image.get('height', '?')})", style=styles["tool"]))
                elif message["role"] == "assistant":
                    if thought := message.get("reasoning_content"):
                        if self.screen:
                            self.screen.print_block("thinking", response_view(thought, "", self.code_theme, self.styles))
                        elif self.show_thinking:
                            self.console.print(response_view(thought, "", self.code_theme, self.styles))
                    if message.get("content"):
                        answer = Markdown(message["content"], code_theme=self.code_theme)
                        if self.screen:
                            self.screen.print_block("answer", answer)
                        else:
                            self.console.print(answer)
                    if message.get("tool_calls") and self.screen:
                        for call in message["tool_calls"]:
                            try:
                                arguments = json.loads(call["function"]["arguments"])
                                command = arguments.get("command") or str(arguments)
                            except (ValueError, AttributeError):
                                arguments = {}
                                command = call["function"]["arguments"]
                            self.screen.begin_command(Text("$ " + command, style=styles["tool"]), call["id"],
                                                      description=command_description(arguments))
                elif message["role"] == "tool":
                    try:
                        result = json.loads(message["content"])
                        if self.screen:
                            self.screen.finish_command(result, tool_result_view(result, styles=self.styles),
                                                       tool_result_view(result, True, self.styles),
                                                       message.get("tool_call_id"))
                    except (ValueError, TypeError):
                        self.console.print(Text(str(message.get("content", ""))))
        self.console.print()

    def help(self):
        table = Table(box=None, padding=(0, 2), show_header=False)
        table.add_column(style=palette(self.theme)["accent"], no_wrap=True)
        table.add_column()
        for command, description in getattr(self, "command_menu", COMMANDS).items():
            table.add_row(command, description)
        table.add_row("!command / !!command", "Run shell; share output with next message / keep private")
        table.add_row("Enter / Alt+Enter", "Send or steer at next step / insert a new line")
        table.add_row("Alt+Q", "Toggle /queue on a message draft")
        table.add_row("↑ on empty input", "Take back the last pending message")
        table.add_row("@path", "Complete a file or directory reference")
        table.add_row("Ctrl+V / drop image", "Add an image to this message")
        table.add_row("Alt+X", "Remove the last draft image")
        table.add_row("Alt+Backspace on empty input", "Clear draft images")
        table.add_row("Ctrl+G / Ctrl+X Ctrl+E", "Edit draft in VISUAL or EDITOR")
        table.add_row("↑ ↓ / Ctrl+R", "History / search history")
        table.add_row("Ctrl+C / Ctrl+D", "Interrupt / exit")
        table.add_row("Ctrl+O", "Expand or collapse command groups and output")
        table.add_row("PageUp / PageDown", "Scroll the transcript")
        table.add_row("Ctrl+End", "Follow the newest output")
        self.console.print(Panel(table, title="Commands", border_style=palette(self.theme)["muted"], box=box.ROUNDED))

    def reset_stats(self):
        self.input_tokens = self.output_tokens = self.elapsed = 0
        self.turns = self.tool_count = self.tool_seconds = 0
        self._tool_started = None
        self._reported = set()
        self._last_prompt = None
        self._task_started = self.first_response = None

    def token_counts(self):
        incoming = f"{self.input_tokens:,}" if "prompt_tokens" in self._reported else "?"
        outgoing = f"{self.output_tokens:,}" if "completion_tokens" in self._reported else "?"
        return incoming, outgoing

    def stats(self):
        incoming, outgoing = self.token_counts()
        latency = f"{self.first_response:.2f}s" if self.first_response is not None else "?"
        cache = "?"
        if self.cached_tokens is not None and self._last_prompt:
            cache = f"{self.cached_tokens:,} / {self._last_prompt:,} ({self.cached_tokens / self._last_prompt:.0%})"
        self.console.print(Text(
            f"Latest task · {self.turns} completed turns · {self.elapsed:.2f}s\n"
            f"Time to first response · {latency}\n"
            f"Reported tokens · {incoming} input · {outgoing} output\n"
            f"Tools · {self.tool_count} completed · {self.tool_seconds:.2f}s\n"
            f"Last request · cached prompt tokens {cache}"
        ))

    def status(self, agent):
        incoming, outgoing = self.token_counts()
        table = Table.grid(padding=(0, 2))
        for label, value in (
            ("Connection", getattr(agent.config, 'connection', None) or 'Flat settings'),
            ("Context mode", context_mode(agent.config)),
            ("Legroom", legroom_state(agent)),
            ("Model", agent.config.model), ("Endpoint", agent.config.base_url),
            ("Session", agent.session.id), ("Journal", str(agent.session.path)),
            ("Settings", str(getattr(agent.config, "config_path", None) or default_config_path())),
            ("MCP settings", str(getattr(agent.config, "mcp_config", None) or "None")),
            ("Theme", self.theme),
            ("Context (last request)", (f"{self.context_tokens if self.context_tokens is not None else '?'} / "
             f"{self.context_limit or '?'} tokens")),
            ("Cached prompt tokens", str(self.cached_tokens if self.cached_tokens is not None else "?")),
            ("Generation speed", f"{self.tokens_per_second:.1f} tok/s" if self.tokens_per_second is not None else "not reported"),
            ("Latest task tokens", f"{incoming} input · {outgoing} output"),
        ):
            table.add_row(Text(label, style=palette(self.theme)["muted"]), Text(value))
        self.console.print(Panel(table, title="Status", border_style=palette(self.theme)["muted"], box=box.ROUNDED))

    def _tool_start(self, data):
        self._stop()
        self._output = ""
        name = data.get("name", "bash")
        arguments = {}
        try:
            arguments = json.loads(data["arguments"])
            if name == "bash":
                command = arguments.get("command") or f"jobs {arguments.get('action', '')} {arguments.get('job_id', '')}"
            else:
                command = json.dumps(arguments, ensure_ascii=False, indent=2)
        except (ValueError, AttributeError):
            command = data["arguments"]
        panel = Panel(
            Syntax(command, "bash" if name == "bash" else "json",
                   background_color="default", word_wrap=True),
            title=Text(name, style=palette(self.theme)["accent"]), title_align="left",
            border_style=palette(self.theme)["muted"],
            box=box.ROUNDED, padding=(0, 1),
        )
        self.activity = command_description(arguments)
        if self.screen:
            self.screen.begin_command(panel, data.get("call_id"), description=self.activity)
        else:
            self.console.print(panel)
        self.state = "running command" if name == "bash" else "calling tool"
        label = "Running command…" if name == "bash" else f"Running {name}…"
        self._spinner(label, "tool")
        if self.screen and name == "bash" and isinstance(arguments, dict) and arguments.get("command"):
            # Bound redraw work even for large scripts and heredocs.
            preview = " ↵ ".join(command[:4096].replace("\t", " ").splitlines())
            started = self._tool_started if self._tool_started is not None else time.monotonic()
            self._running_command = (preview, started)

    def _tool_result(self, result):
        self._stop()
        self.last_tool_result = result
        self._output = ""
        if self.screen:
            self.screen.finish_command(result, tool_result_view(result, styles=self.styles),
                                       tool_result_view(result, True, self.styles))
        else:
            self.console.print(tool_result_view(result, self.show_tools, self.styles))
            if result.get("file_changes") or result.get("file_changes_unavailable"):
                self.console.print(edit_summary(result, self.styles))

    def image_view(self, reference):
        """Return (caption, preview) for a stored image attachment, or None when unavailable."""
        if not self.state_dir or not reference.get("id"):
            return None
        try:
            data, _mime = ImageStore(self.state_dir).read(reference)
        except (ValueError, OSError):
            return None
        if getattr(self.screen, "native_images", False):
            try:
                art = KittyImage(data)
            except (OSError, ValueError):
                return None
        else:
            width = max(1, min(self.console.width - 6, 180))
            art = block_text(data, width, max_rows=max(36, width // 2))
        if art is None:
            return None
        caption = (f"{reference.get('name', 'attachment')} · "
                   f"{reference.get('width', '?')}×{reference.get('height', '?')}")
        return caption, art

    def show_image(self, reference):
        """Print a stored image attachment; True when rendered."""
        view = self.image_view(reference)
        if view is None:
            return False
        caption, art = view
        label = Text(caption, style=self.styles["tool"])
        if self.screen is not None and hasattr(self.screen, "print_image"):
            self.screen.print_image(label, art, ImageStore(self.state_dir).directory / reference["id"])
        else:
            self.console.print(label)
            self.console.print(art, soft_wrap=True)
        return True

    def emit(self, event, **data):
        if self.jsonl:
            return JsonlDisplay.emit(event, **data)
        if not self.interactive:
            # Output goes straight to the caller's terminal. The full-screen view escapes it instead.
            for name, stream in self._streams.items():
                if name != event and (held := stream.flush()):
                    self._emit_headless(name, {"text": held})
            data = ({**data, "text": self._streams[event].feed(data["text"])} if event in self._streams
                    else clean(data))
        if event == "agent_finished":
            label = f"{data['agent_id']} · {data['role']} · {data['state']}"
            if self.screen:
                details = "\n".join([data["task"], *data["activity"], data["output"]])
                self.screen.agent_summary(label, details)
            else:
                self.console.print(Text(label, style=self.styles["muted"]))
            return
        if event == "agent_usage":
            if self.interactive:
                self._emit_terminal(event, data["usage"])
            else:
                self.emit("usage", **data["usage"])
            return
        if event == "connection":
            state = data["state"]
            attempt = f"attempt {data['attempt']}/{data['max_attempts']}"
            if state == "retrying":
                label = f"{data['reason']} · retrying in {data['delay_seconds']:g}s · {attempt}"
            elif state == "connecting":
                label = f"Connecting to model · {attempt}"
            else:
                label = "Waiting for model response"
            if self.interactive:
                self.state = state
                self._spinner(label + " · Ctrl+C to cancel", "connection")
                if self.screen:
                    self.screen.invalidate()
            else:
                self.console.print(Text(label, style=self.styles["muted"]))
            return
        if event == "context_overflow":
            self.console.print("Server context limit reached · trying a shorter history", style=self.styles["warn"])
            return
        if event == "compacting":
            if self.interactive:
                self.state = "compacting"
                label = ("Rendering older context…" if data.get("strategy") == "snapcompact"
                         else "Summarizing older context…")
                self._spinner(label)
            else:
                self.console.print("Compacting older context…", style=self.styles["muted"])
            return
        if event == "compaction_fallback":
            if self.interactive:
                self._stop()
            self.console.print(Text("SnapCompact unavailable: " + data["message"]
                                    + " · Using text summarization.", style=self.styles["warn"]))
            if self.interactive:
                self._spinner("Summarizing older context…")
            return
        if event in {"context_compacted", "compaction_skipped"}:
            if self.interactive:
                self._stop()
            if event == "context_compacted":
                if data.get("strategy") == "snapcompact":
                    label = f"Archived {data['messages']} older messages · {data['frames']} bitmap pages"
                else:
                    label = f"Summarized {data['messages']} older messages"
                if "estimated_before" in data:
                    label += f" · estimated tokens {data['estimated_before']:,} → {data['estimated_after']:,}"
                self.context_tokens = self.tokens_per_second = self.cached_tokens = None
                self.console.print(Text(label, style=self.styles["muted"]))
            else:
                self.console.print(Text("Summary skipped · " + data["message"], style=self.styles["warn"]))
            if self.interactive:
                self.state = "thinking"
                self._spinner("Thinking…  Ctrl+C to interrupt")
            return
        if event == 'retry_available':
            self._stop(discard=True)
            self._reply = []
            self._thinking = []
            action = '/retry' if self.interactive else f"logician --resume {data['session_id']} --retry"
            self.console.print(Text('Request stopped. Use ' + action + ' to continue from saved progress.',
                                   style=self.styles["warn"]))
            return
        if event == "trace_warning":
            self.console.print(Text(data["message"], style=self.styles["warn"]))
            return
        if self.interactive:
            self._emit_terminal(event, data)
            if self.screen:
                self.screen.invalidate()
            return
        self._emit_headless(event, data)

    def _emit_headless(self, event, data):
        """Send responses to stdout and activity to stderr."""
        if event == "turn":
            self._headless_thinking = False
        elif event == "reasoning":
            if not self.show_thinking:
                return
            self._headless_thinking = True
            self.console.print(Text(data["text"], style=self.styles["muted"]), end="")
        elif event == "text":
            if self._headless_thinking:
                self.console.print()
                self._headless_thinking = False
            print(data["text"], end="", flush=True)
        elif event == "shell_output":
            self.console.print(Text(data["text"]), end="")
        elif event == "tool_start":
            self.console.print(Text("\n$ " + data["arguments"]))
        elif event == "tool_result":
            result = data["result"]
            if result.get("background"):
                self.console.print(Text(result.get("output", "")))
                if result.get("error"):
                    self.console.print(Text(result["error"], style="red"))
            elif "error" in result:
                self.console.print(Text(result["error"], style="red"))
            elif "answers" in result:
                answers = result["answers"]
                self.console.print(Text(
                    "[questionnaire dismissed]" if answers == "__dismissed__"
                    else "[answers: " + json.dumps(answers, ensure_ascii=False) + "]",
                    style=self.styles["tool"],
                ))
            elif "is_error" in result:
                self.console.print(Text(result.get("output", "")))
                self.console.print("[tool failed]" if result["is_error"] else "[tool completed]",
                                   markup=False)
            else:
                self.console.print(Text(f"[exit {result['exit_code']}]"))
            if result.get("file_changes") or result.get("file_changes_unavailable"):
                self.console.print(edit_summary(result, self.styles))
        elif event == "error":
            self.console.print(Text(data["message"], style="red"))
        elif event == "mcp_status":
            self.console.print(Text(
                f"[MCP {data['server']}: {data['state']} · {len(data['tools'])} tools]"
                + (f" {data['error']}" if data.get("error") else ""),
            ))
        elif event == "image_attached":
            if not self.show_image(data):
                self.console.print(Text(f"[image: {data['name']} · {data['width']}×{data['height']}]", style=self.styles["tool"]))
        elif event == "context_rejected":
            self.console.print(Text("[context edit rejected: " + data["message"] + "]", style=self.styles["warn"]))
        elif event == "skill_loaded":
            self.console.print(Text(f"[skill: {data['name']}]", style=self.styles["tool"]))
        elif event == "usage":
            incoming, outgoing = (f"{value:,}" if type(value) is int and value >= 0 else "?"
                                  for value in (data.get("prompt_tokens"), data.get("completion_tokens")))
            self.console.print(Text(
                f"[tokens: {incoming} input · {outgoing} output]",
                style=self.styles["muted"],
            ))
        elif event == "meter":
            self.console.print(Text(
                f"\n[{data['elapsed_seconds']}s · {data['context_characters']:,} context characters]",
                style=self.styles["muted"],
            ))
        elif event == "done":
            print(flush=True)

    def _emit_terminal(self, event, data):
        if event in {"text", "reasoning", "tool_start"} and self._task_started is not None and self.first_response is None:
            self.first_response = time.monotonic() - self._task_started
        if event == "turn":
            self._stop()
            self._reply = []
            self._thinking = []
            if data["turn"] == 1:
                self.activity = None
                self.reset_stats()
                self._task_started = time.monotonic()
            self.state = "thinking"
            self._spinner("Thinking…  Ctrl+C to interrupt")
        elif event in {"reasoning", "text"}:
            if event == "reasoning":
                self._thinking.append(data["text"])
                self.state = "thinking"
            else:
                self._reply.append(data["text"])
                self.state = "responding"
            if self._mode != "reply":
                self._start(self._reply_view(), "reply")
            elif self._frame_due():
                self._refresh(self._reply_view())
        elif event == "tool_start":
            self._tool_started = None if data.get("call_id") == "user-shell" else time.monotonic()
            self._tool_start(data)
        elif event == "shell_output":
            self._output = (self._output + data["text"])[-65536:]
            if self._mode == "tool" and self._frame_due():
                preview = Spinner("dots", text="Running command…", style=self.styles["tool"])
                if not self.screen:
                    lines = self._output.splitlines()[-4:]
                    preview = Group(preview, Text("\n".join(lines), style=self.styles["muted"]))
                self._refresh(preview, full=_PendingOutput(self) if self.screen else None)
        elif event == "tool_result":
            if self._tool_started is not None:
                self.tool_seconds += time.monotonic() - self._tool_started
                self.tool_count += 1
                self._tool_started = None
            self._tool_result(data["result"])
        elif event in {"usage", "agent_usage"}:
            for key, field in (("prompt_tokens", "input_tokens"), ("completion_tokens", "output_tokens")):
                value = data.get(key)
                if type(value) is int and value >= 0:
                    self._reported.add(key)
                    setattr(self, field, getattr(self, field) + value)
            if event == "agent_usage":
                return
            prompt = data.get("prompt_tokens")
            self._last_prompt = prompt if type(prompt) is int and prompt > 0 else None
        elif event == "meter":
            self._stop()
            self.turns += 1
            self.context_tokens = self.cached_tokens = self.tokens_per_second = None
            self.context_characters = data["context_characters"]
            self.elapsed = data["elapsed_seconds"]
            for field in ("context_tokens", "context_limit", "cached_tokens", "tokens_per_second"):
                if field in data:
                    setattr(self, field, data[field])
        elif event == "done":
            self._stop()
            self.state = "ready"
            self.activity = None
            if not self.screen:
                incoming, outgoing = self.token_counts()
                self.console.print(Text(
                    f"\n  ✓ {self.elapsed:.1f}s · {incoming} in / {outgoing} out"
                    f" · {self.context_characters:,} context chars\n", style=self.styles["muted"],
                ))
        elif event == "error":
            self._stop()
            self.state = "ready"
            self.activity = None
            self.console.print(Panel(Text(data["message"]), title="Error", border_style="red"))
        elif event == "image_attached":
            if not self.show_image(data):
                self.console.print(Text(f"  Image attached: {data['name']} · {data['width']}×{data['height']}", style=self.styles["tool"]))
        elif event == "context_rejected":
            self.console.print(Text("  Context edit rejected: " + data["message"], style=self.styles["warn"]))
        elif event == "context_changed":
            self.console.print(Text(f"  Context updated: {data['groups']} active groups", style=self.styles["muted"]))
        elif event == "skill_loaded":
            self.console.print(Text(f"  Skill loaded: {data['name']}", style=self.styles["tool"]))
