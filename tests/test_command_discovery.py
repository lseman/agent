"""Command discovery and measured context in the pinned terminal."""

import asyncio

import pytest
from prompt_toolkit.document import Document
from prompt_toolkit.input import create_pipe_input
from prompt_toolkit.output import DummyOutput
from prompt_toolkit.utils import get_cwidth

from logician.composer import CommandCompleter, TerminalScreen, status_bar
from logician.ui import COMMANDS


def test_command_lookup_falls_back_to_descriptions():
    completer = CommandCompleter(COMMANDS)
    matches = list(completer.get_completions(Document("/reasoning"), None))
    assert [match.text for match in matches] == ["/effort"]
    assert matches[0].start_position == -len("/reasoning")
    assert not list(completer.get_completions(Document("/no-such-command"), None))
    assert [match.text for match in completer.get_completions(Document("/MODEL"), None)] == [
        "/model",
    ]


@pytest.mark.parametrize("width", [0, 8, 24, 40, 80, 120])
@pytest.mark.parametrize("tokens", [None, 0, 8000, 12000])
def test_context_percentage_respects_width_and_measurement(width, tokens):
    fragments = status_bar("ready", "model", 100, 0, 0, 0, width,
                           context_tokens=tokens, context_limit=10000)
    text = "".join(value for _, value in fragments)
    assert get_cwidth(text) <= max(0, width - 1)
    if width >= 80 and tokens is not None:
        assert f"{round(tokens / 100)}%" in text
    if tokens is None:
        assert "%" not in text
    if tokens is not None and tokens >= 8000 and width >= 80:
        assert any(style == "class:status-busy" and "%" in value
                   for style, value in fragments)


async def test_enter_accepts_selected_completion_before_sending(tmp_path):
    sent = []
    with create_pipe_input() as pipe:
        screen = TerminalScreen(tmp_path, list, COMMANDS, sent.append, lambda: False,
                                lambda: None, terminal_input=pipe, terminal_output=DummyOutput())
        task = asyncio.create_task(screen.app.run_async())
        try:
            async with asyncio.timeout(4):
                while not screen.app.is_running:
                    await asyncio.sleep(.02)
                screen.input.text = "/rea"
                screen.input.buffer.cursor_position = 4
                screen.input.buffer.start_completion(select_first=True)
                while not (screen.input.buffer.complete_state
                           and screen.input.buffer.complete_state.current_completion):
                    await asyncio.sleep(.02)
                pipe.send_text("\r")
                while screen.input.buffer.complete_state:
                    await asyncio.sleep(.02)
                assert sent == []
                assert screen.input.text == "/effort"
                pipe.send_text("\r")
                while not sent:
                    await asyncio.sleep(.02)
                assert sent == ["/effort"]
        finally:
            screen.app.exit()
            await task
