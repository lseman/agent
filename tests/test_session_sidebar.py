"""The sidebar is the only session browser: search, rename, trash, restore, and resume."""

import asyncio
from contextlib import asynccontextmanager
from pathlib import Path

import pytest
from prompt_toolkit.input import create_pipe_input
from prompt_toolkit.output import DummyOutput

from logician import ui
from logician.agent import Agent
from logician.composer import TerminalScreen
from logician.config import Config
from logician.session import Session
from logician.skills import Skill


async def until(check):
    async with asyncio.timeout(5):
        while not check():
            await asyncio.sleep(0.01)


async def test_sidebar_waits_for_task_and_reports_locked_session(tmp_path, monkeypatch):
    config = Config("test", "http://local/v1", "local", tmp_path, tmp_path / "state", checkpoints=False)
    locked = Session(config.state_dir, tmp_path)
    locked.append([{"role": "user", "content": "elsewhere"}])
    current = Session(config.state_dir, tmp_path)
    requested, release = asyncio.Event(), asyncio.Event()
    screens, unhandled = [], []

    class Provider:
        async def complete(self, messages, tools, emit):
            requested.set()
            await release.wait()
            return {"role": "assistant", "content": "Done"}

        async def initialize(self):
            pass

        async def close(self):
            pass

    class Shell:
        jobs = ()

        async def close(self):
            pass

    display = ui.Display(interactive=True)
    agent = Agent(config, current, Provider(), Shell(), display.emit)
    monkeypatch.setattr("logician.agent.Provider", lambda config: Provider())

    async def choose():
        screen = screens[0]
        pipe.send_text("\x1b[D")
        await until(lambda: screen.sessions.is_open)
        pipe.send_text("elsewhere")
        await until(lambda: [item["id"] for item in screen.sessions.matches] == [locked.id])
        pipe.send_text("\r")
        await until(lambda: not screen.sessions.is_open)

    with create_pipe_input() as pipe:
        def factory(*args, **kwargs):
            screens.append(TerminalScreen(*args, **kwargs, terminal_input=pipe, terminal_output=DummyOutput()))
            return screens[0]

        monkeypatch.setattr(ui, "TerminalScreen", factory)
        running = asyncio.create_task(ui.interactive(agent, display))
        try:
            await until(lambda: screens and screens[0].app.is_running)
            asyncio.get_running_loop().set_exception_handler(lambda loop, context: unhandled.append(context))
            pipe.send_text("work\n")
            await requested.wait()
            await choose()
            await until(lambda: display.pending == 1)
            assert agent.session is current
            release.set()
            await until(lambda: "already open" in screens[0].visible_transcript)
            assert agent.session is current

            locked.close()
            await choose()
            await until(lambda: agent.session.id == locked.id)
            assert not unhandled
        finally:
            screens[0].app.exit()
            await running
            agent.session.close()
            locked.close()


def saved(root, goal):
    session = Session(root, root)
    session.append([{"role": "user", "content": goal}, {"role": "assistant", "content": "Reply to " + goal}])
    session.close()
    return session


@asynccontextmanager
async def sidebar(root, current):
    resumed = []
    with create_pipe_input() as pipe:
        screen = TerminalScreen(root, list, ui.COMMANDS, lambda text: None, lambda: False, lambda: None,
                                workspace=root, terminal_input=pipe, terminal_output=DummyOutput(),
                                resume_session=resumed.append, current_session=lambda: current)
        app = asyncio.create_task(screen.app.run_async())
        try:
            await until(lambda: screen.app.is_running)
            yield screen, screen.sessions, pipe, resumed
        finally:
            screen.app.exit()
            await app


async def test_search_rename_trash_and_restore(tmp_path):
    old, other = saved(tmp_path, "parser bug"), saved(tmp_path, "docs")
    current = Session(tmp_path, tmp_path)
    try:
        async with sidebar(tmp_path, current) as (screen, panel, pipe, resumed):
            screen.input.text = "kept draft"
            screen.open_sessions("reply to PARSER")
            assert [item["id"] for item in panel.matches] == [old.id]
            assert "Reply to parser bug" in "".join(part[1] for part in panel._preview())
            pipe.send_text("\x12\x01\x0bRepaired\r")
            await until(lambda: panel.notice == "Renamed")
            assert panel.selected["name"] == "Repaired" and panel.field.text == "reply to PARSER"
            pipe.send_text("\x04")
            await until(lambda: "Moved to trash" in panel.notice)
            assert not Session.list(tmp_path, tmp_path, "parser")
            pipe.send_text("\t")
            await until(lambda: panel.trash and panel.matches)
            assert panel.selected["id"] == old.id
            pipe.send_text("\r")
            await until(lambda: "Restored" in panel.notice)
            assert not resumed and panel.is_open
            pipe.send_text("\t")
            await until(lambda: not panel.trash)
            pipe.send_text("\r")
            await until(lambda: resumed == [old.id])
            assert screen.input.text == "kept draft"
            assert screen.app.layout.has_focus(screen.input)
    finally:
        current.close()
    assert other.path.exists()


async def test_current_session_can_be_renamed_but_not_trashed(tmp_path):
    current = Session(tmp_path, tmp_path)
    current.append([{"role": "user", "content": "active"}])
    try:
        async with sidebar(tmp_path, current) as (screen, panel, pipe, _resumed):
            screen.open_sessions()
            pipe.send_text("\x04")
            await until(lambda: "Switch sessions" in panel.notice)
            pipe.send_text("\x12\x01\x0b\r")
            await until(lambda: "must contain" in panel.notice)
            pipe.send_text("Named\r")
            await until(lambda: current.name == "Named")
            assert not current.path.with_suffix(".trash").exists()
    finally:
        current.close()


async def test_escape_backs_out_one_step_and_a_question_closes_the_sidebar(tmp_path):
    saved(tmp_path, "one")
    async with sidebar(tmp_path, None) as (screen, panel, pipe, _resumed):
        timeout = screen.app.ttimeoutlen
        screen.open_sessions("one")
        pipe.send_text("\x12")
        await until(lambda: panel.editing)
        pipe.send_text("\x1b")
        await until(lambda: panel.editing is None)
        assert panel.field.text == "one"
        pipe.send_text("\x1b")
        await until(lambda: not panel.field.text)
        assert panel.is_open
        pipe.send_text("\x1b")
        await until(lambda: not panel.is_open)
        assert screen.app.ttimeoutlen == timeout

        screen.open_sessions()
        question = asyncio.create_task(screen.choose(title="Question", text="Pick", values=[("a", "A")]))
        await until(lambda: screen._modal is not None)
        assert not panel.is_open
        pipe.send_text("\r")
        assert await asyncio.wait_for(question, 3) == "a"
        assert screen.app.layout.has_focus(screen.input)
        assert screen.app.ttimeoutlen == timeout


@pytest.mark.parametrize("command", ["/sessions work", "/resume"])
async def test_browsing_commands_and_inline_skills_in_the_app(tmp_path, monkeypatch, command):
    path = tmp_path / "skills" / "pdf-tools" / "SKILL.md"
    path.parent.mkdir(parents=True)
    path.write_text("---\nname: pdf-tools\ndescription: Read PDFs\n---\nPDF_BODY")
    config = Config("test", "http://local/v1", "local", tmp_path, tmp_path / "state", checkpoints=False)
    requests, screens = [], []
    release = asyncio.Event()

    class Provider:
        async def complete(self, messages, tools, emit):
            requests.append(messages[-1]["content"])
            await release.wait()
            return {"role": "assistant", "content": "Done"}

        async def close(self):
            pass

    class Shell:
        jobs = ()

        async def close(self):
            pass

    display = ui.Display(interactive=True)
    session = Session(config.state_dir, tmp_path)
    agent = Agent(config, session, Provider(), Shell(), display.emit)
    agent.skills = [Skill("pdf-tools", "pdf-tools", "Read PDFs", Path(path))]
    with create_pipe_input() as pipe:
        def factory(*args, **kwargs):
            screens.append(TerminalScreen(*args, **kwargs, terminal_input=pipe, terminal_output=DummyOutput()))
            return screens[0]

        monkeypatch.setattr(ui, "TerminalScreen", factory)
        running = asyncio.create_task(ui.interactive(agent, display))
        try:
            await until(lambda: screens and screens[0].app.is_running)
            screen = screens[0]
            pipe.send_text("do work with /pd")
            await until(lambda: screen.input.buffer.complete_state)
            pipe.send_text("\t")
            await until(lambda: screen.input.text == "do work with /pdf-tools")
            pipe.send_text("\r")  # Closes the menu without sending.
            await until(lambda: screen.input.buffer.complete_state is None)
            assert not requests
            pipe.send_text("\r")
            await until(lambda: requests)
            assert "PDF_BODY" in requests[0]
            assert requests[0].endswith("do work with /pdf-tools")

            pipe.send_text(command + "\n")  # Browsing never waits for the running task.
            await until(lambda: screen.sessions.is_open)
            assert screen.sessions.field.text == command.partition(" ")[2]
            assert not display.pending
            release.set()
        finally:
            screens[0].app.exit()
            await running
            session.close()
