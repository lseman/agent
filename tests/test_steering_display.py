"""Pending steering is visible and its mouse action safely interrupts active work."""

import asyncio
import json

import pytest
from prompt_toolkit.input import create_pipe_input
from test_terminal import ResizableOutput, rows, until

from logician import ui
from logician.agent import Agent
from logician.composer import TerminalScreen
from logician.config import Config
from logician.session import Session


@pytest.mark.parametrize("phase", ["response", "tool"])
@pytest.mark.parametrize("delivery", ["steer", "queue"])
async def test_visible_pending_message_can_steer_now(tmp_path, monkeypatch, phase, delivery):
    from PIL import Image

    Image.new("RGB", (8, 8), "red").save(tmp_path / "image.png")
    entered, cancelled = asyncio.Event(), asyncio.Event()
    requests, executed, screens = [], [], []

    class Provider:
        async def complete(self, messages, tools, emit):
            requests.append(list(messages))
            if len(requests) == 1:
                if phase == "tool":
                    return {"role": "assistant", "content": None, "tool_calls": [
                        {"id": str(i), "type": "function", "function": {
                            "name": "bash", "arguments": json.dumps({"command": str(i)})}}
                        for i in range(2)]}
                entered.set()
                try:
                    await asyncio.Event().wait()
                finally:
                    cancelled.set()
            return {"role": "assistant", "content": "Updated direction received."}

    class Shell:
        jobs = ()

        async def execute(self, arguments):
            executed.append(arguments["command"])
            entered.set()
            try:
                await asyncio.Event().wait()
            finally:
                cancelled.set()

        async def close(self):
            pass

    config = Config("test", "http://local/v1", "local", tmp_path, tmp_path / "state", checkpoints=False)
    session = Session(config.state_dir, tmp_path)
    display = ui.Display(interactive=True)
    agent = Agent(config, session, Provider(), Shell(), display.emit)
    with create_pipe_input() as pipe:
        def factory(*args, **kwargs):
            screen = TerminalScreen(*args, **kwargs, terminal_input=pipe, terminal_output=ResizableOutput())
            screens.append(screen)
            return screen

        monkeypatch.setattr(ui, "TerminalScreen", factory)
        running = asyncio.create_task(ui.interactive(agent, display))
        try:
            await until(lambda: screens and screens[0].app.is_running)
            screen = screens[0]
            pipe.send_text("Original task\n")
            await asyncio.wait_for(entered.wait(), 2)
            pipe.send_text("\x1b[200~image.png\x1b[201~")
            await until(lambda: display.pending_images == 1)
            prefix = "/queue " if delivery == "queue" else ""
            pipe.send_text(prefix + "Use the new direction\n")
            await until(lambda: "Use the new direction" in "\n".join(rows(screen)))
            assert display.pending == 1
            assert ("Queued ·" if delivery == "queue" else "Steer ·") in "\n".join(rows(screen))
            assert not any(m.get("content") == "Use the new direction" for m in session.messages)
            pipe.send_text("unfinished draft")
            await until(lambda: screen.input.text == "unfinished draft")
            await until(lambda: any("[Steer now]" in line for line in rows(screen)))
            y, line = next((y, line) for y, line in enumerate(rows(screen)) if "[Steer now]" in line)
            x = line.index("[Steer now]") + 2
            pipe.send_text(f"\x1b[<0;{x};{y + 1}M\x1b[<0;{x};{y + 1}m")
            await until(lambda: len(requests) == 2 and display.state == "ready")
            assert cancelled.is_set()
            assert display.pending == 0
            assert requests[1][-1]["content"] == "Use the new direction"
            assert len(requests[1][-1]["images"]) == 1
            assert screen.input.text == "unfinished draft"
            assert "Steering now; previous work preserved." in screen.visible_transcript
            await until(lambda: not any("[Steer now]" in line for line in rows(screen)))
            assert executed == (["0"] if phase == "tool" else [])
            # Interrupted batches never leave orphan tool calls in the session.
            assert not any(message.get("tool_calls") for message in session.messages)
            screen.input.text = ""
            pipe.send_text("/exit\n")
            await asyncio.wait_for(running, 3)
        finally:
            if not running.done():
                screens[0].app.exit()
                await running
            session.close()


@pytest.mark.parametrize("action", ["take-back", "boundary"])
async def test_pending_take_back_and_command_boundary(tmp_path, monkeypatch, action):
    from types import SimpleNamespace

    started, screens = asyncio.Event(), []
    display = ui.Display(interactive=True)

    class Shell:
        jobs = ()

        async def close(self):
            pass

    class RunningAgent:
        config = SimpleNamespace(state_dir=tmp_path, workspace=tmp_path, model="test")
        session = SimpleNamespace(id="test", path=tmp_path / "journal", messages=[])
        ask = SimpleNamespace(handler=None)
        shell = Shell()

        def messages(self):
            return []

        async def run(self, text):
            display.emit("turn", turn=1)
            started.set()
            await asyncio.Event().wait()

    with create_pipe_input() as pipe:
        def factory(*args, **kwargs):
            screen = TerminalScreen(*args, **kwargs, terminal_input=pipe, terminal_output=ResizableOutput())
            screens.append(screen)
            return screen

        monkeypatch.setattr(ui, "TerminalScreen", factory)
        running = asyncio.create_task(ui.interactive(RunningAgent(), display))
        try:
            await until(lambda: screens and screens[0].app.is_running)
            screen = screens[0]
            pipe.send_text("First task\n")
            await asyncio.wait_for(started.wait(), 2)
            if action == "boundary":
                pipe.send_text("/new\n")
            pipe.send_text("Pending correction\n")
            await until(lambda: "Pending correction" in "\n".join(rows(screen)))
            if action == "boundary":
                assert display.pending == 2
                assert not any("[Steer now]" in line for line in rows(screen))
            else:
                assert any("[Steer now]" in line for line in rows(screen))
                pipe.send_text("\x1b[A")
                await until(lambda: display.pending == 0)
                assert screen.input.text == "Pending correction"
                await until(lambda: not any("[Steer now]" in line for line in rows(screen)))
                screen.input.text = ""
            pipe.send_text("/exit\n")
            await asyncio.wait_for(running, 3)
        finally:
            if not running.done():
                screens[0].app.exit()
                await running
