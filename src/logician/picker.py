"""Keyboard session browser with a live filter and a reversible trash view."""

from prompt_toolkit.application import Application, in_terminal
from prompt_toolkit.key_binding import KeyBindings
from prompt_toolkit.layout import HSplit, Layout, Window
from prompt_toolkit.layout.controls import FormattedTextControl
from prompt_toolkit.widgets import TextArea

from .session import Session
from .themes import style

# Allow split terminal escape sequences without delaying a standalone Esc by 500 ms.
PICKER_ESCAPE_TIMEOUT = 0.035


def session_picker(current, theme, query=""):
    state, workspace = current.state_dir, current.workspace
    trash = False
    index = 0
    editing = None
    notice = ""
    keys = KeyBindings()
    field = TextArea(text=query, multiline=False, prompt=lambda: "Name  " if editing else "Search  ", height=1)

    def load():
        return sorted(Session.catalog(state, workspace, trash=trash, searchable=True),
                      key=lambda item: item["updated"], reverse=True)

    items = load()
    matches = []

    def refresh(_=None):
        nonlocal matches, index, notice
        if editing is None:
            term = field.text.casefold()
            matches = [item for item in items if term in item["search"]]
            index = 0
            notice = ""

    refresh()
    field.buffer.on_text_changed += refresh

    def rows():
        height = max(1, app.output.get_size().rows - 10)
        start = max(0, index - height + 1)
        result = []
        for i, item in enumerate(matches[start:start + height], start):
            prefix = "› " if i == index else "  "
            name = item["name"]
            active = " •" if item["id"] == current.id else ""
            date = item["updated"][:16].replace("T", " ")
            result.append(("class:prompt" if i == index else "",
                           f"{prefix}{date}   {name}{active}\n"))
        return result or [("class:status-muted", "  No matching sessions")]

    def preview():
        if not matches:
            return ""
        item = matches[index]
        return [("class:status-muted", item["id"] + "\n"),
                ("class:prompt", "You  "), ("", item.get("user", "—")[:140] + "\n"),
                ("class:status-model", "Reply  "), ("", item.get("assistant", "—")[:200])]

    def hint():
        if notice:
            return notice
        if editing:
            return "Enter save   Esc cancel"
        if trash:
            return "↑↓ select   Enter restore   Tab sessions   Esc close"
        return "↑↓ select   Enter resume   Ctrl+R rename   Ctrl+D trash   Tab trash   Esc close"

    @keys.add("up", eager=True)
    @keys.add("down", eager=True)
    def move(event):
        nonlocal index, notice
        if matches and not editing:
            index = max(0, min(len(matches) - 1, index + (1 if event.key_sequence[0].key == "down" else -1)))
            notice = ""

    @keys.add("tab", eager=True)
    def toggle(event):
        nonlocal trash, items
        if not editing:
            trash = not trash
            items = load()
            refresh()

    @keys.add("c-r", eager=True)
    def rename(event):
        nonlocal editing, notice
        if not editing and not trash and matches:
            editing = (matches[index], field.text)
            field.text = editing[0]["name"]
            field.buffer.cursor_position = len(field.text)
            notice = ""

    def stop_edit():
        nonlocal editing, notice
        field.text = editing[1]
        field.buffer.cursor_position = len(field.text)
        editing = None
        notice = ""

    @keys.add("escape", eager=True)
    @keys.add("c-c", eager=True)
    def cancel(event):
        if editing:
            stop_edit()
        else:
            event.app.exit()

    @keys.add("enter", eager=True)
    @keys.add("c-d", eager=True)
    def accept(event):
        nonlocal items, notice, index
        delete = event.key_sequence[0].key == "c-d"
        if not matches or (delete and (editing or trash)):
            return
        selected = matches[index]["id"]
        if not editing and not trash and not delete:
            event.app.exit(result=selected)
            return
        if delete and selected == current.id:
            notice = "Switch sessions before trashing the current one."
            return
        try:
            session = current if selected == current.id else Session(state, workspace, selected, trash=trash)
            try:
                if editing:
                    session.rename(field.text)
                    stop_edit()
                else:
                    session.set_trashed(delete)
            finally:
                if session is not current:
                    session.close()
            previous = index
            items = load()
            refresh()
            index = min(previous, max(0, len(matches) - 1))
            notice = "Moved to trash · Tab to restore" if delete else "Restored" if trash else "Renamed"
        except (OSError, ValueError) as error:
            notice = str(error)

    def title():
        return "Rename session" if editing else f"{'Trash' if trash else 'Sessions'} · {len(matches)}"

    layout = HSplit([
        Window(FormattedTextControl(title), height=1, style="class:prompt"),
        Window(FormattedTextControl(rows), wrap_lines=False),
        Window(FormattedTextControl(preview), height=6, wrap_lines=True),
        field,
        Window(FormattedTextControl(hint), height=1, style="class:bottom-toolbar"),
    ])
    app = Application(layout=Layout(layout, focused_element=field), key_bindings=keys,
                      style=style(theme), full_screen=True)
    app.ttimeoutlen = PICKER_ESCAPE_TIMEOUT
    return app


async def pick_session(current, theme, query):
    async with in_terminal():
        return await session_picker(current, theme, query).run_async()
