"""Exercise delegation through the CLI, worker tool boundary and interactive terminal."""

import asyncio
import json
import os
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
from prompt_toolkit.input import create_pipe_input
from test_http_cli import endpoint, invoke
from test_runtime import ScriptedProvider
from test_terminal import ResizableOutput, rows, until
from test_tool_disclosures import click

from logician.agent import Agent
from logician.composer import TerminalScreen
from logician.config import Config, validate
from logician.session import Session
from logician.shell import Shell
from logician.subagents import Team, Workspace
from logician.ui import COMMANDS, Display


@pytest.fixture(autouse=True)
def cli_path(monkeypatch):
    monkeypatch.setenv("PATH", str(Path(sys.executable).parent) + os.pathsep + os.environ["PATH"])


def call(name, **args):
    return {"index": 0, "id": name, "type": "function",
            "function": {"name": name, "arguments": json.dumps(args)}}


def batch(*calls):
    return [({"tool_calls": [dict(item, index=i) for i, item in enumerate(calls)]}, "tool_calls")]


def test_cli_delegates_with_separate_read_only_context_and_collects_findings(tmp_path):
    (tmp_path / "target.py").write_text("def example(): pass")
    responses = [
        batch(call("bash", command="logician agent spawn reviewer 'Inspect target.py' && logician agent wait a1")),
        batch(call("bash", command="touch escaped"), call("spawn_agent", role="reviewer", task="nested"),
              call("read_file", path="target.py", start_line=1)),
        [({"content": "target.py:1 is a stub"}, "stop")],
        [({"content": "Parent finished"}, "stop")],
    ]
    with endpoint(responses) as (url, requests):
        result = invoke(tmp_path, url, "--subagents", "--no-checkpoints", "--context-window", "16384",
                        "--config", str(tmp_path / "settings.json"))
    assert result.returncode == 0, result.stdout + result.stderr
    assert len(requests) == 4
    assert [t["function"]["name"] for t in requests[0]["tools"]] == ["bash"]
    assert "logician agent spawn" in requests[0]["messages"][0]["content"]
    assert not (tmp_path / "escaped").exists()
    assert {t["function"]["name"] for t in requests[1]["tools"]} == {"list_files", "read_file", "search_text"}
    assert requests[1]["messages"][1]["content"] == "Inspect target.py"
    assert "Create a file" not in str(requests[1])
    receipts = [json.loads(m["content"]) for m in requests[2]["messages"] if m["role"] == "tool"]
    assert "error" in receipts[0] and "error" in receipts[1]
    assert "1: def example" in receipts[2]["output"]
    assert "target.py:1 is a stub" in requests[3]["messages"][-1]["content"]
    assert "def example" not in str(requests[3])
    events = [json.loads(line) for line in result.stdout.splitlines()]
    assert [e["state"] for e in events if e["type"] == "agent_finished"] == ["completed"]
    assert events[-1]["type"] == "done"
    assert len(list((tmp_path / "state/sessions").glob("*.jsonl"))) == 1


def test_workspace_search_is_literal_and_never_follows_links(tmp_path):
    root = tmp_path / "workspace"
    folder = root / "src"
    folder.mkdir(parents=True)
    (folder / "test.py").write_text("test\na*b\n")
    (root / "private").mkdir()
    (root / "private/token").write_text("a*b")
    outside = tmp_path / "secret"
    outside.write_text("a*b")
    (root / "link").symlink_to(outside)
    (root / "dirlink").symlink_to(tmp_path)
    (root / ".env").write_text("a*b")
    os.mkfifo(root / "pipe")
    reader = Workspace(Config("test", "http://localhost", "", root, root / "private"))
    assert reader.inspect("list_files", {"path": "."})["output"] == "src/"
    assert reader.inspect("search_text", {"query": "a*b", "path": "."})["output"] == "src/test.py:2: a*b"
    for path in ("link", "dirlink/secret", "../secret", "private/token", ".env", "pipe", str(outside)):
        with pytest.raises((ValueError, OSError)):
            reader.inspect("read_file", {"path": path})


@pytest.mark.parametrize("limit", [True, 0, -1, 5])
def test_invalid_agent_limit(limit):
    with pytest.raises(ValueError):
        validate({"max_subagents": limit})


async def test_concurrent_limit_stop_and_failure_are_independent(tmp_path, monkeypatch):
    started = asyncio.Event()
    release = asyncio.Event()
    running = set()

    async def run(worker):
        running.add(worker.id)
        if len(running) == 2:
            started.set()
        await release.wait()
        raise RuntimeError("private response body")

    events = []
    team = Team(SimpleNamespace(max_subagents=2), SimpleNamespace(path=tmp_path / "a", id="a"),
                lambda event, **data: events.append((event, data)))
    monkeypatch.setattr(team, "run", run)
    for role in ("explorer", "reviewer"):
        await team.call("spawn", {"role": role, "task": "check"})
    await asyncio.wait_for(started.wait(), 2)
    with pytest.raises(ValueError, match="limit"):
        await team.call("spawn", {"role": "reviewer", "task": "extra"})
    stopped = await team.call("stop", {"agent_id": "a1"})
    assert stopped["agents"][0]["state"] == "stopped"
    release.set()
    results = await team.call("wait", {"agent_id": "all"})
    assert [w["state"] for w in results["agents"]] == ["stopped", "failed"]
    assert "private response" not in str(events)
    await team.close()


async def test_interrupt_while_waiting_closes_child_provider_and_keeps_tool_pairs(tmp_path, monkeypatch):
    started = asyncio.Event()
    closed = asyncio.Event()

    class Child:
        def __init__(self, config):
            pass

        async def initialize(self):
            started.set()
            await asyncio.Event().wait()

        async def close(self):
            closed.set()

    monkeypatch.setattr("logician.subagents.Provider", Child)
    config = Config("test", "http://localhost", "", tmp_path, tmp_path / "state",
                    subagents=True, checkpoints=False, config_path=tmp_path / "config.json")
    session = Session(config.state_dir, tmp_path)
    provider = ScriptedProvider({"role": "assistant", "content": None, "tool_calls": [
        call("bash", command="logician agent spawn explorer 'inspect' >/dev/null && logician agent wait all")]})
    shell = Shell(tmp_path, lambda *a, **kw: None)
    agent = Agent(config, session, provider, shell, lambda *a, **kw: None)
    task = asyncio.create_task(agent.run("delegate"))
    try:
        await asyncio.wait_for(started.wait(), 2)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert closed.is_set()
        assert agent.team.workers["a1"].state == "stopped"
        assert all(message["role"] == "user" for message in session.messages)
    finally:
        session.close()
        await shell.close()


async def test_agent_summary_expands_without_changing_draft(tmp_path):
    with create_pipe_input() as pipe:
        screen = TerminalScreen(tmp_path, list, COMMANDS, lambda text: None, lambda: False, lambda: None,
                                terminal_input=pipe, terminal_output=ResizableOutput())
        display = Display(interactive=True)
        display.screen = screen
        app = asyncio.create_task(screen.app.run_async())
        try:
            await until(lambda: screen.app.is_running)
            screen.input.text = "unfinished draft"
            display.emit("agent_finished", agent_id="a1", role="reviewer", state="completed",
                         task="Review", output="Found a stub", activity=["read_file"])
            await until(lambda: "reviewer" in str(rows(screen)))
            assert "Found a stub" not in str(rows(screen))
            await click(pipe, screen, "reviewer")
            await until(lambda: "Found a stub" in str(rows(screen)))
            await click(pipe, screen, "reviewer")
            await until(lambda: "Found a stub" not in str(rows(screen)))
            assert screen.input.text == "unfinished draft"
        finally:
            screen.app.exit()
            await app


async def test_interactive_stop_all_releases_parent_wait(tmp_path, monkeypatch):
    from logician import ui

    async def block(worker_team, worker):
        await asyncio.Event().wait()

    monkeypatch.setattr(Team, "run", block)
    config = Config("test", "http://localhost", "", tmp_path, tmp_path / "state",
                    subagents=True, checkpoints=False, config_path=tmp_path / "settings.json")
    session = Session(config.state_dir, tmp_path)
    provider = ScriptedProvider({"role": "assistant", "content": None, "tool_calls": [
        call("bash", command="logician agent spawn explorer 'Inspect parser' >/dev/null && logician agent wait all")]},
        {"role": "assistant", "content": "Parent continued"})
    display = Display(interactive=True)
    shell = Shell(tmp_path, display.emit)
    agent = Agent(config, session, provider, shell, display.emit)
    with create_pipe_input() as pipe:
        def factory(*args, **kwargs):
            return TerminalScreen(*args, **kwargs, terminal_input=pipe, terminal_output=ResizableOutput())

        monkeypatch.setattr(ui, "TerminalScreen", factory)
        running = asyncio.create_task(ui.interactive(agent, display))
        try:
            await until(lambda: display.screen and display.screen.app.is_running)
            screen = display.screen
            pipe.send_text("Please delegate\n")
            await until(lambda: "a1 · explorer · Inspect parser" in str(rows(screen)))
            pipe.send_text("/agents\n")
            await until(lambda: "Scheduling auto · server capacity unknown" in str(rows(screen)))
            pipe.send_text("/agents a1\n")
            await until(lambda: "running · Inspect parser" in str(rows(screen)))
            pipe.send_text("/agents stop all\n")
            await until(lambda: len(provider.requests) == 2 and display.state == "ready")
            receipt = json.loads(provider.requests[1][-1]["content"])
            assert json.loads(receipt["output"])["agents"][0]["state"] == "stopped"
            assert session.messages[-1]["content"] == "Parent continued"
        finally:
            if display.screen:
                display.screen.app.exit()
            await running
            await shell.close()
            session.close()


def test_scheduling_modes():
    for mode in ("auto", "fixed"):
        validate({"subagent_scheduling": mode})
    for mode in ("other", False, None, 1):
        with pytest.raises(ValueError, match="subagent_scheduling"):
            validate({"subagent_scheduling": mode})


async def test_children_reuse_single_slot_discovery_and_parent_can_wait(tmp_path, monkeypatch):
    import httpx2
    from test_provider import Stream, event, response

    from logician.provider import Provider

    probes = 0
    requests = []

    async def send(client, request, **kwargs):
        nonlocal probes
        if request.url.path == "/props":
            probes += 1
            return httpx2.Response(200, json={"total_slots": 1})
        messages = json.loads(request.content)["messages"]
        requests.append(messages)
        if len(requests) == 1:
            delta = {"tool_calls": [
                call("bash", command="logician agent spawn reviewer 'Inspect code' && logician agent wait all"),
            ]}
            return response(Stream([event(delta, "tool_calls"), b"data: [DONE]\n\n"]))
        return response(Stream([event({"content": "Reviewed"}, "stop"), b"data: [DONE]\n\n"]))

    monkeypatch.setattr(httpx2.AsyncClient, "send", send)
    config = Config("test", "http://localhost/v1", "", tmp_path, tmp_path / "state",
                    subagents=True, checkpoints=False, context_window=16384)
    session = Session(config.state_dir, tmp_path)
    provider = Provider(config)
    shell = Shell(tmp_path, lambda *a, **kw: None)
    try:
        await provider.initialize()
        agent = Agent(config, session, provider, shell, lambda *a, **kw: None)
        await asyncio.wait_for(agent.run("Delegate"), 3)
        assert probes == 1
        assert len(requests) == 3
        assert "one inference slot" in requests[0][0]["content"]
        assert "Reviewed" in requests[-1][-1]["content"]
    finally:
        await provider.close()
        await shell.close()
        session.close()


async def test_agent_commands_are_scoped_to_the_task(tmp_path, monkeypatch):
    from logician.agent_cli import SOCKET_ENV, serve

    async def block(worker):
        worker.activity.append("reading parser")
        await asyncio.Event().wait()

    monkeypatch.delenv(SOCKET_ENV, raising=False)
    team = Team(SimpleNamespace(max_subagents=2), SimpleNamespace(path=tmp_path / "a", id="a"),
                lambda *a, **kw: None)
    monkeypatch.setattr(team, "run", block)
    shell = Shell(tmp_path, lambda *a, **kw: None, output_dir=tmp_path)

    async def command(args, code=0):
        receipt = await shell.execute({"command": f"cd / && logician agent {args}", "timeout_s": 5})
        assert receipt["exit_code"] == code, receipt
        return json.loads(receipt["output"])

    try:
        assert "error" in await command("list", 1)
        async with serve(team, shell):
            path = Path(shell.env[SOCKET_ENV])
            assert path.is_socket()
            assert SOCKET_ENV not in os.environ
            assert await command("list") == {"agents": []}
            assert "error" in await command("spawn explorer '   '", 1)
            assert "error" in await command("wait a9", 1)
            assert (await command("spawn explorer 'Inspect parser'"))["agent_id"] == "a1"
            assert (await command("list"))["agents"][0]["state"] == "running"
            detail = await command("show a1")
            assert detail["activity"] == ["reading parser"]
            assert detail["task"] == "Inspect parser"
            stopped = await command("stop a1")
            assert stopped["agents"][0]["state"] == "stopped"
            assert await command("wait all") == stopped
            # A client can connect just as the parent finishes the task.
            reader, writer = await asyncio.open_unix_connection(path)
        try:
            assert await asyncio.wait_for(reader.read(), 1) == b""
        finally:
            writer.close()
            await writer.wait_closed()
        assert shell.env is None
        assert not path.exists()
        shell.env = {**os.environ, SOCKET_ENV: str(path)}
        assert "error" in await command("list", 1)
    finally:
        await team.close()
        await shell.close()
