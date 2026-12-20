"""Rich terminal presentation; runtime events also support plain text and JSONL."""

import asyncio
import json
import shlex
import time
from collections import deque
from dataclasses import replace
from pathlib import Path

from prompt_toolkit.application import set_app
from rich import box
from rich.console import Console, Group
from rich.live import Live
from rich.markdown import Markdown
from rich.padding import Padding
from rich.panel import Panel
from rich.spinner import Spinner
from rich.syntax import Syntax
from rich.table import Table
from rich.text import Text

from .commands import QUEUED, UserCommands
from .composer import TerminalScreen, status_bar
from .config import Settings, default_config_path, settings_path
from .draft import clipboard_image
from .images import MAX_BATCH_IMAGES, ImageStore
from .themes import resolve as resolve_theme

COMMANDS = {
    "/model": "Choose and save a model: /model [NAME]",
    "/effort": "Choose and save reasoning effort: /effort [LEVEL]",
    "/theme": "Choose and save a theme: /theme [auto|dark|light]",
    "/help": "Commands and keyboard shortcuts",
    "/sessions": "Browse/search sessions: /sessions [query]",
    "/resume": "Resume a conversation: /resume ID",
    "/new": "Start a conversation: /new [name]",
    "/rename": "Name this session: /rename NAME",
    "/fork": "Branch the conversation: /fork [name]",
    "/diff": "Review the last task's file changes",
    "/undo": "Restore the last task's files if unchanged since completion",
    "/thinking": "Show or hide thinking throughout the transcript",
    "/search": "Find text in the transcript",
    "/copy": "Copy the last response, or /copy code [number]",
    "/open": "Open a file in EDITOR: /open PATH[:LINE]",
    "/context": "Open the editable context file in EDITOR",
    "/queue": "Queue a separate follow-up: /queue MESSAGE",
    "/compact": "Compact context: /compact [summary|snapcompact] (vision required for bitmap)",
    "/tools": "Toggle full command output",
    "/status": "Connection, session, and usage",
    "/mcp": "MCP servers and available tools",
    "/skills": "Browse skills; /skills reload refreshes the catalog",
    "/skill": "Use a skill: /skill NAME [task]",
    "/exit": "Save and exit",
}


def response_view(reasoning, content, code_theme="ansi_dark"):
    answer = Markdown(content or "", code_theme=code_theme)
    if not reasoning:
        return answer
    return Group(
        Text("Thinking", style="dim italic"),
        Padding(Text(reasoning, style="dim"), (0, 0, 1, 2)),
        answer,
    )


def tool_result_view(result, expanded=False):
    parts = []
    output = result.get("output", "").rstrip()
    if expanded and result.get("output_path"):
        try:
            with Path(result["output_path"]).open("rb") as stream:
                stream.seek(0, 2)
                size = stream.tell()
                stream.seek(max(0, size - 1_000_000))
                output = stream.read(1_000_000).decode(errors="replace").rstrip()
            if size > 1_000_000:
                parts.append(Text("Showing the last 1 MB; the complete output is in the log file.", style="dim"))
        except OSError:
            parts.append(Text("Full output log is unavailable; showing the saved preview.", style="yellow"))
    lines = output.splitlines()
    if lines:
        parts.append(Text(output if expanded else "\n".join(lines[-6:]), style="dim"))
        if not expanded and len(lines) > 6:
            parts.append(Text(f"  … {len(lines) - 6} earlier lines hidden · /tools to expand", style="dim"))
    if result.get("output_path"):
        parts.append(Text("  Full output: " + result["output_path"], style="dim"))
    elif result.get("truncated"):
        parts.append(Text("  Output exceeded the capture limit; use a log file.", style="yellow"))
    if "answers" in result:
        answers = result["answers"]
        if answers == "__dismissed__":
            parts.append(Text("  ~ user dismissed the questionnaire", style="yellow"))
        else:
            parts.append(Text("  " + json.dumps(answers, ensure_ascii=False), style="cyan"))
    elif "error" in result:
        parts.append(Text("  × " + result["error"], style="red"))
    elif "is_error" in result:
        failed = result["is_error"]
        parts.append(Text("  × tool failed" if failed else "  ✓ tool completed",
                          style="red" if failed else "green"))
    elif result.get("timed_out"):
        parts.append(Text("  × command timed out", style="yellow"))
    elif "exit_code" in result:
        code = result["exit_code"]
        parts.append(Text(f"  {'✓' if code == 0 else '×'} exit {code}", style="green" if code == 0 else "red"))
    parts.append(Text(""))
    return Group(*parts)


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
        self.context_characters = 0
        self.context_tokens = self.context_limit = self.cached_tokens = self.tokens_per_second = None
        self.input_tokens = 0
        self.output_tokens = 0
        self.elapsed = 0
        self._live = None
        self.screen = None
        self.pending = 0
        self.pending_images = 0
        self._mode = None
        self._reply = []
        self._thinking = []
        self._headless_thinking = False
        self._output = ""
        self._last_refresh = 0

    @property
    def code_theme(self):
        return "ansi_light" if resolve_theme(self.theme) == "light" else "ansi_dark"

    def _start(self, renderable, mode, *, transient=False):
        self._stop()
        self._mode = mode
        if self.screen:
            self.screen.show_live(renderable, kind="tool" if mode == "tool" else "reply")
            return
        self._live = Live(
            renderable, console=self.console, refresh_per_second=8,
            transient=transient, vertical_overflow="visible",
        )
        self._live.start()

    def _stop(self):
        if self.screen and self._mode:
            self.screen.finish_live(transient=True)
            if self._mode == "reply":
                if self._thinking:
                    self.screen.print_block("thinking", response_view("".join(self._thinking), ""))
                if self._reply:
                    self.screen.print_block("answer", Markdown("".join(self._reply), code_theme=self.code_theme))
        if self._live:
            if self._mode == "reply" and (self._reply or self._thinking):
                self._live.update(self._response_view())
            self._live.stop()
            self._live = None
        self._mode = None

    def _refresh(self, renderable, full=None):
        now = time.monotonic()
        if now - self._last_refresh >= 0.1:
            if self.screen:
                self.screen.show_live(renderable, kind="tool" if self._mode == "tool" else "reply", full=full)
            elif self._live:
                self._live.update(renderable)
            self._last_refresh = now

    def _response_view(self):
        if not self.show_thinking and not self._reply:
            return Spinner("dots", text="Thinking… (hidden)", style="cyan")
        return response_view("".join(self._thinking) if self.show_thinking else "", "".join(self._reply), self.code_theme)

    def close(self):
        self._stop()

    def footer(self):
        return status_bar(
            self.state + (f" · {self.pending} pending" if self.pending else "")
            + (f" · {self.pending_images} img" if self.pending_images else ""),
            self.model, self.context_characters,
            self.input_tokens, self.output_tokens, self.elapsed,
            context_tokens=self.context_tokens, context_limit=self.context_limit,
            cached_tokens=self.cached_tokens, tokens_per_second=self.tokens_per_second,
        )

    def welcome(self, agent):
        self.model = agent.config.model
        self.context_limit = getattr(agent.provider, "context_limit", None) if hasattr(agent, "provider") else None
        self.context_characters = len(json.dumps(agent.messages()))
        accent = "#135fa6" if resolve_theme(self.theme) == "light" else "#85c5ff"
        self.console.print(Text("╰╱  L O G I C I A N", style=f"bold {accent}"))
        details = Table.grid(padding=(0, 2))
        details.add_column(style="dim", no_wrap=True)
        details.add_column()
        details.add_row("Workspace", Text(str(agent.config.workspace), style="bold"))
        details.add_row("Model", Text(self.model))
        details.add_row("Session", Text(agent.session.id))
        self.console.print(Padding(details, (0, 0, 0, 2)))
        self.console.print("  /help for commands · Ctrl+C interrupts · Ctrl+D exits", style="dim")
        servers = getattr(agent, "mcp_servers", [])
        if servers:
            self.console.print(f"  MCP: {len(servers)} servers available through bash · /mcp for details", style="dim")
        if skills := getattr(agent, "skills", []):
            self.console.print(f"  Skills: {len(skills)} available · /skills to browse", style="dim")
        if agent.session.messages:
            self.console.print(f"\n  Resumed: {getattr(agent.session, 'name', '')}", style="dim")
            history = agent.session.history() if hasattr(agent.session, "history") else agent.session.messages
            for message in history[-500:]:
                if message["role"] == "user":
                    text = str(message.get("content", "")).rsplit("User request:\n", 1)[-1]
                    self.console.print(Text("\n❯ " + text[:2000], style="bold cyan"))
                    for image in message.get("images", []):
                        self.console.print(Text(f"  Image: {image.get('name', 'attachment')} "
                                                f"({image.get('width', '?')}×{image.get('height', '?')})", style="cyan"))
                elif message["role"] == "assistant":
                    if thought := message.get("reasoning_content"):
                        if self.screen:
                            self.screen.print_block("thinking", response_view(thought, ""))
                        elif self.show_thinking:
                            self.console.print(response_view(thought, ""))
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
                                command = call["function"]["arguments"]
                            self.screen.begin_command(Text("$ " + command, style="cyan"), call["id"])
                elif message["role"] == "tool":
                    try:
                        result = json.loads(message["content"])
                        if self.screen:
                            self.screen.finish_command(result, tool_result_view(result), tool_result_view(result, True),
                                                       message.get("tool_call_id"))
                    except (ValueError, TypeError):
                        self.console.print(Text(str(message.get("content", ""))))
        self.console.print()

    def help(self):
        table = Table(box=None, padding=(0, 2), show_header=False)
        table.add_column(style="cyan", no_wrap=True)
        table.add_column()
        for command, description in COMMANDS.items():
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
        self.console.print(Panel(table, title="Commands", border_style="dim", box=box.ROUNDED))

    def status(self, agent):
        table = Table.grid(padding=(0, 2))
        for label, value in (
            ("Model", agent.config.model), ("Endpoint", agent.config.base_url),
            ("Session", agent.session.id), ("Journal", str(agent.session.path)),
            ("Settings", str(getattr(agent.config, "config_path", None) or default_config_path())),
            ("Theme", self.theme),
            ("Context (last request)", (f"{self.context_tokens if self.context_tokens is not None else '?'} / "
             f"{self.context_limit or '?'} tokens")),
            ("Cached prompt tokens", str(self.cached_tokens if self.cached_tokens is not None else "?")),
            ("Generation speed", f"{self.tokens_per_second:.1f} tok/s" if self.tokens_per_second is not None else "not reported"),
            ("Latest task tokens", f"{self.input_tokens:,} input · {self.output_tokens:,} output"),
        ):
            table.add_row(Text(label, style="dim"), Text(value))
        self.console.print(Panel(table, title="Status", border_style="dim", box=box.ROUNDED))

    def _tool_start(self, data):
        self._stop()
        self._output = ""
        name = data.get("name", "bash")
        try:
            arguments = json.loads(data["arguments"])
            if name == "bash":
                command = arguments.get("command", "")
            else:
                command = json.dumps(arguments, ensure_ascii=False, indent=2)
        except (ValueError, AttributeError):
            command = data["arguments"]
        panel = Panel(
            Syntax(command, "bash" if name == "bash" else "json",
                   background_color="default", word_wrap=True),
            title=Text(name, style="cyan"), title_align="left", border_style="dim",
            box=box.ROUNDED, padding=(0, 1),
        )
        if self.screen:
            self.screen.begin_command(panel, data.get("call_id"))
        else:
            self.console.print(panel)
        self.state = "running command" if name == "bash" else "calling tool"
        label = "Running command…" if name == "bash" else f"Running {name}…"
        self._start(Spinner("dots", text=label, style="cyan"), "tool", transient=True)

    def _tool_result(self, result):
        self._stop()
        self.last_tool_result = result
        self._output = ""
        if self.screen:
            self.screen.finish_command(result, tool_result_view(result), tool_result_view(result, True))
        else:
            self.console.print(tool_result_view(result, self.show_tools))

    def emit(self, event, **data):
        if self.jsonl:
            print(json.dumps({"version": 1, "type": event, **data}, ensure_ascii=False), flush=True)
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
                self._start(Spinner("dots", text=label + " · Ctrl+C to cancel", style="cyan"),
                            "connection", transient=True)
                if self.screen:
                    self.screen.invalidate()
            else:
                self.console.print(Text(label, style="dim"))
            return
        if event == "compacting":
            if self.interactive:
                self.state = "compacting"
                label = ("Rendering older context…" if data.get("strategy") == "snapcompact"
                         else "Summarizing older context…")
                self._start(Spinner("dots", text=label, style="cyan"),
                            "thinking", transient=True)
            else:
                self.console.print("Compacting older context…", style="dim")
            return
        if event == "compaction_fallback":
            if self.interactive:
                self._stop()
            self.console.print(Text("SnapCompact unavailable: " + data["message"]
                                    + " · Using text summarization.", style="yellow"))
            if self.interactive:
                self._start(Spinner("dots", text="Summarizing older context…", style="cyan"),
                            "thinking", transient=True)
            return
        if event in {"context_compacted", "compaction_skipped"}:
            if self.interactive:
                self._stop()
            if event == "context_compacted":
                if data.get("strategy") == "snapcompact":
                    label = f"Archived {data['messages']} older messages · {data['frames']} bitmap pages"
                else:
                    label = f"Summarized {data['messages']} older messages"
                self.context_tokens = None
                self.console.print(Text(label, style="dim"))
            else:
                self.console.print(Text("Summary skipped · " + data["message"], style="yellow"))
            if self.interactive:
                self.state = "thinking"
                self._start(Spinner("dots", text="Thinking…  Ctrl+C to interrupt", style="cyan"),
                            "thinking", transient=True)
            return
        if self.interactive:
            self._emit_terminal(event, data)
            if self.screen:
                self.screen.invalidate()
            return
        # Headless text remains easy to pipe: responses on stdout, activity on stderr.
        if event == "turn":
            self._headless_thinking = False
        elif event == "reasoning":
            if not self.show_thinking:
                return
            if not self._headless_thinking:
                self.console.print("Thinking", style="dim italic")
                self._headless_thinking = True
            self.console.print(Text(data["text"], style="dim"), end="")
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
            if "error" in result:
                self.console.print(Text(result["error"], style="red"))
            elif "answers" in result:
                answers = result["answers"]
                self.console.print(Text(
                    "[questionnaire dismissed]" if answers == "__dismissed__"
                    else "[answers: " + json.dumps(answers, ensure_ascii=False) + "]",
                    style="cyan",
                ))
            elif "is_error" in result:
                self.console.print(Text(result.get("output", "")))
                self.console.print("[tool failed]" if result["is_error"] else "[tool completed]",
                                   markup=False)
            else:
                self.console.print(Text(f"[exit {result['exit_code']}]"))
        elif event == "error":
            self.console.print(Text(data["message"], style="red"))
        elif event == "mcp_status":
            self.console.print(Text(
                f"[MCP {data['server']}: {data['state']} · {len(data['tools'])} tools]"
                + (f" {data['error']}" if data.get("error") else ""),
            ))
        elif event == "image_attached":
            self.console.print(Text(f"[image: {data['name']} · {data['width']}×{data['height']}]", style="cyan"))
        elif event == "context_rejected":
            self.console.print(Text("[context edit rejected: " + data["message"] + "]", style="yellow"))
        elif event == "skill_loaded":
            self.console.print(Text(f"[skill: {data['name']}]", style="cyan"))
        elif event == "usage":
            self.console.print(Text(
                f"[tokens: {data['prompt_tokens']:,} input · {data['completion_tokens']:,} output]",
                style="dim",
            ))
        elif event == "meter":
            self.console.print(Text(
                f"\n[{data['elapsed_seconds']}s · {data['context_characters']:,} context characters]",
                style="dim",
            ))
        elif event == "done":
            print(flush=True)

    def _emit_terminal(self, event, data):
        if event == "turn":
            self._stop()
            self._reply = []
            self._thinking = []
            if data["turn"] == 1:
                self.input_tokens = self.output_tokens = 0
            self.state = "thinking"
            self._start(Spinner("dots", text="Thinking…  Ctrl+C to interrupt", style="cyan"),
                        "thinking", transient=True)
        elif event in {"reasoning", "text"}:
            if event == "reasoning":
                self._thinking.append(data["text"])
                self.state = "thinking"
            else:
                self._reply.append(data["text"])
                self.state = "responding"
            rendered = self._response_view()
            if self._mode != "reply":
                self._start(rendered, "reply")
            else:
                self._refresh(rendered)
        elif event == "tool_start":
            self._tool_start(data)
        elif event == "shell_output":
            self._output = (self._output + data["text"])[-65536:]
            if self._mode == "tool":
                lines = self._output.splitlines()[-4:]
                self._refresh(Group(Spinner("dots", text="Running command…", style="cyan"),
                                    Text("\n".join(lines), style="dim")),
                              full=Group(Spinner("dots", text="Running command…", style="cyan"),
                                         Text(self._output, style="dim")))
        elif event == "tool_result":
            self._tool_result(data["result"])
        elif event == "usage":
            self.input_tokens += data["prompt_tokens"]
            self.output_tokens += data["completion_tokens"]
        elif event == "meter":
            self._stop()
            self.context_characters = data["context_characters"]
            self.elapsed = data["elapsed_seconds"]
            for field in ("context_tokens", "context_limit", "cached_tokens", "tokens_per_second"):
                if field in data:
                    setattr(self, field, data[field])
        elif event == "done":
            self._stop()
            self.state = "ready"
            if not self.screen:
                self.console.print(Text(
                    f"\n  ✓ {self.elapsed:.1f}s · {self.input_tokens:,} in / {self.output_tokens:,} out"
                    f" · {self.context_characters:,} context chars\n", style="dim",
                ))
        elif event == "error":
            self._stop()
            self.state = "ready"
            self.console.print(Panel(Text(data["message"]), title="Error", border_style="red"))
        elif event == "image_attached":
            self.console.print(Text(f"  Image attached: {data['name']} · {data['width']}×{data['height']}", style="cyan"))
        elif event == "context_rejected":
            self.console.print(Text("  Context edit rejected: " + data["message"], style="yellow"))
        elif event == "context_changed":
            self.console.print(Text(f"  Context updated: {data['groups']} active groups", style="dim"))
        elif event == "skill_loaded":
            self.console.print(Text(f"  Skill loaded: {data['name']}", style="cyan"))


async def interactive(agent, display):
    queue = deque()
    wake = asyncio.Event()
    running_task = False
    pending_images = []
    display.pending_images = len(pending_images)
    image_store = ImageStore(agent.config.state_dir)
    active = None

    def interrupt():
        if active and not active.done():
            active.cancel()
            return True
        return False

    def exit_screen():
        screen.app.exit()

    def can_steer():
        return running_task and all(item[2] for item in queue)

    def delivery():
        if can_steer():
            return "Steer"
        return "Queue" if queue or (active and not active.done()) else "Send"

    def submit(text):
        if drop_images(text):
            return
        if text in {"/exit", "/quit"}:
            exit_screen()
        elif text == "/help":
            display.help()
        elif text == "/status":
            display.status(agent)
        elif text == "/mcp":
            try:
                if hasattr(agent, "reload_mcp"):
                    agent.reload_mcp()
            except (ValueError, OSError) as error:
                display.console.print(Text(str(error), style="red"))
                return
            servers = getattr(agent, "mcp_servers", [])
            if not servers:
                display.console.print("No MCP servers configured. Use --mcp-config PATH.", style="dim")
            else:
                display.console.print(Text("MCP servers: " + ", ".join(server.name for server in servers)))
                display.console.print("Inspect: logician mcp tools SERVER [TOOL]\n"
                                      "Call: logician mcp call SERVER TOOL '{\"key\":\"value\"}'", markup=False)
        elif text in {"/skills", "/skills reload"}:
            if text.endswith(" reload"):
                agent.reload_skills()
                display.context_characters = len(json.dumps(agent.messages()))
            skills = getattr(agent, "skills", [])
            if not skills:
                display.console.print("No skills found in the configured skill directory.", style="dim")
            else:
                table = Table("Skill", "Description", box=box.SIMPLE)
                for skill in skills:
                    suffix = " (manual only)" if not skill.model_invocation else ""
                    table.add_row(Text(skill.key + suffix), Text(skill.description))
                display.console.print(table)
        elif text == "/skill":
            display.console.print("Usage: /skill NAME [task]", style="dim")
        elif text == "/thinking":
            value = not display.show_thinking
            try:
                path = getattr(agent.config, "config_path", None) or settings_path(state_dir=agent.config.state_dir)
                Settings(path).update({"show_thinking": value})
                agent.config = replace(agent.config, show_thinking=value)
            except (ValueError, OSError) as error:
                display.console.print(Text(str(error), style="red"))
                return
            display.show_thinking = value
            screen.set_hidden("thinking", not display.show_thinking)
            if display._mode == "reply":
                screen.show_live(display._response_view(), kind="reply")
        elif text.startswith("/search "):
            display.show_thinking = display.show_tools = True
            screen.set_expanded_tools(True)
            count = screen.find(text[8:].strip())
            if not count:
                display.console.print("No matches in the displayed transcript.", style="dim")
        elif text == "/search":
            display.console.print("Usage: /search TEXT · PageUp/PageDown to browse", style="dim")
        elif text in {"/tools", "/tools hide", "/tools show"}:
            if text == "/tools":
                display.show_tools = not screen.expanded_tools
                screen.set_expanded_tools(display.show_tools)
                screen.set_hidden("tool", False)
            else:
                screen.set_hidden("tool", text.endswith(" hide"))
        elif text == "/queue":
            display.console.print("Usage: /queue MESSAGE", style="dim")
        elif (text.startswith("/") and text.partition(" ")[0] != "/compact" and not text.startswith("/skill ")
              and text.partition(" ")[0] not in QUEUED and not text.startswith("/queue ")):
            display.console.print("Unknown command. Use /help.", style="red")
        else:
            follow_up = text.startswith("/queue ")
            if follow_up:
                text = text[7:].strip()
            attached = []
            if not text.startswith("!") and text.partition(" ")[0] != "/compact" and text.partition(" ")[0] not in QUEUED:
                attached = list(pending_images)
                pending_images.clear()
                display.pending_images = 0
            steering = (can_steer() and not text.startswith("!") and not follow_up
                        and text.partition(" ")[0] != "/compact" and text.partition(" ")[0] not in QUEUED)
            queue.append((text, attached, steering))
            display.pending = len(queue)
            wake.set()
        screen.invalidate()

    async def execute(text, attached):
        nonlocal running_task
        if text.startswith("!") or text.partition(" ")[0] in QUEUED:
            previous = agent.session.id
            await commands.execute(text)
            if agent.session.id != previous:
                pending_images.clear()
                display.pending_images = 0
        elif text.partition(" ")[0] == "/compact":
            display.state = "compacting"
            display._start(Spinner("dots", text="Compacting context…", style="cyan"),
                           "thinking", transient=True)
            try:
                strategy = text.partition(" ")[2].strip()
                receipt = await agent.compact(strategy) if strategy else await agent.compact()
            finally:
                display.close()
            display.context_characters = len(json.dumps(agent.messages()))
            display.context_tokens = None
            display.state = "ready"
            if receipt and not receipt["changed"]:
                label = "No older context to compact; recent exchanges were kept."
            elif receipt and receipt["strategy"] == "snapcompact":
                label = f"Context archived as {receipt['frames']} bitmap pages; full journal preserved."
            else:
                label = "Context summarized; full journal preserved."
            display.console.print(label, style="dim")
        else:
            display.console.print(Text("\n❯ " + text + "\n", style="bold cyan"))
            commands.flush_shell()
            running_task = True
            try:
                if attached:
                    await agent.run(text, images=attached)
                else:
                    await agent.run(text)
            finally:
                running_task = False

    async def work():
        nonlocal active
        while True:
            while not queue:
                wake.clear()
                await wake.wait()
            text, attached, _steering = queue.popleft()
            display.pending = len(queue)
            active = asyncio.create_task(execute(text, attached))
            try:
                await asyncio.shield(active)
            except asyncio.CancelledError:
                if asyncio.current_task().cancelling():
                    raise
                display.close()
                screen.interrupt_command()
                await agent.shell.close()
                display.state = "ready"
                display.console.print("\nInterrupted; session saved.", style="yellow")
            except Exception as error:  # noqa: BLE001 -- UI boundary keeps the composer alive.
                screen.interrupt_command()
                display.emit("error", message=str(error))
            finally:
                screen.invalidate()

    def consume_steering():
        consumed = False
        while queue and queue[0][2]:
            text, attached, _steering = queue[0]
            # Only remove input once it has been successfully journaled.
            commands.flush_shell()
            agent.add_input(text, images=attached)
            queue.popleft()
            display.close()
            display.console.print(Text("\n❯ " + text + "\n", style="bold cyan"))
            consumed = True
        display.pending = len(queue)
        screen.invalidate()
        return consumed

    def take_back():
        if not queue:
            return False
        text, attached, _steering = queue[-1]
        if len(pending_images) + len(attached) > MAX_BATCH_IMAGES:
            display.console.print("Clear draft images with Alt+Backspace before taking this message back.", style="yellow")
            return True
        queue.pop()
        pending_images.extend(attached)
        display.pending_images = len(pending_images)
        display.pending = len(queue)
        screen.input.text = text
        screen.input.buffer.cursor_position = len(text)
        screen.invalidate()
        return True

    def attach(loaded):
        if len(pending_images) + len(loaded) > MAX_BATCH_IMAGES:
            raise ValueError("Attach at most four images to a message")
        pending_images.extend(loaded)
        display.pending_images = len(pending_images)
        display.console.print(Text("Images for this message: " + ", ".join(i["name"] for i in pending_images),
                                   style="cyan"))
        screen.invalidate()

    async def paste_image():
        try:
            attach([await clipboard_image(image_store)])
        except (ValueError, OSError) as error:
            display.console.print(Text(str(error), style="red"))

    def drop_images(text):
        if "\n" in text or len(text) > 8192:
            return False
        try:
            paths = shlex.split(text)
            if not paths or not all(Path(path).suffix.lower() in {".png", ".jpg", ".jpeg", ".gif", ".webp"}
                                    and (agent.config.workspace / Path(path).expanduser()).is_file()
                                    for path in paths):
                return False
            if len(pending_images) + len(paths) > MAX_BATCH_IMAGES:
                raise ValueError("Attach at most four images to a message")
            attach([image_store.add_file(path, agent.config.workspace) for path in paths])
        except (ValueError, OSError) as error:
            display.console.print(Text(str(error), style="red"))
            return False
        return True

    def remove_image():
        if pending_images:
            pending_images.pop()
            display.pending_images = len(pending_images)
            screen.invalidate()

    def clear_images():
        pending_images.clear()
        display.pending_images = 0
        screen.invalidate()

    async def questionnaire(questions):
        answers = {}
        total = len(questions)
        for index, item in enumerate(questions, 1):
            title = item["header"] or f"Question {index}"
            if total > 1:
                title += f" ({index} of {total})"
            values = [(choice["value"],
                       [("", choice["label"])] +
                       ([("class:status-muted", "  ·  " + choice["description"])]
                        if choice["description"] else []))
                      for choice in item["choices"]]
            answer = await screen.choose(
                title=title, text=item["question"],
                values=values,
            )
            if answer is None:
                return None
            answers[item["id"]] = answer
        return answers

    screen = TerminalScreen(agent.config.state_dir, display.footer, COMMANDS,
                            submit, interrupt, exit_screen, workspace=agent.config.workspace,
                            take_back=take_back, paste_image=paste_image, drop_images=drop_images,
                            delivery=delivery, attachments=pending_images, remove_image=remove_image,
                            clear_images=clear_images, theme=getattr(agent.config, "theme", "auto"))
    previous_before_step = getattr(agent, "before_step", None)
    agent.before_step = consume_steering
    agent.ask.handler = questionnaire
    original_console = display.console
    display.screen = screen
    display.console = screen.console
    screen.set_hidden("thinking", not display.show_thinking)
    display.welcome(agent)
    commands = UserCommands(agent, display, screen)
    with set_app(screen.app):
        worker = asyncio.create_task(work())
    try:
        await screen.app.run_async()
    finally:
        if active and not active.done():
            active.cancel()
        worker.cancel()
        await asyncio.gather(worker, *([active] if active else []), return_exceptions=True)
        display.close()
        screen.interrupt_command()
        agent.before_step = previous_before_step or (lambda: False)
        agent.ask.handler = None
        display.screen = None
        display.console = original_console
        # Restore normal scrollback after leaving the alternate screen.
        original_console.print(Text.from_ansi(screen.visible_transcript), end="")
