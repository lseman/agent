"""Full-screen browser for settings that can change between tasks."""

import asyncio
from dataclasses import dataclass

import httpx2
from prompt_toolkit.key_binding import KeyBindings
from prompt_toolkit.keys import Keys
from prompt_toolkit.layout import Window
from prompt_toolkit.layout.controls import FormattedTextControl
from prompt_toolkit.widgets import Frame

from .composer import fit_label
from .config import CONTEXT_MODES, EFFORTS, context_mode
from .themes import NAMES

TOGGLE = ("on", "off")


@dataclass(frozen=True, slots=True)
class Setting:
    tab: str
    section: str
    key: str
    label: str
    description: str
    options: tuple[str, ...] = ()
    command: str = ""


SETTINGS = (
    Setting("Model", "Inference", "model", "Model", "Choose a model from the current server.", command="/model"),
    Setting("Model", "Inference", "reasoning_effort", "Reasoning effort",
            "How much effort the model spends reasoning, where supported.", EFFORTS, "/effort"),
    Setting("Model", "Server", "connection", "Connection",
            "Switch saved connections for this session only.", command="/connection"),
    Setting("Model", "Server", "request_max_retries", "Request retries",
            "Retry failed connections before streaming starts (0–20)."),
    Setting("Behavior", "Agent loop", "max_turns", "Maximum turns", "Limit model turns per task (at least 1)."),
    Setting("Behavior", "Agent loop", "progress_updates", "Progress updates",
            "Ask the model for short updates while it works, with reminders when it goes quiet.", TOGGLE),
    Setting("Behavior", "Context", "context_mode", "Context mode",
            "Summarize automatically, on model overflow, or only on request.", CONTEXT_MODES, "/context-mode"),
    Setting("Behavior", "Context", "compaction_strategy", "Compaction",
            "Use text summaries or the optional SnapCompact renderer.", ("summary", "snapcompact")),
    Setting("Behavior", "Context", "legroom", "Legroom",
            "Compress requests with the optional Legroom package.", TOGGLE, "/legroom"),
    Setting("Tools", "Shell", "bash_timeout_s", "Bash timeout",
            "Default command timeout in seconds (1–86400)."),
    Setting("Tools", "Shell", "checkpoints", "Checkpoints",
            "Snapshot files for /diff and /undo before tasks.", TOGGLE),
    Setting("Tools", "Delegation", "max_subagents", "Maximum subagents",
            "Limit simultaneous workers when delegation is enabled (1–4)."),
    Setting("Display", "Appearance", "theme", "Theme",
            "Choose a terminal palette. Auto follows the terminal background.", ("auto", *NAMES), "/theme"),
    Setting("Display", "Transcript", "show_thinking", "Show thinking",
            "Show reasoning in the transcript when the model provides it.", TOGGLE),
    Setting("Display", "Transcript", "auto_recap", "Automatic recap",
            "After a few idle minutes, ask the model for a short catch-up.", TOGGLE),
)
TABS = tuple(dict.fromkeys(item.tab for item in SETTINGS))


def matches(query, text):
    letters = iter(text.casefold())
    return all(char in letters for char in query)


class SettingsMenu:
    def __init__(self, commands):
        self.commands = commands
        self.screen = commands.screen
        self.tab = self.index = 0
        self.query = self.message = ""
        self.editing = None
        self.draft = ""

    def value(self, item):
        config = self.commands.agent.config
        if item.key == "context_mode":
            return context_mode(config)
        if item.key == "show_thinking":
            return "on" if self.commands.display.show_thinking else "off"
        value = getattr(config, item.key)
        if isinstance(value, bool):
            return "on" if value else "off"
        return str(value) if value is not None else "default"

    def filter(self):
        query = self.query.casefold()
        if not query:
            self.items = [s for s in SETTINGS if s.tab == TABS[self.tab]]
        else:
            # Prefer names over incidental matches in long descriptions.
            self.items = [s for s in SETTINGS if query in s.label.casefold() or query in s.key]
            if not self.items:
                self.items = [s for s in SETTINGS if any(matches(query, field) for field in
                              (s.label, s.key, s.section, s.tab, s.description, self.value(s)))]
        self.index = 0

    async def open(self, query=""):
        self.query = query
        self.filter()
        bindings = KeyBindings()
        for key in ("up", "down", "left", "right", "tab", "s-tab", "pageup", "pagedown",
                    "enter", "escape", "backspace", "c-c", Keys.Any):
            bindings.add(key, eager=True)(self.keypress)
        control = FormattedTextControl(self.render, focusable=True, show_cursor=False,
                                       key_bindings=bindings)
        panel = Frame(Window(control, wrap_lines=False), title=" Settings ", style="class:dialog")
        while True:
            self.answer = asyncio.get_running_loop().create_future()
            result = await self.screen.modal(panel, control, self.answer, fullscreen=True)
            if result is None:
                return
            item, value = result
            try:
                await self.apply(item, value)
            except (ValueError, OSError, RuntimeError, KeyError, TypeError, httpx2.HTTPError) as error:
                self.message = str(error)
                continue
            self.editing = None
            self.message = f"{item.label} · {self.value(item)}"
            self.filter()
            if item in self.items:
                self.index = self.items.index(item)

    async def apply(self, item, value):
        if item.command:
            await self.commands.execute(f"{item.command} {value}".strip())
            return
        if item.key == "show_thinking":
            self.commands.set_thinking(value == "on")
            return
        if not item.options:
            if not value.isdecimal():
                raise ValueError("Enter a whole number.")
            value = int(value)
        elif item.options == TOGGLE:
            value = value == "on"
        self.commands.save(**{item.key: value})
        agent = self.commands.agent
        if item.key == "bash_timeout_s":
            agent.shell.timeout_s = value
        elif item.key == "request_max_retries":
            agent.provider.request_max_retries = value
        elif item.key == "checkpoints":
            agent.configure_review()

    def keypress(self, event):
        if self.answer.done():
            return
        key, char = event.key_sequence[-1].key, event.data
        self.message = ""
        if key == Keys.ControlC:
            self.answer.set_result(None)
        elif self.editing:
            self.edit(key, char)
        elif key == Keys.Escape:
            if self.query:
                self.query = ""
                self.filter()
            else:
                self.answer.set_result(None)
        elif key in (Keys.Left, Keys.Right):
            self.tab = (self.tab + (1 if key == Keys.Right else -1)) % len(TABS)
            self.query = ""
            self.filter()
        elif key in (Keys.Up, Keys.Down) and self.items:
            self.index = (self.index + (1 if key == Keys.Down else -1)) % len(self.items)
        elif key in (Keys.ControlI, Keys.BackTab, Keys.PageDown, Keys.PageUp) and self.items:
            sections = list(dict.fromkeys(s.section for s in self.items))
            step = 1 if key in (Keys.ControlI, Keys.PageDown) else -1
            target = sections[(sections.index(self.items[self.index].section) + step) % len(sections)]
            self.index = next(i for i, s in enumerate(self.items) if s.section == target)
        elif key == Keys.ControlM or (char == " " and not self.query):
            if self.items:
                item = self.items[self.index]
                if item.command and not item.options:
                    self.answer.set_result((item, ""))
                else:
                    self.editing = item
                    self.draft = self.value(item) if item.options else ""
        elif key == Keys.ControlH:
            self.query = self.query[:-1]
            self.filter()
        elif char.isprintable() and len(char) == 1:
            self.query += char
            self.filter()

    def edit(self, key, char):
        item = self.editing
        if key in (Keys.Escape, Keys.ControlI, Keys.BackTab):
            self.editing = None
        elif key == Keys.ControlM or (char == " " and item.options):
            self.answer.set_result((item, self.draft))
        elif item.options:
            if key in (Keys.Up, Keys.Down) or char in ("j", "k"):
                delta = 1 if key == Keys.Down or char == "j" else -1
                self.draft = item.options[(item.options.index(self.draft) + delta) % len(item.options)]
        elif key == Keys.ControlH:
            self.draft = self.draft[:-1]
        elif char.isdecimal():
            self.draft += char

    def render(self):
        size = self.screen.app.output.get_size()
        width = max(1, size.columns - 4)
        compact = size.rows < 13
        height = max(1, size.rows - (6 if compact else 9))
        muted, accent = "class:status-muted", "class:choice-selected"
        out = []
        item = self.items[self.index] if self.items else None
        active_tab = item.tab if item else TABS[self.tab]
        for tab in TABS:
            if tab == active_tab:
                out.append((accent, f"[{tab}]"))
            elif width >= 34:
                out.append((muted, f" {tab} "))
        out.append((muted, "\n" if compact else "\n" + "─" * (width + 2) + "\n"))
        rows = []
        selected = 0
        sidebar = []
        if self.editing:
            out.append((accent, f" {item.label}   ·   {self.value(item)}\n"))
            if item.options:
                rows = [(muted, ("✓ " if v == self.value(item) else "  ") + v) for v in item.options]
                selected = item.options.index(self.draft)
                hint = "↑↓ select · Enter apply · Esc back"
            else:
                rows = [("", self.draft + "▏")]
                hint = "Type value · Enter apply · Esc cancel"
        else:
            count = len(self.items)
            search = (f"Search  {self.query}  ·  {count} {'match' if count == 1 else 'matches'}"
                      if self.query else "Type to search all settings")
            out.append((muted, " " + fit_label(search, width) + "\n"))
            if width >= 70 and not self.query and height >= 2:
                sidebar = list(dict.fromkeys(s.section for s in self.items))
            section = None
            label_width = min(21, max(6, width // 2))
            for setting in self.items:
                if section != setting.section:
                    section = setting.section
                    rows.append((muted, section if not self.query else f"{setting.tab} / {section}"))
                if setting == item:
                    selected = len(rows)
                rows.append(("", f"{fit_label(setting.label, label_width):<{label_width}}  {self.value(setting)}"))
            if not item:
                rows.append((muted, "No matches · Esc clears search"))
            hint = ("↑↓ select · ←→ tabs · Tab section · Enter/Space change · Esc back"
                    if width >= 65 else "↑↓ move  ←→ tabs  Enter edit  Esc back")
        start = max(0, min(selected - height // 2, len(rows) - height))
        for i in range(height):
            if sidebar:
                name = sidebar[i] if i < len(sidebar) else ""
                out.append((accent if name == item.section else muted, f" {name:<13} │ "))
            pos = i + start
            if pos < len(rows):
                style, text = rows[pos]
                active = pos == selected and item is not None
                out.append((accent if active else style, ("❯ " if active else "  ") +
                            fit_label(text, max(1, width - 2 - (17 if sidebar else 0)))))
            out.append(("", "\n"))
        description = item.description if item else ""
        if not compact:
            out.append((muted, " " + fit_label(description, width) + "\n"))
        status = self.message or (description if compact else "")
        out.append(("class:status-busy" if self.message else muted, " " + fit_label(status, width) + "\n"))
        if not compact:
            out.append((muted, "─" * (width + 2) + "\n"))
        out.append((muted, " " + fit_label(hint, width)))
        return out
