"""The session sidebar: search, resume, rename, and a reversible trash view."""

import os
from pathlib import Path

from prompt_toolkit.application import get_app
from prompt_toolkit.filters import Condition
from prompt_toolkit.key_binding import KeyBindings
from prompt_toolkit.layout import ConditionalContainer, Float, HSplit, VSplit, Window
from prompt_toolkit.layout.controls import FormattedTextControl
from prompt_toolkit.mouse_events import MouseEventType
from prompt_toolkit.utils import get_cwidth
from prompt_toolkit.widgets import TextArea

from .session import Session

PAGE = 10
CHROME_ROWS = 9
PREVIEW_ROWS = 6


def fit_label(text, width):
    """Clip display labels by terminal cells without changing the underlying draft."""
    text = "".join(c for c in text if c.isprintable())
    if get_cwidth(text) <= width:
        return text
    used = 0
    for index, char in enumerate(text):
        used += get_cwidth(char)
        if used >= width:
            return text[:index] + "…" if width else ""
    return text


class SessionPanel:
    """Typing filters the list; every action keeps the composer's draft and the running task untouched."""

    def __init__(self, state_dir, workspace, *, current, resume, closed):
        self.state_dir, self.workspace = state_dir, workspace
        self._current, self._resume, self._closed = current, resume, closed
        self.is_open = self.trash = False
        self.items, self.matches = [], []
        self.index, self.shown = 0, PAGE
        self.editing = None
        self.notice = ""
        self.field = TextArea(multiline=False, height=1, style="class:dialog",
                              prompt=lambda: "  Name  " if self.editing else "  Search  ")
        self.field.buffer.on_text_changed += self._filter
        self.list = Window(FormattedTextControl(self.rows), wrap_lines=False)
        muted = "class:status-muted"
        body = HSplit([
            Window(height=1),
            Window(FormattedTextControl(self._header), height=2),
            Window(char="─", height=1, style=muted),
            self.field,
            Window(height=1),
            self.list,
            ConditionalContainer(Window(FormattedTextControl(self._preview), height=PREVIEW_ROWS, wrap_lines=True),
                                 filter=Condition(self._has_preview)),
            Window(FormattedTextControl(self._hint), height=3, wrap_lines=True),
        ], key_bindings=self._keys())
        self.float = Float(
            left=0, top=0, bottom=0, z_index=2, width=self._width,
            content=ConditionalContainer(
                VSplit([body, Window(width=1, char="│", style=muted)], style="class:dialog"),
                filter=Condition(lambda: self.is_open)))

    def open(self, query=""):
        self.is_open, self.trash, self.editing = True, False, None
        self._load()
        self._set_text(query)
        self._filter()

    def close(self):
        if self.is_open:
            self.is_open, self.editing = False, None
            self.items = self.matches = []  # Searchable journals can be large.
            self._closed()

    @property
    def visible(self):
        return self.matches[:self.shown]

    @property
    def selected(self):
        return self.visible[self.index] if self.index < len(self.visible) else None

    def _load(self):
        self.items = sorted(Session.catalog(self.state_dir, self.workspace, trash=self.trash, searchable=True),
                            key=lambda item: item["updated"], reverse=True)

    def _set_text(self, text):
        self.field.text = text
        self.field.buffer.cursor_position = len(text)

    def _filter(self, _=None):
        if self.editing is None:
            term = self.field.text.strip().casefold()
            self.matches = [item for item in self.items if term in item["search"]]
            self.index, self.shown, self.notice = 0, PAGE, ""

    def _current_id(self):
        session = self._current() if self._current else None
        return getattr(session, "id", None)

    def _more(self):
        self.shown += PAGE

    def _stop_edit(self):
        query, self.editing = self.editing[1], None
        index, shown = self.index, self.shown
        self._set_text(query)
        self.index, self.shown = index, shown

    def _change(self, action, done):
        """Apply a change to the selected journal, then show the refreshed list at the same place."""
        selected = self.selected["id"]
        current = selected == self._current_id()
        try:
            session = self._current() if current else Session(
                self.state_dir, self.workspace, selected, trash=self.trash)
            try:
                action(session)
            finally:
                if not current:
                    session.close()
            if self.editing:
                self._stop_edit()
            index, shown = self.index, self.shown
            self._load()
            self._filter()
            self.shown = shown
            self.index = min(index, max(0, len(self.visible) - 1))
            self.notice = done
        except (OSError, ValueError) as error:
            self.notice = str(error)

    def _keys(self):
        keys = KeyBindings()
        empty = Condition(lambda: self.editing is None and not self.field.text)

        @keys.add("up", eager=True)
        @keys.add("down", eager=True)
        def move(event):
            if self.editing is None and self.matches:
                step = 1 if event.key_sequence[0].key == "down" else -1
                last = len(self.visible) - 1 + (len(self.matches) > self.shown)
                self.index = max(0, min(last, self.index + step))
                self.notice = ""

        @keys.add("enter", eager=True)
        def accept(event):
            if self.editing:
                name = self.field.text
                self._change(lambda session: session.rename(name), "Renamed")
            elif not self.items:
                self.close()
            elif self.selected is None:
                if self.matches:
                    self._more()
            elif self.trash:
                self._change(lambda session: session.set_trashed(False), "Restored · Tab for sessions")
            else:
                selected = self.selected["id"]
                self.close()
                self._resume(selected)

        @keys.add("c-r", eager=True)
        def rename(event):
            if self.editing is None and not self.trash and self.selected:
                self.editing = (self.selected["id"], self.field.text)
                self._set_text(self.selected["name"])
                self.notice = ""

        @keys.add("c-d", eager=True)
        def discard(event):
            if self.editing or self.trash or not self.selected:
                return
            if self.selected["id"] == self._current_id():
                self.notice = "Switch sessions before trashing the current one."
                return
            self._change(lambda session: session.set_trashed(True), "Moved to trash · Tab to restore")

        @keys.add("tab", eager=True)
        def toggle_trash(event):
            if self.editing is None:
                self.trash = not self.trash
                self._load()
                self._filter()

        @keys.add("escape", eager=True)
        def back(event):
            if self.editing:
                self._stop_edit()
                self.notice = ""
            elif self.field.text:
                self._set_text("")
            else:
                self.close()

        @keys.add("c-c", eager=True)
        @keys.add("left", eager=True, filter=empty)
        @keys.add("right", eager=True, filter=empty)
        def close(event):
            self.close()

        return keys

    def _width(self):
        columns = get_app().output.get_size().columns
        return min(columns, min(52, max(30, columns // 3)))

    def _has_preview(self):
        return self.selected is not None and get_app().output.get_size().rows >= 30

    def _header(self):
        workspace = str(self.workspace or "All workspaces")
        home = str(Path.home())
        if workspace == home or workspace.startswith(home + os.sep):
            workspace = "~" + workspace[len(home):]
        title = "Rename session" if self.editing else "Trash" if self.trash else "Session history"
        return [("class:composer-mode", "  " + title),
                ("class:status-muted", f"  {len(self.matches)}\n  " + fit_label(workspace, self._width() - 4))]

    def _more_click(self, event):
        if event.event_type != MouseEventType.MOUSE_UP:
            return NotImplemented
        self._more()
        return None

    def rows(self):
        if not self.matches:
            message = ("  No matching sessions" if self.items else "  Trash is empty" if self.trash
                       else "  No sessions yet\n\n  Your conversations will appear here.")
            return [("class:status-muted", message)]
        items, index = self.visible, self.index
        available = get_app().output.get_size().rows - CHROME_ROWS - (PREVIEW_ROWS if self._has_preview() else 0)
        height = max(1, available // 3)
        total = len(items) + (len(self.matches) > self.shown)
        start = max(0, min(index - height + 1, total - height))
        width = self._width() - 1
        current = self._current_id()
        rows = []

        def line(text, style, *handler):
            text = fit_label(text, width)
            rows.append((style, text + " " * max(0, width - get_cwidth(text)) + "\n", *handler))

        for position in range(start, min(total, start + height)):
            selected = position == index
            marker = "› " if selected else "  "
            title, detail = (("class:session-selected",) * 2 if selected
                             else ("class:session-title", "class:status-muted"))
            if position == len(items):
                line(marker + "Show more", title, self._more_click)
                continue
            item = items[position]
            active = item["id"] == current
            line(f"{marker}{'●' if active else '○'} {fit_label(item['name'] or item['id'], max(0, width - 5))}", title)
            state = "Current session" if active else "Trashed" if self.trash else "Saved"
            line(f"    {state} · {item['updated'][5:16].replace('T', ' ')}", detail)
            rows.append(("", "\n"))
        return rows

    def _preview(self):
        item = self.selected
        if item is None:
            return []
        limit = (self._width() - 3) * 2 - 8  # Two wrapped lines each.
        return [("class:composer-mode", " You  "), ("", fit_label(item.get("user", "—"), limit) + "\n"),
                ("class:composer-mode", " Reply  "), ("", fit_label(item.get("assistant", "—"), limit))]

    def _hint(self):
        if self.notice:
            return [("class:composer-mode", "  " + self.notice)]
        if self.editing:
            text = "  Enter save  Esc cancel"
        elif self.trash:
            text = "  ↑↓ choose  Enter restore\n  Tab sessions  Esc close"
        else:
            action = "show more" if self.selected is None and self.matches else "resume"
            text = f"  ↑↓ choose  Enter {action}\n  ^R rename  ^D trash\n  Tab view trash  Esc close"
        return [("class:status-muted", text)]
