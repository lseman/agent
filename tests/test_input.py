"""Input gestures preserve the full draft and keep filesystem references explicit."""

import asyncio
import io
import os
from pathlib import Path

import pytest
from PIL import Image
from prompt_toolkit.completion import CompleteEvent
from prompt_toolkit.document import Document
from prompt_toolkit.input import create_pipe_input
from prompt_toolkit.output import DummyOutput

from logician import composer, draft
from logician.composer import CommandCompleter, TerminalScreen
from logician.images import ImageStore
from logician.ui import COMMANDS


async def until(predicate):
    async with asyncio.timeout(3):
        while not predicate():
            await asyncio.sleep(.01)


def test_file_mentions_complete_nested_and_quoted_paths(tmp_path):
    (tmp_path / "src").mkdir()
    (tmp_path / "src" / "main.py").touch()
    (tmp_path / "my file.py").touch()
    (tmp_path / ".secret").touch()
    completer = CommandCompleter(COMMANDS, tmp_path)

    def completed(text):
        document = Document(text)
        return [document.text[:len(text) + item.start_position] + item.text
                for item in completer.get_completions(document, CompleteEvent())]

    assert "Read @src/main.py" in completed("Read @src/m")
    assert 'Read @"my file.py"' in completed("Read @my")
    assert 'Read @"my file.py"' in completed('Read @"my f')
    assert "Read @.secret" not in completed("Read @")
    assert "Read @.secret" in completed("Read @.s")
    assert not completed("email@example.com")
    assert not completed("@missing/file")


async def test_collapsed_paste_expands_on_send_and_in_editor(tmp_path, monkeypatch):
    submitted, edited = [], []
    payload = "\n".join(f"line {i}" for i in range(20))

    async def edit(text):
        edited.append(text)
        return text + "\nEdited"

    monkeypatch.setattr(composer, "edit_draft", edit)
    with create_pipe_input() as pipe:
        screen = TerminalScreen(tmp_path, list, COMMANDS, submitted.append, lambda: False,
                                lambda: None, terminal_input=pipe, terminal_output=DummyOutput())
        app = asyncio.create_task(screen.app.run_async())
        try:
            await until(lambda: screen.app.is_running)
            pipe.send_text("\x1b[200~" + payload + "\x1b[201~")
            await until(lambda: "[Paste 1:" in screen.input.text)
            assert "line 19" not in screen.input.text
            pipe.send_text("\r")
            await until(lambda: submitted)
            assert submitted == [payload]
            assert payload in screen.input.buffer.history.get_strings()
            pipe.send_text("\x1b[200~" + payload + "\x1b[201~")
            await until(lambda: "[Paste 2:" in screen.input.text)
            pipe.send_text("\x07")
            await until(lambda: edited)
            assert edited == [payload]
            await until(lambda: screen.input.text.endswith("Edited"))
            pipe.send_text("\r")
            await until(lambda: len(submitted) == 2)
            assert submitted[1] == payload + "\nEdited"
        finally:
            screen.app.exit()
            await app


async def test_external_editor_failure_keeps_collapsed_draft(tmp_path, monkeypatch):
    async def edit(text):
        raise ValueError("editor failed")

    monkeypatch.setattr(composer, "edit_draft", edit)
    with create_pipe_input() as pipe:
        screen = TerminalScreen(tmp_path, list, COMMANDS, lambda text: None, lambda: False,
                                lambda: None, terminal_input=pipe, terminal_output=DummyOutput())
        app = asyncio.create_task(screen.app.run_async())
        try:
            await until(lambda: screen.app.is_running)
            pipe.send_text("draft\x07")
            await until(lambda: "editor failed" in screen.transcript)
            assert screen.input.text == "draft"
            assert not screen.input.buffer.read_only()
        finally:
            screen.app.exit()
            await app


async def test_clipboard_reads_real_program_and_normalizes_image(tmp_path, monkeypatch):
    image = io.BytesIO()
    Image.new("RGB", (12, 8), "blue").save(image, format="PNG")
    source = tmp_path / "clipboard.png"
    source.write_bytes(image.getvalue())
    command = tmp_path / "wl-paste"
    command.write_text('#!/bin/sh\ncat "$CLIPBOARD_SOURCE"\n')
    command.chmod(0o700)
    monkeypatch.setenv("WAYLAND_DISPLAY", "wayland-test")
    monkeypatch.setenv("CLIPBOARD_SOURCE", str(source))
    monkeypatch.setenv("PATH", str(tmp_path) + os.pathsep + os.environ["PATH"])
    store = ImageStore(tmp_path / "state")
    result = await draft.clipboard_image(store)
    assert result["width"] == 12 and result["height"] == 8
    assert store.read(result)
    source.write_bytes(b"not an image")
    with pytest.raises(ValueError, match="Invalid or unsupported image"):
        await draft.clipboard_image(store)


async def test_external_editor_receives_literal_draft_path(tmp_path, monkeypatch):
    program = tmp_path / "editor"
    program.write_text('#!/bin/sh\nprintf "\\nupdated" >> "$1"\n')
    program.chmod(0o700)
    monkeypatch.delenv("VISUAL", raising=False)
    monkeypatch.setenv("EDITOR", str(program))

    async def terminal(function, **kwargs):
        return await asyncio.to_thread(function)

    monkeypatch.setattr(draft, "run_in_terminal", terminal)
    assert await draft.edit_draft("literal $(not-a-command)") == "literal $(not-a-command)\nupdated"
    assert not Path("not-a-command").exists()


async def test_left_arrow_opens_session_menu_and_resumes(tmp_path):
    from logician.session import Session

    workspace = tmp_path
    first = Session(tmp_path, workspace)
    first.append([{"role": "user", "content": "alpha"}])
    first.rename("Alpha session")
    first.close()
    second = Session(tmp_path, workspace)
    second.append([{"role": "user", "content": "beta"}])
    second.rename("Beta session")
    second.close()

    resumed = []
    with create_pipe_input() as pipe:
        screen = TerminalScreen(tmp_path, list, COMMANDS, lambda text: None, lambda: False,
                                lambda: None, workspace=workspace, terminal_input=pipe,
                                terminal_output=DummyOutput(), resume_session=resumed.append,
                                current_session=lambda: first)
        panel = screen.sessions
        app = asyncio.create_task(screen.app.run_async())
        try:
            await until(lambda: screen.app.is_running)
            pipe.send_text("\x1b[D")  # left arrow
            await until(lambda: screen.sessions.is_open)
            assert screen.app.layout.has_focus(panel.field)
            await until(lambda: screen.sessions.list.render_info is not None)
            assert screen.sessions.list.render_info.window_height > 0
            assert [item["name"] for item in panel.visible] == ["Beta session", "Alpha session"]
            assert screen.sessions.rows()[0][1].startswith("› ")
            assert screen.sessions.rows()[0][0] == "class:session-selected"
            assert "Beta session" in screen.sessions.rows()[0][1]
            assert "Saved" in screen.sessions.rows()[1][1]
            assert "Current session" in "".join(text for _, text in screen.sessions.rows())
            assert screen.sessions.list.render_info.window_height >= 10
            pipe.send_text("\x1b[B")  # down
            await until(lambda: panel.index == 1)
            pipe.send_text("\r")
            await until(lambda: resumed)
            assert resumed == [first.id]
            assert not screen.sessions.is_open
            assert screen.app.layout.has_focus(screen.input)

            pipe.send_text("\x1b[D")  # left arrow
            await until(lambda: screen.sessions.is_open)
            pipe.send_text("\x1b")  # escape closes
            await until(lambda: not screen.sessions.is_open)

            pipe.send_text("<")
            await until(lambda: screen.input.text == "<")
            assert not screen.sessions.is_open
            pipe.send_text("\x1b[D")
            await until(lambda: screen.input.buffer.cursor_position == 0)
            assert not screen.sessions.is_open
        finally:
            screen.app.exit()
            await app


async def test_session_history_show_more_loads_ten_at_a_time(tmp_path, monkeypatch):
    from logician.session import Session

    items = [{"id": str(i), "name": f"Session {i}", "updated": f"2026-12-{i + 1:02}T12:00", "search": f"session {i}"}
             for i in range(23)]
    monkeypatch.setattr(Session, "catalog", lambda *args, **kwargs: iter(items))
    resumed = []
    with create_pipe_input() as pipe:
        screen = TerminalScreen(tmp_path, list, COMMANDS, lambda text: None, lambda: False,
                                lambda: None, terminal_input=pipe, terminal_output=DummyOutput(),
                                resume_session=resumed.append)
        app = asyncio.create_task(screen.app.run_async())
        try:
            await until(lambda: screen.app.is_running)
            pipe.send_text("\x1b[D")
            await until(lambda: screen.sessions.is_open)
            panel = screen.sessions
            assert len(panel.visible) == 10
            assert panel.visible[0]["id"] == "22"
            pipe.send_text("\x1b[B" * 10)
            await until(lambda: panel.index == 10)
            assert any("Show more" in row[1] for row in screen.sessions.rows())
            pipe.send_text("\r")
            await until(lambda: len(panel.visible) == 20)
            assert not resumed
            assert panel.index == 10
            pipe.send_text("\x1b[B" * 10 + "\r")
            await until(lambda: len(panel.visible) == 23)
            assert len(panel.matches) == 23
            assert not any("Show more" in row[1] for row in screen.sessions.rows())
            pipe.send_text("\r")
            await until(lambda: resumed)
            assert resumed == ["2"]
            pipe.send_text("\x1b[D")
            await until(lambda: screen.sessions.is_open)
            assert len(panel.visible) == 10
        finally:
            screen.app.exit()
            await app


def test_only_skills_complete_inside_a_message(tmp_path):
    offered = [("pdf", "Read PDFs"), ("web-pdf", "Fetch"), ("docs", "Write")]
    completer = CommandCompleter(COMMANDS, tmp_path, lambda text: [] if text.startswith("!") else offered)

    def names(text):
        return [item.text for item in completer.get_completions(Document(text), CompleteEvent())]

    assert names("use /") == ["/pdf", "/web-pdf", "/docs"]
    assert names("use /PDF") == ["/pdf", "/web-pdf"]
    assert names("use /pdf and /") == ["/web-pdf", "/docs"]
    assert names("line\n/do") == ["/docs"]
    for text in ("use `/pd", "```\n/pd", "path/pd", "/tmp/pd", "see /tmp/pd", "!ls /pd"):
        assert not names(text), text
    assert "/model" in names("/mod")


async def test_cancel_discards_collapsed_paste(tmp_path):
    submitted = []
    with create_pipe_input() as pipe:
        screen = TerminalScreen(tmp_path, list, COMMANDS, submitted.append, lambda: False,
                                lambda: None, terminal_input=pipe, terminal_output=DummyOutput())
        app = asyncio.create_task(screen.app.run_async())
        try:
            await until(lambda: screen.app.is_running)
            pipe.send_text("\x1b[200~" + "x" * 1001 + "\x1b[201~")
            await until(lambda: "[Paste 1:" in screen.input.text)
            marker = screen.input.text
            pipe.send_text("\x03")
            await until(lambda: not screen.input.text)
            pipe.send_text(marker + "\r")
            await until(lambda: submitted)
            assert submitted == [marker]
        finally:
            screen.app.exit()
            await app
