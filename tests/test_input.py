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
