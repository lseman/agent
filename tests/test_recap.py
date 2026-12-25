"""Recaps catch the user up without changing the conversation or delaying new input."""

import asyncio
import copy
from contextlib import asynccontextmanager
from types import SimpleNamespace

import pytest
from prompt_toolkit.input import create_pipe_input
from prompt_toolkit.output import DummyOutput

from logician import ui
from logician.agent import RECAP, Agent
from logician.composer import TerminalScreen
from logician.config import Config
from logician.session import Session


async def until(check):
    async with asyncio.timeout(5):
        while not check():
            await asyncio.sleep(0.01)


class Provider:
    """Answer tasks directly; recap requests end with the recap instruction."""

    def __init__(self):
        self.metrics, self.context_limit = {}, None
        self.requests, self.recaps, self.cancelled = [], 0, 0
        self.reply = {"role": "assistant", "content": "Fixed the\n parser. \x1b]52;c;eA==\x07Tests not run."}
        self.hold = None

    async def complete(self, messages, tools, emit):
        self.requests.append(copy.deepcopy((messages, tools)))
        if messages[-1]["content"] != RECAP:
            emit("text", text="Done")
            return {"role": "assistant", "content": "Done"}
        self.recaps += 1
        self.metrics = {"context_tokens": 999}
        emit("text", text="must stay hidden")
        try:
            if self.hold:
                await self.hold.wait()
        except asyncio.CancelledError:
            self.cancelled += 1
            raise
        if isinstance(self.reply, Exception):
            raise self.reply
        return self.reply

    async def close(self):
        pass


class Shell:
    jobs = ()

    async def close(self):
        pass


@asynccontextmanager
async def terminal(tmp_path, monkeypatch, *, idle=0.05, **options):
    monkeypatch.setattr(ui, "RECAP_IDLE_S", idle)
    monkeypatch.setattr(ui, "RECAP_MIN_TURNS", 1)
    config = Config("test", "http://local/v1", "local", tmp_path, tmp_path / "state", checkpoints=False, **options)
    display, provider, screens = ui.Display(interactive=True), Provider(), []
    agent = Agent(config, Session(config.state_dir, tmp_path), provider, Shell(), display.emit)
    with create_pipe_input() as pipe:
        def factory(*args, **kwargs):
            screens.append(TerminalScreen(*args, **kwargs, terminal_input=pipe, terminal_output=DummyOutput()))
            return screens[0]

        monkeypatch.setattr(ui, "TerminalScreen", factory)
        running = asyncio.create_task(ui.interactive(agent, display))
        try:
            await until(lambda: screens and screens[0].app.is_running)
            yield SimpleNamespace(agent=agent, provider=provider, screen=screens[0], pipe=pipe,
                                  text=lambda: screens[0].visible_transcript)
        finally:
            screens[0].app.exit()
            await asyncio.wait_for(running, 5)
            agent.session.close()


async def test_recap_reuses_the_turn_prompt_and_leaves_the_session_alone(tmp_path):
    session, provider = Session(tmp_path, tmp_path), Provider()
    agent = Agent(SimpleNamespace(workspace=tmp_path, max_turns=3), session, provider, Shell(),
                  lambda event, **data: None)
    try:
        with pytest.raises(ValueError, match="Nothing to recap"):
            await agent.recap()
        await agent.run("fix the parser")
        before, metrics = copy.deepcopy(session.messages), provider.metrics
        assert (await agent.recap()).startswith("Fixed the parser.")
        (task, task_tools), (recap, recap_tools) = provider.requests
        assert recap[:len(task)] == task and recap_tools == task_tools
        assert session.messages == before and provider.metrics is metrics

        provider.reply = {"role": "assistant", "content": "Let me look", "tool_calls": [{"id": "1"}]}
        with pytest.raises(ValueError, match="did not return a recap"):
            await agent.recap()
        provider.reply = {"role": "assistant", "content": "word " * 500}
        assert len(await agent.recap()) <= 700
        provider.context_limit = 100
        with pytest.raises(ValueError, match="exceeds the prompt budget"):
            await agent.recap()
    finally:
        session.close()


async def test_idle_recap_appears_once_per_stretch_of_work(tmp_path, monkeypatch):
    async with terminal(tmp_path, monkeypatch) as ui_:
        await asyncio.sleep(0.15)
        assert ui_.provider.recaps == 0
        ui_.pipe.send_text("work\n")
        await until(lambda: "※ Recap: Fixed the parser." in ui_.text())
        await asyncio.sleep(0.2)
        assert ui_.provider.recaps == 1
        assert "must stay hidden" not in ui_.text() and "]52;" not in ui_.text()


async def test_new_message_cancels_an_automatic_recap(tmp_path, monkeypatch):
    async with terminal(tmp_path, monkeypatch) as ui_:
        ui_.provider.hold = asyncio.Event()
        ui_.pipe.send_text("work\n")
        await until(lambda: ui_.provider.recaps == 1)
        ui_.pipe.send_text("more\n")
        await until(lambda: ui_.text().count("Done") == 2)
        assert ui_.provider.cancelled == 1 and "Recap:" not in ui_.text()
        assert [m["content"] for m in ui_.agent.session.messages] == ["work", "Done", "more", "Done"]


async def test_automatic_recap_waits_for_an_empty_draft(tmp_path, monkeypatch):
    async with terminal(tmp_path, monkeypatch) as ui_:
        ui_.pipe.send_text("work\ndraft")
        await until(lambda: "Done" in ui_.text() and ui_.screen.input.text == "draft")
        await asyncio.sleep(0.2)
        assert ui_.provider.recaps == 0
        ui_.screen.input.text = ""
        await until(lambda: "Recap:" in ui_.text())


async def test_automatic_recap_failure_is_silent_but_manual_failure_is_reported(tmp_path, monkeypatch):
    async with terminal(tmp_path, monkeypatch) as ui_:
        ui_.provider.reply = RuntimeError("server down")
        ui_.pipe.send_text("work\n")
        await until(lambda: ui_.provider.recaps == 1)
        await asyncio.sleep(0.1)
        assert "server down" not in ui_.text()
        ui_.pipe.send_text("/recap\n")
        await until(lambda: "server down" in ui_.text())


async def test_disabled_automatic_recap_still_allows_the_command(tmp_path, monkeypatch):
    async with terminal(tmp_path, monkeypatch, auto_recap=False) as ui_:
        ui_.pipe.send_text("work\n")
        await until(lambda: "Done" in ui_.text())
        await asyncio.sleep(0.2)
        assert ui_.provider.recaps == 0
        ui_.pipe.send_text("/recap\n")
        await until(lambda: "※ Recap: Fixed the parser." in ui_.text())
        assert "Writing recap" not in ui_.text()
