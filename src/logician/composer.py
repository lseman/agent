"""A small multiline composer with persistent history and slash completion."""

import io
import re
import time
from itertools import islice
from pathlib import Path

from prompt_toolkit.application import Application, get_app
from prompt_toolkit.completion import Completer, Completion
from prompt_toolkit.data_structures import Point
from prompt_toolkit.filters import Condition, has_focus, to_filter
from prompt_toolkit.formatted_text import ANSI
from prompt_toolkit.history import FileHistory
from prompt_toolkit.key_binding import KeyBindings
from prompt_toolkit.keys import Keys
from prompt_toolkit.layout import Float, FloatContainer, HSplit, Layout, Window
from prompt_toolkit.layout.controls import FormattedTextControl
from prompt_toolkit.layout.dimension import Dimension
from prompt_toolkit.layout.menus import CompletionsMenu
from prompt_toolkit.utils import get_cwidth
from prompt_toolkit.widgets import SearchToolbar, TextArea
from rich.console import Console
from rich.text import Text

from .draft import edit_draft
from .themes import style as theme_style


def compact_count(value):
    for divisor, suffix in ((1_000_000, "m"), (1_000, "k")):
        if value >= divisor:
            return f"{value / divisor:.1f}".removesuffix(".0") + suffix
    return str(value)


def status_bar(state, model, context, input_tokens, output_tokens, elapsed, width=None, *,
               context_tokens=None, context_limit=None, cached_tokens=None, tokens_per_second=None):
    """Measured request context when available; secondary details yield on narrow terminals."""
    width = max(0, (width if width is not None else get_app().output.get_size().columns) - 1)
    base, separator, suffix = state.partition(" · ")
    state = {"running command": "running", "responding": "writing"}.get(base, base) + separator + suffix
    color = "status-ready" if base == "ready" else "status-busy"
    left = [(f"class:{color}", " ● "), ("class:status-model", state.capitalize())]
    name = model.rsplit("/", 1)[-1].split(":", 1)[0].removesuffix("-GGUF")
    name = "".join(character for character in name if character.isprintable())
    if get_cwidth(name) > 24:
        name = name[:21] + "…"
    if context_tokens is None and context_limit:
        context_text = "?/" + compact_count(context_limit) + " ctx"
    elif context_tokens is None:
        context_text = compact_count(context) + " chars"
    else:
        context_text = compact_count(context_tokens)
        if context_limit:
            context_text += "/" + compact_count(context_limit)
        context_text += " ctx"
    groups = [
        (2, [("class:status-model", name)]),
        (0, [("class:status-value", context_text)]),
        (1, [("class:status-value", f"↑{compact_count(input_tokens)} ↓{compact_count(output_tokens)} tok")]),
    ]
    if tokens_per_second is not None:
        groups.append((3, [("class:status-value", f"{tokens_per_second:.1f} tok/s")]))
    if cached_tokens is not None:
        groups.append((4, [("class:status-muted", f"{compact_count(cached_tokens)} cached")]))
    if elapsed:
        groups.append((5, [("class:status-muted", f"{elapsed:.1f}s")]))
    hint = [("class:status-hint", "/ help ")]

    def cells(fragments):
        return sum(get_cwidth(text) for _, text in fragments)

    def assemble():
        result = list(left)
        for _priority, group in groups:
            result.extend([("", "   "), *group])
        return result

    while groups and (cells(assemble()) > width or (
        max(priority for priority, _group in groups) >= 3
        and cells(assemble()) + cells(hint) + 3 > width
    )):
        groups.remove(max(groups, key=lambda item: item[0]))
    result = assemble()
    gap = width - cells(result) - cells(hint)
    if gap >= 3:
        return [*result, ("", " " * gap), *hint]
    clipped, remaining = [], width
    for style, text in result:
        fitted = ""
        for character in text:
            size = get_cwidth(character)
            if size > remaining:
                break
            fitted += character
            remaining -= size
        clipped.append((style, fitted))
    return clipped


class CommandCompleter(Completer):
    def __init__(self, commands, workspace=None):
        self.commands = commands
        self.workspace = workspace or Path.cwd()

    def get_completions(self, document, complete_event):
        text = document.text_before_cursor
        if text.startswith("/") and not any(character.isspace() for character in text):
            for command, description in self.commands.items():
                if command.startswith(text):
                    yield Completion(command, start_position=-len(text), display_meta=description)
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


class TerminalScreen:
    """One persistent application owns the transcript, composer, and footer."""

    encoding = "utf-8"

    def __init__(self, state_dir, footer, commands, submit, interrupt, exit, *,
                 terminal_input=None, terminal_output=None, workspace=None,
                 take_back=None, paste_image=None, drop_images=None, clear_images=None, theme="auto"):
        state_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        history = state_dir / "input-history"
        history.touch(mode=0o600, exist_ok=True)
        self._pastes = {}
        self._paste_counter = 0
        self._blocks = []
        self._characters = 0
        self.hidden_kinds = set()
        self.expanded_tools = False
        self.search_query = ""
        self.live = None
        self.live_full = None
        self.live_kind = "reply"
        self.scroll_offset = 0
        self._cache_key = None
        self._rendered = ""
        self._rows = 1
        self._version = 0
        self.console = Console(file=self, force_terminal=True, color_system="truecolor",
                               highlight=False)
        self.search = SearchToolbar()
        self.input = TextArea(
            multiline=True, height=Dimension(min=1, max=5), dont_extend_height=True,
            prompt=[("class:prompt", "❯ ")],
            history=FileHistory(str(history)), search_field=self.search,
            completer=CommandCompleter(commands, workspace), complete_while_typing=True,
            accept_handler=lambda buffer: self._accept(buffer, submit),
        )
        self.input.buffer.enable_history_search = to_filter(True)
        self.output = Window(
            FormattedTextControl(
                self._content, show_cursor=False,
                get_cursor_position=lambda: Point(0, max(0, self._rows - 1 - self.scroll_offset)),
            ), wrap_lines=True, always_hide_cursor=True,
        )
        self.footer = Window(
            FormattedTextControl(footer), height=1, dont_extend_height=True,
            wrap_lines=False, style="class:bottom-toolbar",
        )
        bindings = KeyBindings()

        @bindings.add("enter", filter=has_focus(self.input))
        def send(event):
            self.input.buffer.validate_and_handle()

        @bindings.add("escape", "enter", filter=has_focus(self.input))
        def newline(event):
            self.input.buffer.insert_text("\n")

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

        @bindings.add("pageup")
        def page_up(event):
            self.scroll_offset = min(self._rows, self.scroll_offset + self._page_size())

        @bindings.add("pagedown")
        def page_down(event):
            self.scroll_offset = max(0, self.scroll_offset - self._page_size())

        @bindings.add("c-o")
        def toggle_output(event):
            self.set_expanded_tools(not self.expanded_tools)

        @bindings.add("c-end")
        def follow(event):
            self.scroll_offset = 0

        layout = FloatContainer(
            content=HSplit([
                self.output,
                self.input, self.search, self.footer,
            ]),
            floats=[Float(xcursor=True, ycursor=True, content=CompletionsMenu(max_height=6))],
        )
        self.app = Application(
            layout=Layout(layout, focused_element=self.input), full_screen=True,
            key_bindings=bindings, refresh_interval=0.125, min_redraw_interval=0.05,
            input=terminal_input, output=terminal_output,
            style=theme_style(theme),
        )
        self.console.width = max(1, self.app.output.get_size().columns)

    def set_theme(self, name):
        self.app.style = theme_style(name)
        self.invalidate()

    def expand_pastes(self, text):
        for marker, content in self._pastes.items():
            text = text.replace(marker, content)
        return text

    def _accept(self, buffer, submit):
        text = self.expand_pastes(buffer.text).strip()
        if text:
            self.scroll_offset = 0
            buffer.text = text
            submit(text)
            self._pastes.clear()
        return False

    def _page_size(self):
        return max(1, self.app.output.get_size().rows // 2)

    @property
    def transcript(self):
        return "".join(block.get("full") if self.expanded_tools and block.get("full") else block["text"]
                       for block in self._blocks)

    @property
    def visible_transcript(self):
        return "".join(block.get("full") if self.expanded_tools and block.get("full") else block["text"]
                       for block in self._blocks if block["kind"] not in self.hidden_kinds)

    def _append(self, block):
        for key in ("text", "full"):
            if block.get(key):
                block[key] = block[key][-1_000_000:]
        block["size"] = max(len(block["text"]), len(block.get("full") or ""))
        self._blocks.append(block)
        self._characters += block["size"]
        while self._characters > 1_000_000 and len(self._blocks) > 1:
            self._characters -= self._blocks.pop(0)["size"]
        self._version += 1
        self.invalidate()

    def write(self, text):
        self._append({"kind": "output", "text": text})
        return len(text)

    def _encode(self, renderable, *, end="\n"):
        stream = io.StringIO()
        Console(file=stream, width=max(1, self.app.output.get_size().columns),
                force_terminal=True, color_system="truecolor").print(renderable, end=end, soft_wrap=True)
        return stream.getvalue()

    def begin_command(self, panel, call_id=None):
        if not self._blocks or "commands" not in self._blocks[-1]:
            self._append({"kind": "tool", "text": "", "commands": []})
        block = self._blocks[-1]
        block["commands"].append({"id": call_id, "panel": self._encode(panel)[-4096:],
                                  "detail": "", "preview": "", "result": None})
        self._render_commands(block)

    def finish_command(self, result, preview, full, call_id=None):
        block = self._blocks[-1] if self._blocks else None
        if not block or "commands" not in block:
            self.print_block("tool", preview, full)
            return
        item = next((item for item in reversed(block["commands"])
                     if item["result"] is None and (call_id is None or item["id"] == call_id)), None)
        if item is None:
            self.print_block("tool", preview, full)
            return
        item.update(result=result, detail=self._encode(full)[-1_000_000:],
                    preview=self._encode(preview)[-3000:])
        self._render_commands(block)

    def interrupt_command(self):
        if (self._blocks and "commands" in self._blocks[-1]
                and any(item["result"] is None for item in self._blocks[-1]["commands"])):
            notice = Text("Command interrupted.", style="yellow")
            self.finish_command({"error": "Interrupted"}, notice, notice)

    def _render_commands(self, block):
        commands = block["commands"]
        completed = [item for item in commands if item["result"] is not None]
        failed = [item for item in completed if item["result"].get("error") or
                  item["result"].get("is_error") or item["result"].get("timed_out") or
                  item["result"].get("exit_code", 0) not in (None, 0)]
        count = len(commands)
        running = len(completed) < count
        title = f"{'Running' if running else 'Ran'} {count} command{'s' if count != 1 else ''}"
        if failed:
            title += f" · {len(failed)} failed"
        title += " · Ctrl+O to expand\n"
        compact = self._encode(Text(title, style="dim"), end="")
        remaining = 1_000_000
        for item in reversed(commands):
            item["detail"] = item["detail"][-remaining:] if remaining else ""
            remaining -= len(item["detail"])
        full = compact.replace("to expand", "to collapse") + "".join(item["panel"] + item["detail"] for item in commands)
        compact += "".join(item["panel"] + item["preview"] for item in failed)
        previous = block["size"]
        block.update(text=compact[-1_000_000:], full=full[-1_000_000:])
        block["size"] = max(len(block["text"]), len(block["full"]))
        self._characters += block["size"] - previous
        while self._characters > 1_000_000 and len(self._blocks) > 1:
            self._characters -= self._blocks.pop(0)["size"]
        self._version += 1
        self.invalidate()

    def print_block(self, kind, renderable, full=None):
        self._append({"kind": kind, "text": self._encode(renderable),
                      "full": self._encode(full) if full is not None else None})

    def set_hidden(self, kind, hidden):
        if hidden:
            self.hidden_kinds.add(kind)
        else:
            self.hidden_kinds.discard(kind)
        self._version += 1
        self.invalidate()

    def set_expanded_tools(self, expanded):
        self.expanded_tools = expanded
        self._version += 1
        self.invalidate()

    def clear(self):
        self._blocks.clear()
        self._characters = self.scroll_offset = 0
        self.search_query = ""
        self._version += 1
        self.invalidate()

    def find(self, query):
        self.search_query = query
        self.hidden_kinds.clear()
        plain = Text.from_ansi(self.visible_transcript).plain
        hits = [index for index, line in enumerate(plain.splitlines()) if query.casefold() in line.casefold()]
        self.scroll_offset = max(0, plain.count("\n") - hits[-1]) if hits else 0
        self._version += 1
        self.invalidate()
        return len(hits)

    def flush(self):
        pass

    def invalidate(self):
        self.app.invalidate()

    def show_live(self, renderable, *, kind="reply", full=None):
        self.live_kind = kind
        self.live = renderable
        self.live_full = full
        self._version += 1
        self.invalidate()

    def finish_live(self, *, transient):
        renderable, self.live = self.live, None
        self.live_full = None
        if renderable is not None and not transient:
            self.console.print(renderable)
        self._version += 1
        self.invalidate()

    def _content(self):
        width = max(1, self.app.output.get_size().columns)
        self.console.width = width
        key = (self._version, width, int(time.monotonic() * 8) if self.live else 0)
        if key != self._cache_key:
            active = ""
            if self.live is not None and self.live_kind not in self.hidden_kinds:
                stream = io.StringIO()
                renderer = Console(file=stream, width=width, force_terminal=True,
                                   color_system="truecolor")
                live = self.live_full if self.expanded_tools and self.live_full is not None else self.live
                renderer.print(live, end="")
                active = stream.getvalue()
            self._rendered = self.visible_transcript + active
            if self.search_query:
                highlighted = Text.from_ansi(self._rendered)
                highlighted.highlight_regex(re.escape(self.search_query), style="reverse", re_flags=re.IGNORECASE)
                self._rendered = self._encode(highlighted, end="")
            previous_rows = self._rows
            self._rows = self._rendered.count("\n") + 1
            if self.scroll_offset:
                self.scroll_offset = max(0, self.scroll_offset + self._rows - previous_rows)
            self._cache_key = key
        return ANSI(self._rendered)
