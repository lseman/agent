"""Job controls operate in the real terminal while the draft stays intact."""

import asyncio

import pytest
from prompt_toolkit.input import create_pipe_input
from test_runtime import ScriptedProvider
from test_terminal import ResizableOutput, rows, until

from logician import ui
from logician.agent import Agent
from logician.composer import TerminalScreen
from logician.config import Config
from logician.session import Session
from logician.shell import Shell


@pytest.mark.parametrize("ending", ["stop", "exit"])
async def test_background_job_row_logs_stop_and_draft(tmp_path, monkeypatch, ending):
    config = Config("test", "http://local/v1", "local", tmp_path, tmp_path / "state", checkpoints=False)
    display = ui.Display(interactive=True)
    session = Session(config.state_dir, tmp_path)
    shell = Shell(tmp_path, display.emit)
    agent = Agent(config, session, ScriptedProvider(), shell, display.emit)
    duration = 2 if ending == "exit" else 60
    job = await shell.execute({"command": f"echo background-test-log; sleep {duration}", "background": True})
    screens = []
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
            await until(lambda: any("[View logs]" in line for line in rows(screen)))
            pipe.send_text("unfinished draft")
            await until(lambda: screen.input.text == "unfinished draft")
            for label in (("[View logs]", "[Stop]") if ending == "stop" else ("[View logs]",)):
                await until(lambda label=label: any(label in line for line in rows(screen)))
                y, line = next((y, line) for y, line in enumerate(rows(screen)) if label in line)
                x = line.index(label) + 2
                pipe.send_text(f"\x1b[<0;{x};{y + 1}M\x1b[<0;{x};{y + 1}m")
                if label == "[View logs]":
                    await until(lambda: "background-test-log" in screen.visible_transcript)
            state = "stopped" if ending == "stop" else "exited"
            await until(lambda: f"{job['job_id']} · {state}" in screen.visible_transcript)
            assert (await shell.background_jobs.status(job["job_id"]))["state"] == state
            assert screen.input.text == "unfinished draft"
            assert screen.app.layout.has_focus(screen.input)
            screen.input.text = ""
            pipe.send_text("/jobs\n")
            await until(lambda: "Background jobs (current session)" in screen.visible_transcript)
            pipe.send_text("/exit\n")
            await asyncio.wait_for(running, 3)
        finally:
            if not running.done():
                screens[0].app.exit()
                await running
            await shell.background_jobs.stop(job["job_id"])
            await shell.close()
            session.close()


def test_requested_job_stop_is_not_a_failed_tool(tmp_path):
    from rich.text import Text

    with create_pipe_input() as pipe:
        screen = TerminalScreen(tmp_path, list, {}, lambda text: None, lambda: False, lambda: None,
                                terminal_input=pipe, terminal_output=ResizableOutput())
        screen.begin_command(Text("stop background server"), "stop")
        screen.finish_command({"background": True, "state": "stopped", "exit_code": -15},
                              Text("stopped"), Text("stopped"), "stop")
        assert "failed" not in screen.visible_transcript
