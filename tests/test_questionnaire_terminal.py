"""Render and answer the actual questionnaire, including plain and described choices."""

import asyncio
import json

import pytest
from prompt_toolkit.input import create_pipe_input
from test_ask import ask_call
from test_runtime import ScriptedProvider
from test_terminal import ResizableOutput, rows, until

from logician import ui
from logician.agent import Agent
from logician.composer import TerminalScreen
from logician.config import Config
from logician.session import Session
from logician.shell import Shell


@pytest.mark.parametrize("description", ["", "Preserve <literal> text & details"])
@pytest.mark.parametrize("dismiss", [False, True])
@pytest.mark.parametrize("theme", ["dark", "light"])
async def test_questionnaire_renders_and_returns_choice_or_dismissal(tmp_path, monkeypatch, description, dismiss, theme):
    question = {"questions": [{"id": "direction", "question": "Which direction?", "choices": [
        {"value": "snapcompact", "label": "SnapCompact quality", "description": description},
        {"value": "interface", "label": "Interface <polish>"},
    ]}]}
    if not dismiss:
        question["questions"].append({"id": "apply", "question": "Apply this choice?",
                                      "choices": ["yes", "no"]})
    provider = ScriptedProvider(ask_call(question), {"role": "assistant", "content": "Answer received."})
    display = ui.Display(interactive=True)
    config = Config("test", "http://local/v1", "local", tmp_path, tmp_path / "state", checkpoints=False, theme=theme)
    session = Session(config.state_dir, tmp_path)
    shell = Shell(tmp_path, display.emit)
    agent = Agent(config, session, provider, shell, display.emit)
    screens = []
    output = ResizableOutput()
    with create_pipe_input() as pipe:
        def screen_factory(*args, **kwargs):
            screen = TerminalScreen(*args, **kwargs, terminal_input=pipe, terminal_output=output)
            screens.append(screen)
            return screen

        monkeypatch.setattr(ui, "TerminalScreen", screen_factory)
        running = asyncio.create_task(ui.interactive(agent, display))
        try:
            await until(lambda: screens and screens[0].app.is_running)
            pipe.send_text("Ask me about direction\n")
            screen = screens[0]
            await until(lambda: screen._modal is not None)
            screen.input.text = "unfinished draft"
            await until(lambda: "SnapCompact quality" in "\n".join(rows(screen)))
            await until(lambda: "unfinished draft" in "\n".join(rows(screen)))
            assert "Interface <polish>" in "\n".join(rows(screen))
            if description:
                assert description in "\n".join(rows(screen))
            def attrs(label):
                y, line = next((y, line) for y, line in enumerate(rows(screen)) if label in line)
                renderer = screen.app.renderer
                cell = renderer._last_screen.data_buffer[y][line.index(label)]
                return renderer._attrs_for_style[cell.style]

            assert not screen.app.renderer._last_screen.show_cursor
            marker = attrs("›")
            assert marker.bold and not marker.bgcolor and not marker.reverse
            assert attrs("SnapCompact quality").bold
            assert attrs("SnapCompact quality").color == marker.color
            assert not attrs("Interface <polish>").bold
            if description:
                assert not attrs(description).bold
            rendered_rows = rows(screen)
            hint_row = next(y for y, line in enumerate(rendered_rows) if "↑/↓ choose" in line)
            assert rendered_rows[hint_row + 1].startswith("── Steer ")
            assert "unfinished draft" in rendered_rows[hint_row + 2]
            # A redraw and background update share the same terminal and renderer.
            screen.console.print("Background activity while the question is open.")
            screen.invalidate()
            await asyncio.sleep(0.15)
            assert "\n".join(rows(screen)).count("Interface <polish>") == 1
            output.size = type(output.size)(rows=22, columns=60)
            screen.app._on_resize()
            await until(lambda: len(rows(screen)) == 22 and "Interface <polish>" in "\n".join(rows(screen)))
            if dismiss:
                pipe.send_text("\x1b")
            else:
                pipe.send_text("\x1b[B")
                await until(lambda: attrs("Interface <polish>").bold)
                assert not attrs("SnapCompact quality").bold
                pipe.send_text("\r")
                await until(lambda: "Apply this choice?" in "\n".join(rows(screen)))
                pipe.send_text("\r")
            await until(lambda: len(provider.requests) == 2)
            result = json.loads(provider.requests[1][-1]["content"])
            assert result == {"answers": "__dismissed__" if dismiss
                              else {"direction": "interface", "apply": "yes"}}
            await until(lambda: display.state == "ready")
            assert screen._modal is None
            assert screen.app.layout.has_focus(screen.input)
            assert screen.input.text == "unfinished draft"
            screen.input.text = ""
            pipe.send_text("/exit\n")
            await asyncio.wait_for(running, 3)
        finally:
            if not running.done():
                screens[0].app.exit()
                await running
            await shell.close()
            session.close()


@pytest.mark.parametrize("action", ["mouse", "control-c", "external-cancel"])
async def test_picker_mouse_and_cancellation_restore_screen(tmp_path, action):
    with create_pipe_input() as pipe:
        screen = TerminalScreen(tmp_path, list, {}, lambda text: None, lambda: False, lambda: None,
                                terminal_input=pipe, terminal_output=ResizableOutput())
        app = asyncio.create_task(screen.app.run_async())
        pending = None
        try:
            await until(lambda: screen.app.is_running)
            screen.input.text = "saved draft"
            screen.input.buffer.cursor_position = len(screen.input.text)
            pending = asyncio.create_task(screen.choose(title="Choose", text="Choose an item",
                                                       values=[("one", "First option"), ("two", "Second option")]))
            await until(lambda: "Second option" in "\n".join(rows(screen)))
            if action == "mouse":
                for label in ("Second option", "Confirm"):
                    y, line = next((y, line) for y, line in enumerate(rows(screen)) if label in line)
                    x = line.index(label) + 1
                    pipe.send_text(f"\x1b[<0;{x};{y + 1}M\x1b[<0;{x};{y + 1}m")
                    await asyncio.sleep(0.08)
                assert await asyncio.wait_for(pending, 1) == "two"
            else:
                if action == "control-c":
                    pipe.send_text("\x03")
                else:
                    pending.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await asyncio.wait_for(pending, 1)
            assert screen._modal is None
            assert len(screen._layout.floats) == 2  # Completion menu and the hidden session panel.
            assert screen.app.layout.has_focus(screen.input)
            assert screen.input.text == "saved draft"
            pipe.send_text("!")
            await until(lambda: screen.input.text == "saved draft!")
        finally:
            if pending is not None:
                pending.cancel()
                await asyncio.gather(pending, return_exceptions=True)
            screen.app.exit()
            await app
