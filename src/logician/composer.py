"""A small multiline composer with persistent history and slash completion."""

import asyncio
import difflib
import io
import os
import re
import sys
import time
from collections import deque
from itertools import chain, groupby, islice
from pathlib import Path

from prompt_toolkit.application import Application, get_app, get_app_session
from prompt_toolkit.completion import Completer, Completion
from prompt_toolkit.data_structures import Point
from prompt_toolkit.document import Document
from prompt_toolkit.filters import Condition, has_focus, to_filter
from prompt_toolkit.formatted_text import ANSI, to_formatted_text
from prompt_toolkit.formatted_text.utils import split_lines
from prompt_toolkit.history import FileHistory
from prompt_toolkit.key_binding import ConditionalKeyBindings, KeyBindings
from prompt_toolkit.keys import Keys
from prompt_toolkit.layout import (
    ConditionalContainer,
    DynamicContainer,
    Float,
    FloatContainer,
    HSplit,
    Layout,
    Window,
)
from prompt_toolkit.layout.controls import FormattedTextControl, UIContent
from prompt_toolkit.layout.dimension import Dimension
from prompt_toolkit.layout.menus import CompletionsMenu
from prompt_toolkit.layout.processors import AfterInput, ConditionalProcessor
from prompt_toolkit.lexers import Lexer
from prompt_toolkit.mouse_events import MouseButton, MouseEventType
from prompt_toolkit.output import ColorDepth
from prompt_toolkit.utils import get_cwidth
from prompt_toolkit.widgets import Label, RadioList, SearchToolbar, TextArea
from rich.console import Console
from rich.spinner import Spinner
from rich.text import Text

from .draft import edit_draft
from .file_diff import diff_preview, edit_label
from .imageview import supports_graphics
from .session_panel import SessionPanel, fit_label
from .skills import inline_names, prose
from .themes import rich_styles
from .themes import style as theme_style

TRANSCRIPT_LIMIT = 1_000_000
# Allow split terminal escape sequences without delaying a standalone Esc by 500 ms.
PICKER_ESCAPE_TIMEOUT = 0.035


def compact_count(value):
    for divisor, suffix in ((1_000_000, "m"), (1_000, "k")):
        if value >= divisor:
            return f"{value / divisor:.1f}".removesuffix(".0") + suffix
    return str(value)


def status_bar(state, model, context, input_tokens, output_tokens, elapsed, width=None, *,
               context_tokens=None, context_limit=None, cached_tokens=None, tokens_per_second=None, activity=None):
    """Measured request context when available; secondary details yield on narrow terminals."""
    width = max(0, (width if width is not None else get_app().output.get_size().columns) - 1)
    base, separator, suffix = state.partition(" · ")
    state = {"running command": "running", "responding": "writing"}.get(base, base) + separator + suffix
    color = "status-ready" if base == "ready" else "status-busy"
    left = [(f"class:{color}", " ● "), ("class:status-model", state.capitalize())]
    name = model.rsplit("/", 1)[-1].split(":", 1)[0].removesuffix("-GGUF")
    name = fit_label(name, 24)
    if context_tokens is None and context_limit:
        context_text = "?/" + compact_count(context_limit) + " ctx"
    elif context_tokens is None:
        context_text = compact_count(context) + " chars"
    else:
        context_text = compact_count(context_tokens)
        if context_limit:
            context_text += "/" + compact_count(context_limit)
        context_text += " ctx"
    near_limit = context_limit and context_tokens is not None and context_tokens >= .8 * context_limit
    context_style = "class:status-busy" if near_limit else "class:status-value"
    right = [(context_style, context_text)]
    separator = ("class:status-muted", "  ·  ")

    def cells(fragments):
        return sum(get_cwidth(text) for _, text in fragments)

    # Reserve room for activity and context before adding optional details.
    available = width - cells(left) - cells(right) - 4  # minimum gap and right margin
    if available < 0:
        if width <= 3:
            return [(left[0][0], left[0][1][:width])]
        return [left[0], ("class:status-model", fit_label(state.capitalize(), width - 3))]

    def add_detail(group, text):
        nonlocal available
        detail = [separator, ("class:status-muted", text)]
        if text and cells(detail) <= available:
            group.extend(detail)
            available -= cells(detail)

    add_detail(left, fit_label(activity, min(36, max(0, available - 5))) if activity else "")
    add_detail(left, name)
    if context_limit and context_tokens is not None:
        percent = max(0, round(100 * context_tokens / context_limit))
        meter = f" {percent}%"
        if get_cwidth(meter) <= available:
            right.append((context_style, meter))
            available -= get_cwidth(meter)
    if base != "ready" or width >= 120:
        if tokens_per_second is not None:
            add_detail(right, f"{tokens_per_second:.1f} tok/s")
        if input_tokens or output_tokens:
            incoming = compact_count(input_tokens) if input_tokens is not None else "?"
            outgoing = compact_count(output_tokens) if output_tokens is not None else "?"
            add_detail(right, f"↑{incoming} ↓{outgoing} tok")
        if elapsed:
            add_detail(right, f"{elapsed:.1f}s")
        if cached_tokens is not None and width >= 120:
            add_detail(right, f"{compact_count(cached_tokens)} cached")
    gap = width - cells(left) - cells(right) - 1
    return [*left, ("", " " * gap), *right, ("", " ")]


class CommandCompleter(Completer):
    def __init__(self, commands, workspace=None, inline_skills=None):
        self.commands = commands
        self.inline_skills = inline_skills
        self.workspace = workspace or Path.cwd()

    def get_completions(self, document, complete_event):
        text = document.text_before_cursor
        if text.startswith("/") and not any(character.isspace() for character in text):
            query = text.casefold()
            matches = [(command, description) for command, description in self.commands.items()
                       if command.casefold().startswith(query)]
            if not matches:
                words = re.findall(r"\w+", query)
                matches = [(command, description) for command, description in self.commands.items()
                           if words and all(word in (command + " " + description).casefold()
                                            for word in words)]
            for command, description in matches:
                yield Completion(command, start_position=-len(text), display_meta=description)
        elif self.inline_skills and (match := re.search(r"\s(/[A-Za-z0-9_-]*)$", prose(text))):
            # Inside a message only skills complete, and one already named is not offered again.
            word = match[1].casefold()
            named = inline_names(text[:-len(word)])
            offered = [(name, about) for name, about in self.inline_skills(text) if name.casefold() not in named]
            starts = [item for item in offered if ("/" + item[0].casefold()).startswith(word)]
            inside = [item for item in offered if item not in starts and word[1:] in item[0].casefold()]
            for name, about in starts + inside:
                yield Completion("/" + name, start_position=-len(word), display_meta=about)
        match = re.search(r'(?:^|\s)@("[^"\n]*|[^\s"]*)$', text)
        if match:
            token = match[1]
            partial = token.lstrip('"')
            path = Path(partial).expanduser()
            parent = path.parent if partial and not partial.endswith("/") else path
            prefix = path.name if partial and not partial.endswith("/") else ""
            directory = parent if parent.is_absolute() else self.workspace / parent
            try:
                entries = sorted(islice(directory.iterdir(), 2000), key=lambda item: item.name.casefold())
                for entry in entries:
                    if not entry.name.casefold().startswith(prefix.casefold()):
                        continue
                    if entry.name.startswith(".") and not prefix.startswith("."):
                        continue
                    if entry.name in {"node_modules", "__pycache__"} and not prefix:
                        continue
                    name = partial[:len(partial) - len(prefix)] + entry.name
                    is_directory = entry.is_dir()
                    name += "/" if is_directory else ""
                    if any(c.isspace() for c in name) or token.startswith('"'):
                        name = '"' + name + ("" if is_directory else '"')
                    yield Completion(name, start_position=-len(token),
                                     display_meta="directory" if is_directory else "file")
            except OSError:
                return


class DraftLexer(Lexer):
    """Style references in place so selection, history and submission still use plain text."""

    tokens = re.compile(r'(?<!\S)@(?:"[^"]*"|[^\s"]+)|\[Paste \d+: \d+ lines, \d+ chars\]')

    def lex_document(self, document):
        def fragments(index):
            line = document.lines[index]
            parts = []
            offset = 0
            if index == 0 and (command := re.match(r"/\S*|!!?", line)):
                parts.append(("class:composer-mode", command.group()))
                offset = command.end()
            for match in self.tokens.finditer(line, offset):
                parts.append(("", line[offset:match.start()]))
                parts.append(("class:attachment", match.group()))
                offset = match.end()
            return [*parts, ("", line[offset:])]

        return fragments


class TranscriptControl(FormattedTextControl):
    """Reuse indexed transcript lines and format only rows requested by the window."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._history_lines = [[]]
        self._transcript_fragments = None
        self._tail = [[]]

    def set_history(self, fragments):
        self._history_lines = list(split_lines(fragments))
        self._transcript_fragments = None

    def create_content(self, width, height):
        fragments = self.text()
        if fragments is not self._transcript_fragments:
            # Only the last history line can share a row with live output.
            tail = list(split_lines(fragments))
            tail[0] = self._history_lines[-1] + tail[0]
            self._tail = tail
            self._transcript_fragments = fragments

        history, tail = self._history_lines, self._tail
        boundary = len(history) - 1

        def get_line(index):
            line = history[index] if index < boundary else tail[index - boundary]
            return [(part[0], part[1]) for part in line]

        return UIContent(
            get_line=get_line, line_count=boundary + len(tail), show_cursor=False,
            cursor_position=self.get_cursor_position(),
        )

    def mouse_handler(self, event):
        row = event.position.y
        boundary = len(self._history_lines) - 1
        if 0 <= row < boundary + len(self._tail):
            line = self._history_lines[row] if row < boundary else self._tail[row - boundary]
            end = 0
            for part in line:
                end += len(part[1])
                if end > event.position.x:
                    return part[2](event) if len(part) >= 3 else NotImplemented
        return NotImplemented


class TerminalScreen:
    """One persistent application owns the transcript, composer, and footer."""

    encoding = "utf-8"

    def __init__(self, state_dir, footer, commands, submit, interrupt, exit, *,
                 terminal_input=None, terminal_output=None, workspace=None,
                 take_back=None, paste_image=None, drop_images=None, clear_images=None, theme="auto",
                 delivery=None, attachments=None, remove_image=None, pending_messages=None, background_jobs=None,
                 working=None, resume_session=None, current_session=None, inline_skills=None):
        state_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.sessions = SessionPanel(state_dir, workspace, current=current_session, resume=resume_session,
                                     closed=self._sessions_closed)
        history = state_dir / "input-history"
        history.touch(mode=0o600, exist_ok=True)
        self._pastes = {}
        self._paste_counter = 0
        self._blocks = deque()
        self._characters = 0
        self.hidden_kinds = set()
        self.expanded_tools = False
        self.search_query = ""
        self.live = None
        self.live_full = None
        self.live_kind = "reply"
        self._live_prefix = self._prefix_cache = None
        self.scroll_offset = 0
        self._reading_top = None
        self._cache_key = None
        self._history_text = self._live_text = ""
        self._history_plain = [""]
        self._plain_lines = [""]
        self.theme = theme
        self._history_fragments = []
        self._live_query = ""
        self._live_fragments = []
        self._history_width = None
        self._fragment_parts_cache = {}
        self._keep_view = False
        self._modal = None
        self._fullscreen = False
        self._rows = 1
        self._version = 0
        self.console = Console(file=self, force_terminal=True, color_system="truecolor",
                               highlight=False)
        self.search = SearchToolbar()

        def placeholder():
            width = get_app().output.get_size().columns
            return [("class:status-muted", fit_label("Ask Logician…", max(0, width - 5)))]

        def line_prefix(line, wrap):
            if get_app().output.get_size().columns <= 4:
                return []
            if line == 0 and wrap == 0:
                return [("class:prompt", " ❯ ")]
            return [("", "   ")]

        self.input = TextArea(
            multiline=True, height=Dimension(min=1, max=8), dont_extend_height=True,
            get_line_prefix=line_prefix, style="class:composer", lexer=DraftLexer(),
            input_processors=[ConditionalProcessor(AfterInput(placeholder),
                                                   Condition(lambda: not self.input.text))],
            history=FileHistory(str(history)), search_field=self.search,
            completer=CommandCompleter(commands, workspace, inline_skills), complete_while_typing=True,
            accept_handler=lambda buffer: self._accept(buffer, submit),
        )
        self.input.buffer.enable_history_search = to_filter(True)

        def heading():
            width = get_app().output.get_size().columns
            text = self.input.text.lstrip()
            if text.startswith("!!"):
                mode = "Private shell"
            elif text.startswith("!"):
                mode = "Shell"
            elif text.startswith("/queue "):
                mode = "Queue"
            elif text.startswith("/") and not text.startswith("/skill "):
                mode = "Command"
            else:
                mode = delivery() if delivery else "Send"
            label = f"── {mode} "
            parts = [("class:composer-rule", "── "),
                     ("class:composer-mode", f"{mode} ")]
            remaining = width - get_cwidth(label)
            if attachments:
                for image in attachments:
                    if remaining < 9:
                        break
                    name = fit_label(image["name"], min(22, remaining - 5))
                    parts.extend([("class:attachment", f" {name} "), ("", " ")])
                    remaining -= get_cwidth(name) + 3
            parts.append(("class:composer-rule", "─" * max(0, remaining - 1)))
            return parts

        def hints():
            width = get_app().output.get_size().columns
            text = self.input.text.lstrip()
            items = []
            if self.scroll_offset:
                items.append("Ctrl+End follow")
            if attachments:
                items.append("Alt+X remove last image")
            if text.startswith("/queue "):
                items.append("Alt+Q remove /queue")
            elif text.startswith("/"):
                items.append(commands.get(text.split()[0], "Tab complete"))
            elif text.startswith("!"):
                items.append("Output stays private" if text.startswith("!!") else "Output shared with next message")
            elif delivery and delivery() == "Steer":
                items.append("Alt+Q queue instead")
            elif not text:
                items.extend(["@ files", "/ commands", "Ctrl+V image", "← sessions"])
            lines = self.input.document.line_count
            if lines > 1:
                items.append(f"Line {self.input.document.cursor_position_row + 1}/{lines}")
            if not items:
                items.append("Alt+Enter new line")
            if text and not text.startswith(("/", "!")):
                items.append("Ctrl+G editor")
            line = "── " + items[0]
            for item in items[1:]:
                if get_cwidth(line + "   " + item) <= width - 1:
                    line += "   " + item
            line = fit_label(line, max(0, width - 1))
            remaining = width - 1 - get_cwidth(line)
            return [("class:composer-rule", line[:3]),
                    ("class:status-hint", line[3:]),
                    ("class:composer-rule", " " + "─" * (remaining - 1) if remaining else "")]

        def strip(callback, min_rows):
            return ConditionalContainer(
                Window(FormattedTextControl(callback), height=1, wrap_lines=False, style="class:composer"),
                filter=Condition(lambda: get_app().output.get_size().rows >= min_rows),
            )

        header = strip(heading, 6)
        shortcuts = strip(hints, 10)
        self.output = Window(
            TranscriptControl(
                self._content, show_cursor=False,
                get_cursor_position=lambda: Point(
                    0, self._reading_top if self.scroll_offset and self._reading_top is not None
                    else max(0, self._rows - 1 - self.scroll_offset)),
            ), wrap_lines=True, always_hide_cursor=True,
        )
        self.footer = Window(
            FormattedTextControl(footer), height=1, dont_extend_height=True,
            wrap_lines=False, style="class:bottom-toolbar",
        )
        bindings = KeyBindings()

        @bindings.add("enter", filter=has_focus(self.input))
        def send(event):
            buffer = self.input.buffer
            if buffer.complete_state and buffer.complete_state.current_completion:
                buffer.complete_state = None
                return
            self.input.buffer.validate_and_handle()

        @bindings.add("escape", "enter", filter=has_focus(self.input))
        def newline(event):
            self.input.buffer.insert_text("\n")

        @bindings.add("escape", "q", filter=has_focus(self.input))
        def toggle_queue(event):
            buffer = self.input.buffer
            prefix = "/queue "
            if buffer.text.startswith(prefix):
                position = max(0, buffer.cursor_position - len(prefix))
                buffer.document = Document(buffer.text[len(prefix):], position)
            elif not buffer.text.lstrip().startswith(("/", "!")):
                buffer.document = Document(prefix + buffer.text, buffer.cursor_position + len(prefix))

        @bindings.add("escape", "x", filter=has_focus(self.input) & Condition(lambda: bool(attachments)))
        def remove_last_image(event):
            if remove_image:
                remove_image()

        @bindings.add("up", filter=has_focus(self.input) & Condition(lambda: not self.input.text))
        def recover(event):
            if not take_back or not take_back():
                self.input.buffer.history_backward()

        @bindings.add("c-g", filter=has_focus(self.input))
        @bindings.add("c-x", "c-e", filter=has_focus(self.input))
        async def editor(event):
            original = self.input.text
            self.input.buffer.read_only = to_filter(True)
            try:
                edited = await edit_draft(self.expand_pastes(original))
                self.input.buffer.read_only = to_filter(False)
                self.input.text = edited
                self.input.buffer.cursor_position = len(edited)
                self._pastes.clear()
            except (ValueError, OSError, UnicodeError) as error:
                self.console.print(Text(str(error), style="red"))
            finally:
                self.input.buffer.read_only = to_filter(False)

        @bindings.add("escape", "backspace", filter=has_focus(self.input) & Condition(lambda: not self.input.text))
        def clear_attachments(event):
            if clear_images:
                clear_images()

        @bindings.add("c-v", filter=has_focus(self.input))
        async def image(event):
            if paste_image:
                await paste_image()

        @bindings.add(Keys.BracketedPaste, filter=has_focus(self.input))
        def paste(event):
            text = event.data.replace("\r\n", "\n").replace("\r", "\n")
            if drop_images and drop_images(text):
                return
            if len(text) > 1000 or text.count("\n") >= 10:
                self._paste_counter += 1
                marker = f"[Paste {self._paste_counter}: {len(text.splitlines())} lines, {len(text)} chars]"
                self._pastes[marker] = text
                text = marker
            self.input.buffer.insert_text(text)

        @bindings.add("escape", filter=Condition(lambda: bool(working and working())))
        def interrupt_work(event):
            interrupt()

        @bindings.add("c-c")
        def cancel(event):
            if not interrupt():
                self.input.buffer.reset()

        @bindings.add("c-d", filter=has_focus(self.input))
        def quit_or_delete(event):
            if self.input.text:
                self.input.buffer.delete()
            else:
                exit()

        def scroll(lines):
            info = self.output.render_info
            height = info.window_height if info else 1
            limit = max(0, self._rows - height)
            self.scroll_offset = min(limit, max(0, self.scroll_offset + lines))
            if self.scroll_offset and info:
                top = self._reading_top if self._reading_top is not None else info.first_visible_line()
                self._reading_top = max(0, top - lines)
                self.output.vertical_scroll = self._reading_top
            else:
                self._reading_top = None
                self.output.vertical_scroll = 0

        def route_wheel(handler):
            def handle(event):
                if event.event_type == MouseEventType.SCROLL_UP:
                    scroll(3)
                elif event.event_type == MouseEventType.SCROLL_DOWN:
                    scroll(-3)
                else:
                    return handler(event)
            return handle

        for control in (self.output.content, self.input.control, self.search.control, self.footer.content,
                        header.content.content, shortcuts.content.content):
            control.mouse_handler = route_wheel(control.mouse_handler)

        @bindings.add(Keys.ScrollUp)
        @bindings.add("pageup")
        def page_up(event):
            scroll(3 if event.key_sequence[0].key == Keys.ScrollUp else self._page_size())

        @bindings.add(Keys.ScrollDown)
        @bindings.add("pagedown")
        def page_down(event):
            scroll(-3 if event.key_sequence[0].key == Keys.ScrollDown else -self._page_size())

        @bindings.add("c-o")
        def toggle_output(event):
            self.set_expanded_tools(not self.expanded_tools)

        @bindings.add("c-end")
        def follow(event):
            self.scroll_offset = 0
            self._reading_top = None

        @bindings.add("left", filter=has_focus(self.input)
                      & Condition(lambda: not self.input.text and resume_session is not None))
        def sessions_menu(event):
            self.open_sessions()

        empty_picker = Window(height=0)
        pending_view = ConditionalContainer(
            Window(FormattedTextControl(pending_messages or list), wrap_lines=True,
                   dont_extend_height=True, height=Dimension(max=5)),
            filter=Condition(lambda: self._modal is None and bool(pending_messages and pending_messages())),
        )
        jobs_view = ConditionalContainer(
            Window(FormattedTextControl(background_jobs or list), wrap_lines=True,
                   dont_extend_height=True, height=Dimension(max=3)),
            filter=Condition(lambda: self._modal is None and bool(background_jobs and background_jobs())),
        )
        self._layout = FloatContainer(
            content=HSplit([
                self.output,
                jobs_view,
                pending_view,
                DynamicContainer(lambda: self._modal if self._modal is not None else empty_picker),
                ConditionalContainer(
                    Window(FormattedTextControl(working or list), height=Dimension(min=1, max=2),
                           dont_extend_height=True, wrap_lines=False),
                    filter=Condition(lambda: self._modal is None and bool(working and working())
                                     and get_app().output.get_size().rows >= 10),
                ),
                header, self.input, shortcuts, self.search, self.footer,
            ]),
            floats=[
                Float(xcursor=True, ycursor=True, content=CompletionsMenu(max_height=6)),
                self.sessions.float,
            ],
        )
        self._image_lines = {}
        self._placements = {}
        self._image_cache = {}
        self._sync_images = False
        self._image_screen_size = None
        self.native_images = supports_graphics(terminal_output or get_app_session().output)
        truecolor = self.native_images or os.getenv("COLORTERM", "").lower() in ("truecolor", "24bit")
        self.app = Application(
            layout=Layout(DynamicContainer(lambda: self._modal if self._fullscreen else self._layout),
                          focused_element=self.input),
            full_screen=True, mouse_support=True,
            key_bindings=ConditionalKeyBindings(bindings, Condition(lambda: self._modal is None)),
            refresh_interval=0.125, min_redraw_interval=1 / 60,
            input=terminal_input, output=terminal_output,
            color_depth=ColorDepth.DEPTH_24_BIT if truecolor else None,
            before_render=self._before_images if self.native_images else None,
            after_render=self._draw_images if self.native_images else None,
            style=theme_style(theme),
        )
        self.console.width = max(1, self.app.output.get_size().columns)

    def open_sessions(self, query=""):
        """Browse this workspace's sessions beside the transcript; Enter resumes the selection."""
        if not self.sessions.is_open and self._modal is None:
            self.sessions.open(query)
            self._panel_timeout, self.app.ttimeoutlen = self.app.ttimeoutlen, PICKER_ESCAPE_TIMEOUT
            self.app.layout.focus(self.sessions.field)
            self.invalidate()

    def _sessions_closed(self):
        self.app.ttimeoutlen = self._panel_timeout
        self.app.layout.focus(self.input)
        self.invalidate()

    async def choose(self, *, title, text, values, default=None):
        """A modal picker shares the screen's renderer, input, and lifetime."""
        answer = asyncio.get_running_loop().create_future()
        choices = RadioList(
            values=values, default=default, select_on_focus=True, show_scrollbar=False,
            show_numbers=True, show_cursor=False, open_character="", select_character="›",
            close_character="", container_style="class:choice-list", default_style="class:choice",
            selected_style="class:choice-selected", checked_style="", number_style="class:choice-number",
        )
        choices.window.wrap_lines = to_filter(True)

        def finish(value):
            if not answer.done():
                answer.set_result(value)

        bindings = KeyBindings()

        @bindings.add("escape", eager=True)
        def dismiss(event):
            finish(None)

        @bindings.add("c-c")
        def cancel(event):
            answer.cancel()

        @choices.control.key_bindings.add("enter")
        def accept(event):
            finish(choices.current_value)

        def action(confirm):
            def click(event):
                if event.event_type == MouseEventType.MOUSE_UP and event.button == MouseButton.LEFT:
                    finish(choices.current_value if confirm else None)
            return click

        shortcuts = FormattedTextControl([
            ("class:status-muted", "↑/↓ choose  ·  "),
            ("class:choice-action", "Enter Confirm", action(True)),
            ("class:status-muted", "  ·  "),
            ("class:status-muted", "Esc Cancel", action(False)),
        ])
        panel = HSplit(
            [Label(title, style="class:composer-mode", dont_extend_height=True),
             Label(text, dont_extend_height=True), Window(height=1), choices, Window(height=1),
             Window(shortcuts, wrap_lines=True, dont_extend_height=True)],
            key_bindings=bindings, modal=True, style="class:composer",
        )
        return await self.modal(panel, choices, answer)

    async def modal(self, panel, focus, answer, *, fullscreen=False):
        if self._modal is not None:
            raise RuntimeError("Another picker is already open")
        self.sessions.close()  # A question from the running task takes precedence.
        previous_focus = self.app.layout.current_control
        self._modal = panel
        self._fullscreen = fullscreen
        previous_timeout = self.app.ttimeoutlen
        try:
            self.app.layout.focus(focus)
            self.app.ttimeoutlen = PICKER_ESCAPE_TIMEOUT
            self.invalidate()
            return await answer
        finally:
            self.app.ttimeoutlen = previous_timeout
            self._fullscreen = False
            self._modal = None
            self.app.layout.focus(previous_focus)
            self.invalidate()

    @property
    def styles(self):
        return rich_styles(self.theme)

    def set_theme(self, name):
        self.theme = name
        self.app.style = theme_style(name)
        for block in self._blocks:
            if "renderable" in block:
                full = block["full_renderable"]
                block["text"] = self._encode(block["renderable"])
                block["full"] = self._encode(full) if full is not None else None
                self._size_block(block)
        self._trim_history()

    def expand_pastes(self, text):
        for marker, content in self._pastes.items():
            text = text.replace(marker, content)
        return text

    def _accept(self, buffer, submit):
        text = self.expand_pastes(buffer.text).strip()
        if text:
            self.scroll_offset = 0
            self._reading_top = None
            buffer.text = text
            submit(text)
            self._pastes.clear()
        return False

    def _page_size(self):
        return max(1, self.app.output.get_size().rows // 2)

    @property
    def transcript(self):
        return "".join(self._block_text(block) for block in self._blocks)

    @property
    def visible_transcript(self):
        return "".join(self._block_text(block) for block in self._blocks
                       if block["kind"] not in self.hidden_kinds)

    def _block_text(self, block):
        return "".join(text for text, _ in self._block_parts(block))

    def _block_parts(self, block):
        if "agent" in block:
            opened = block.get("expanded", self.expanded_tools)
            label = ("▾ " if opened else "▸ ") + block["agent"]
            parts = [(self._encode(Text(label, style=self.styles["muted"])), self._disclosure(block, "expanded", opened))]
            if opened:
                parts.append((block["full"], None))
            return parts
        if "open_image" in block:
            return [(block["text"], block["open_image"])]
        if "commands" not in block:
            text = block.get("full") if self.expanded_tools and block.get("full") else block["text"]
            return [(text, None)]
        # Match the transcript's existing retention cap without dropping handlers.
        remaining, parts = TRANSCRIPT_LIMIT, []
        for text, handler in reversed(list(self._command_parts(block))):
            if remaining <= 0:
                break
            text = text[-remaining:]
            parts.append((text, handler))
            remaining -= len(text)
        return list(reversed(parts))

    def _disclosure(self, target, key, current, group=None):
        def click(event):
            if event.event_type != MouseEventType.MOUSE_UP or event.button != MouseButton.LEFT:
                return NotImplemented
            target[key] = not target.get(key, current)
            if group is not None:
                group["expanded"] = True
            self._keep_view = True
            self._history_changed()
        return click

    @staticmethod
    def _command_failed(item):
        result = item["result"]
        if result and result.get("background") and result.get("state") == "stopped" and not result.get("error"):
            return False  # A requested job stop is successful even when its process exits on TERM.
        return result is not None and (result.get("error") or result.get("is_error") or
                                       result.get("timed_out") or
                                       result.get("exit_code", 0) not in (None, 0))

    def _command_parts(self, block):
        commands = block["commands"]
        opened = block.get("expanded", self.expanded_tools)
        running = any(item["result"] is None for item in commands)
        count = len(commands)
        failed = sum(bool(self._command_failed(item)) for item in commands)
        title = f"{'▾' if opened else '▸'} {'Running' if running else 'Ran'} {count} tool{'s' if count != 1 else ''}"
        if failed:
            title += f" · {failed} failed"
        yield self._encode(Text(title, style=self.styles["muted"])), self._disclosure(block, "expanded", opened)
        width = max(1, self.app.output.get_size().columns)
        for item in commands:
            yield from self._edit_parts(item)
            failure = self._command_failed(item)
            if not opened and not failure:
                continue
            expanded = item.get("expanded", self.expanded_tools) if opened else False
            state = "running" if item["result"] is None else "failed" if failure else "done"
            label = fit_label(f"  {'▾' if expanded else '▸'} {item['label']} · {state}", width)
            yield self._encode(Text(label, style=self.styles["warn"] if failure else self.styles["muted"])), self._disclosure(item, "expanded", expanded, block)
            if expanded:
                yield item["panel"] + item["detail"], None
            elif failure:
                yield item["preview"], None

    def _edit_parts(self, item):
        if (item["result"] or {}).get("file_changes_unavailable"):
            yield self._encode(Text("File change summary unavailable; use /diff.", style=self.styles["warn"])), None
        for change in (item["result"] or {}).get("file_changes", []):
            expanded = item.setdefault("file_expanded", {}).get(change["path"], False)
            width = max(1, self.app.output.get_size().columns)
            label = edit_label(change, width, self.styles)
            toggle = self._disclosure(item["file_expanded"], change["path"], expanded)
            cache = item.setdefault("diff_cache", {})
            if change["path"] not in cache:
                try:
                    with Path(change["diff_path"]).open("rb") as stream:
                        raw = stream.read(65537)
                    text = raw[:65536].decode(errors="replace")
                    if len(raw) > 65536:
                        text += "\n… Preview truncated; full diff: " + change["diff_path"]
                    cache[change["path"]] = text
                except OSError:
                    cache[change["path"]] = "Saved diff is unavailable; use /diff."
            full = diff_preview(cache[change["path"]], width, limit=None, theme=self.theme)
            compact = diff_preview(cache[change["path"]], width, theme=self.theme)
            has_details = full.plain != compact.plain
            yield self._encode(label), toggle if has_details else None
            preview = full if expanded else compact
            yield self._encode(preview), None
            if has_details:
                yield self._encode(Text("    − Hide details" if expanded else "    + Show details",
                                        style=self.styles["muted"])), toggle

    def _size_block(self, block):
        previous = block.get("size", 0)
        for key in ("text", "full"):
            if block.get(key):
                block[key] = block[key][-TRANSCRIPT_LIMIT:]
        block["size"] = max(len(block["text"]), len(block.get("full") or ""))
        self._characters += block["size"] - previous

    def _trim_history(self):
        while self._characters > TRANSCRIPT_LIMIT and len(self._blocks) > 1:
            self._characters -= self._blocks.popleft()["size"]
        self._history_changed()

    def _append(self, block):
        self._size_block(block)
        self._blocks.append(block)
        self._trim_history()

    def _before_images(self, app):
        if not app.renderer._in_alternate_screen:
            # Returning from an external editor starts a fresh alternate screen.
            self._image_cache.clear()
            self._placements.clear()
        self._sync_images = bool(self._placements) and not app.is_done
        if self._sync_images:
            # Present prompt_toolkit's text grid and our placements in one frame.
            app.output.write_raw("\033[?2026h")

    def _draw_images(self, app):
        if not self._image_lines and not self._image_cache and not self._sync_images:
            return
        try:
            self._update_images(app)
        finally:
            if self._sync_images:
                app.output.write_raw("\033[?2026l")
            app.output.flush()

    def _update_images(self, app):
        if app.is_done or not self._image_lines:
            for image in self._image_cache:
                image.remove(app.output, unload=True)
            self._image_cache.clear()
            self._placements.clear()
            return

        # Render after prompt_toolkit clears and redraws its text grid.
        info = self.output.render_info
        visible = {}
        if info and not self._fullscreen and not self.input.buffer.complete_state:
            for y, line in info.visible_line_to_input_line.items():
                if line in self._image_lines and 0 <= y < info.window_height:
                    image, first, columns, rows = self._image_lines[line]
                    if image not in visible:
                        visible[image] = (info._x_offset, info._y_offset + y,
                                          columns, rows, first, 0)
                    placement = visible[image]
                    visible[image] = (*placement[:-1], placement[-1] + 1)
        # A resize can erase the entire screen even if the image still fits.
        size = app.output.get_size()
        resized = size != self._image_screen_size
        self._image_screen_size = size
        if not resized and visible == self._placements:
            return
        for image in self._placements.keys() - visible.keys():
            image.remove(app.output)
        for image, placement in visible.items():
            if resized or self._placements.get(image) != placement:
                image.draw(app.output, *placement, cached=image in self._image_cache)
            # Keep the most recently visible images at the end for reverse scrolling.
            self._image_cache.pop(image, None)
            self._image_cache[image] = None
        # Twelve 960 x 640 RGBA previews take at most 29 MiB of terminal storage.
        limit = max(12, len(visible))
        while len(self._image_cache) > limit:
            image = next(iter(self._image_cache))
            del self._image_cache[image]
            image.remove(app.output, unload=True)
        self._placements = visible

    def print_image(self, caption, image, path):
        async def open_image():
            try:
                if sys.platform == "win32":
                    os.startfile(str(path))
                    return
                viewer = "open" if sys.platform == "darwin" else "xdg-open"
                process = await asyncio.create_subprocess_exec(
                    viewer, str(path.absolute()), stdin=asyncio.subprocess.DEVNULL,
                    stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
                )
                if await process.wait() == 0:
                    return
            except OSError:
                pass
            self.console.print(Text(f"Could not open image. Saved at {path}"))

        def click(event):
            if event.event_type != MouseEventType.MOUSE_UP or event.button != MouseButton.LEFT:
                return NotImplemented
            self.app.create_background_task(open_image())

        caption.append("  ↗ Open image", style=self.styles["muted"])
        block = {"kind": "output", "text": self._encode(caption), "open_image": click}
        if self.native_images:
            block["image"] = image
        else:
            # Color carries the image pixels even when NO_COLOR disables text styling.
            block["text"] += self._encode(image, end="", no_color=False)
        self._append(block)

    def write(self, text):
        self._append({"kind": "output", "text": text})
        return len(text)

    def _encode(self, renderable, *, end="\n", no_color=None, width=None):
        stream = io.StringIO()
        renderer = Console(file=stream, width=width or max(1, self.app.output.get_size().columns),
                           force_terminal=True, color_system="truecolor", no_color=no_color)
        renderer.logician_theme = self.theme
        renderer.print(renderable, end=end, soft_wrap=width is None)
        return stream.getvalue()

    def begin_command(self, panel, call_id=None, *, description=None):
        if not self._blocks or "commands" not in self._blocks[-1]:
            self._append({"kind": "tool", "text": "", "commands": []})
        block = self._blocks[-1]
        content = getattr(panel, "renderable", panel)
        label = getattr(content, "code", None)
        if label is None:
            label = Text.from_ansi(self._encode(content)).plain
        title = getattr(panel, "title", None)
        label = description or (f"{title}: " if title else "") + " ".join(label.split())
        block["commands"].append({"id": call_id, "panel": self._encode(panel)[-4096:],
                                  "label": label[:4096], "detail": "", "preview": "", "result": None})
        self._render_commands(block)

    def finish_command(self, result, preview, full, call_id=None):
        found = next(((block, item) for block in reversed(self._blocks)
                      for item in reversed(block.get("commands", []))
                      if item["result"] is None and (call_id is None or item["id"] == call_id)), None)
        if found is None:
            self.print_block("tool", preview, full)
            return
        block, item = found
        item.update(result=result, detail=self._encode(full)[-TRANSCRIPT_LIMIT:],
                    preview=self._encode(preview)[-3000:])
        self._render_commands(block)

    def interrupt_command(self):
        item = next((item for block in reversed(self._blocks)
                     for item in reversed(block.get("commands", [])) if item["result"] is None), None)
        if item is not None:
            notice = Text("Command interrupted.", style=self.styles["warn"])
            self.finish_command({"error": "Interrupted"}, notice, notice, item["id"])

    def _render_commands(self, block):
        commands = block["commands"]
        remaining = TRANSCRIPT_LIMIT
        for item in reversed(commands):
            item["detail"] = item["detail"][-remaining:] if remaining else ""
            remaining -= len(item["detail"])
        compact = self._block_text(block)
        full = "".join(item["panel"] + item["detail"] for item in commands)
        block.update(text=compact, full=full)
        self._size_block(block)
        self._trim_history()

    def agent_summary(self, label, details):
        self._append({"kind": "tool", "agent": label, "text": label + "\n",
                      "full": self._encode(Text(details))})

    def print_block(self, kind, renderable, full=None):
        self._append({"kind": kind, "text": self._encode(renderable),
                      "full": self._encode(full) if full is not None else None,
                      **({"renderable": renderable, "full_renderable": full}
                         if kind in {"answer", "thinking"} else {})})

    def set_hidden(self, kind, hidden):
        if hidden:
            self.hidden_kinds.add(kind)
        else:
            self.hidden_kinds.discard(kind)
        self._history_changed()

    def set_expanded_tools(self, expanded):
        self._keep_view = True
        self.expanded_tools = expanded
        for block in self._blocks:
            block.pop("expanded", None)
            for item in block.get("commands", []):
                item.pop("expanded", None)
        self._history_changed()

    def clear(self):
        self._blocks.clear()
        self._characters = self.scroll_offset = 0
        self._reading_top = None
        self.search_query = ""
        self._history_changed()

    def find(self, query):
        self.search_query = query
        self._reading_top = None
        self.hidden_kinds.clear()
        plain = Text.from_ansi(self.visible_transcript).plain
        hits = [index for index, line in enumerate(plain.splitlines()) if query.casefold() in line.casefold()]
        self.scroll_offset = max(0, plain.count("\n") - hits[-1]) if hits else 0
        self._history_changed()
        return len(hits)

    def flush(self):
        pass

    def invalidate(self):
        self.app.invalidate()

    def _history_changed(self):
        self._history_width = None
        self._version += 1
        self.invalidate()

    def show_live(self, renderable, *, kind="reply", full=None, prefix=None):
        self._live_prefix = prefix
        self.live_kind = kind
        self.live = renderable
        self.live_full = full
        self._version += 1
        self.invalidate()

    def finish_live(self, *, transient):
        self._live_prefix = self._prefix_cache = None
        renderable, self.live = self.live, None
        self.live_full = None
        if renderable is not None and not transient:
            self.console.print(renderable)
        self._version += 1
        self.invalidate()

    @staticmethod
    def _map_line(before, after, line):
        """Keep the same reading position when content changes above or below it."""
        if line < min(len(before), len(after)) and before[:line + 1] == after[:line + 1]:
            return line
        for tag, old_start, old_end, new_start, new_end in difflib.SequenceMatcher(
                None, before, after).get_opcodes():
            if old_start <= line < old_end:
                if tag == "equal":
                    return new_start + line - old_start
                return min(new_start + line - old_start, max(new_start, new_end - 1), len(after) - 1)
        return min(line, len(after) - 1)

    @property
    def _rendered(self):
        return self._history_text + self._live_text

    @property
    def _fragments(self):
        return chain(self._history_fragments, self._live_fragments)

    def _format_part(self, text, handler=None):
        # ANSI emits one tuple per character. Keep style runs together for
        # line indexing, mouse handling and multi-character search matches.
        fragments = []
        for style, run in groupby(to_formatted_text(ANSI(text)), key=lambda part: part[0]):
            value = "".join(part[1] for part in run)
            pieces = re.split(f"({re.escape(self.search_query)})", value,
                              flags=re.IGNORECASE) if self.search_query else [value]
            for index, piece in enumerate(pieces):
                fragment = (style + (" reverse" if index % 2 else ""), piece)
                fragments.append((*fragment, handler) if handler is not None else fragment)
        return fragments

    def _index_history(self):
        cache = {}
        texts, fragments = [], []
        self._image_lines.clear()
        line = 0
        for block in self._blocks:
            if block["kind"] in self.hidden_kinds:
                continue
            for text, handler in self._block_parts(block):
                key = (text, handler, self.search_query)
                part = self._fragment_parts_cache.get(key)
                if part is None:
                    part = self._format_part(text, handler)
                cache[key] = part
                texts.append(text)
                fragments.extend(part)
                line += text.count("\n")
            if "image" in block:
                image = block["image"]
                columns, rows = image.size(self.console.width)
                for offset in range(rows):
                    self._image_lines[line + offset] = image, offset, columns, rows
                fragments.append(("", (" " * columns + "\n") * rows, block["open_image"]))
                line += rows
        self._fragment_parts_cache = cache
        self._history_text = "".join(texts)
        self._history_fragments = fragments
        self._history_plain = "".join(part[1] for part in fragments).split("\n")
        self.output.content.set_history(fragments)

    def _render_live(self, renderable, width):
        return self._encode(renderable, end="", width=width)

    def _render_prefix(self, width):
        # The prefix ends on a line boundary and can be styled independently.
        key = (self._live_prefix, width, self.theme, self.search_query)
        if self._prefix_cache is None or self._prefix_cache[0] != key:
            text = self._render_live(self._live_prefix, width)
            self._prefix_cache = key, text, self._format_part(text)
        return self._prefix_cache[1:]

    def _content(self):
        """Refresh completed history when needed and return just the live tail."""
        width = max(1, self.app.output.get_size().columns)
        self.console.width = width
        animated = isinstance(self.live, Spinner) or (self.live is not None and self.live_kind == "tool")
        key = (self._version, width, int(time.monotonic() * 8) if animated else 0)
        if key != self._cache_key:
            active = prefix = ""
            prefix_parts = []
            tool_group = (self._blocks[-1] if self._blocks and
                          "commands" in self._blocks[-1] else None)
            tool_open = tool_group.get("expanded", self.expanded_tools) if tool_group else self.expanded_tools
            compact_tool = self.live_kind == "tool" and tool_group and not tool_open
            if self.live is not None and self.live_kind not in self.hidden_kinds and not compact_tool:
                show_full = tool_open if self.live_kind == "tool" else self.expanded_tools
                live = self.live_full if show_full and self.live_full is not None else self.live
                if self._live_prefix is not None:
                    prefix, prefix_parts = self._render_prefix(width)
                active = self._render_live(live, width)
            history_changed = width != self._history_width
            if history_changed:
                self._index_history()
                self._history_width = width
            combined = prefix + active
            if combined != self._live_text or self.search_query != self._live_query:
                self._live_text = combined
                self._live_query = self.search_query
                self._live_fragments = prefix_parts + self._format_part(active)
            previous_rows = self._rows
            tail = "".join(part[1] for part in self._live_fragments).split("\n")
            tail[0] = self._history_plain[-1] + tail[0]
            if history_changed or self.scroll_offset or self._keep_view:
                # Scroll anchoring needs the previous frame until mapping finishes.
                lines = self._history_plain[:-1] + tail
            else:
                lines = self._plain_lines
                lines[len(self._history_plain) - 1:] = tail
            self._rows = len(lines)
            info = self.output.render_info
            if self._keep_view and self._reading_top is None and info:
                self._reading_top = info.first_visible_line()
            if (self.scroll_offset or self._keep_view) and self._reading_top is not None:
                self._reading_top = self._map_line(self._plain_lines, lines, self._reading_top)
                self.output.vertical_scroll = self._reading_top
                height = info.window_height if info else 1
                remaining_height = sum(max(1, (get_cwidth(line) + width - 1) // width)
                                       for line in lines[self._reading_top:])
                self.scroll_offset = max(0, remaining_height - height)
                if not self.scroll_offset:
                    self._reading_top = None
            elif self.scroll_offset:
                anchor = max(0, previous_rows - 1 - self.scroll_offset)
                anchor = self._map_line(self._plain_lines, lines, anchor)
                self.scroll_offset = max(1, self._rows - 1 - anchor)
            elif self._keep_view:
                self.scroll_offset = max(0, self._rows - previous_rows)
            self._plain_lines = lines
            self._keep_view = False
            self._cache_key = key
        return self._live_fragments
