import asyncio
import json
import shlex
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from logician.agent import Agent
from logician.session import Session
from logician.shell import Shell


def quiet(*args, **kwargs):
    pass


class ScriptedProvider:
    def __init__(self, *responses):
        self.responses = iter(responses)
        self.requests = []

    async def complete(self, messages, tools, emit):
        self.requests.append(list(messages))
        return next(self.responses)


def tool_call(command):
    return {
        "role": "assistant", "content": None, "tool_calls": [{
            "id": "call_1", "type": "function", "function": {
                "name": "bash", "arguments": json.dumps({"command": command}),
            },
        }],
    }


def make_agent(tmp_path, provider, max_turns=10):
    session = Session(tmp_path / "state", tmp_path)
    shell = Shell(tmp_path, quiet)
    config = SimpleNamespace(workspace=tmp_path, max_turns=max_turns)
    return Agent(config, session, provider, shell, quiet)


async def test_complete_coding_task_and_resume(tmp_path):
    provider = ScriptedProvider(
        tool_call("printf 'hello' > greeting.txt; cat greeting.txt"),
        {"role": "assistant", "content": "Created and checked greeting.txt."},
    )
    agent = make_agent(tmp_path, provider)
    await agent.run("Create a greeting file")
    assert (tmp_path / "greeting.txt").read_text() == "hello"
    result = json.loads(provider.requests[1][-1]["content"])
    assert result["output"] == "hello"
    assert result["exit_code"] == 0
    expected = list(agent.session.messages)
    session_id = agent.session.id
    await agent.shell.close()
    agent.session.close()
    resumed = Session(tmp_path / "state", tmp_path, session_id)
    assert resumed.messages == expected
    resumed.close()


def test_journal_recovers_torn_append_and_rejects_concurrent_writer(tmp_path):
    session = Session(tmp_path, tmp_path)
    session.append([{"role": "user", "content": "keep me"}])
    with pytest.raises(ValueError, match="already open"):
        Session(tmp_path, tmp_path, session.id)
    session.close()
    with session.path.open("ab") as stream:
        stream.write(b'{"type":"messages","messages":[')
    resumed = Session(tmp_path, tmp_path, session.id)
    assert resumed.messages == [{"role": "user", "content": "keep me"}]
    resumed.append([{"role": "assistant", "content": "recovered"}])
    resumed.close()
    assert all(json.loads(line) for line in session.path.read_text().splitlines())


def test_resume_workspace_and_identifier_validation(tmp_path):
    session = Session(tmp_path, tmp_path)
    session.close()
    with pytest.raises(ValueError, match="another workspace"):
        Session(tmp_path, tmp_path / "other", session.id)
    with pytest.raises(ValueError, match="Invalid session"):
        Session(tmp_path, tmp_path, "../../escape")


async def test_command_streams_and_times_out(tmp_path):
    events = []
    shell = Shell(tmp_path, lambda event, **data: events.append((event, data)))
    try:
        result = await shell.execute({"command": "printf ready; sleep 30", "timeout_s": 1})
        assert result["timed_out"]
        assert result["exit_code"] != 0
        assert result["output"] == "ready"
        assert any(data["text"] == "ready" for _, data in events)
        assert shell.process is None
        assert (await shell.execute({"command": "printf recovered"}))["output"] == "recovered"
    finally:
        await shell.close()


async def test_shutdown_terminates_command_process_group(tmp_path):
    shell = Shell(tmp_path, quiet)
    task = asyncio.create_task(shell.execute({"command": "sleep 30 & wait"}))
    async with asyncio.timeout(3):
        while shell.process is None:
            await asyncio.sleep(.01)
    pid = shell.process.pid
    await asyncio.wait_for(shell.close(), 3)
    await asyncio.wait_for(task, 3)
    # Some container init processes leave dead orphan children as zombies.
    groups = await asyncio.to_thread(subprocess.run, ["ps", "-eo", "pgid=,stat="],
                                     capture_output=True, text=True, check=True)
    assert all(state.startswith("Z") for line in groups.stdout.splitlines()
               if len(parts := line.split()) == 2 for group, state in [parts] if int(group) == pid)


async def test_output_is_bounded_and_nonzero_exit_is_returned(tmp_path):
    shell = Shell(tmp_path, quiet)
    command = shlex.join([sys.executable, "-c", "print('x' * 100000); raise SystemExit(7)"])
    try:
        result = await shell.execute({"command": command})
        assert len(result["output"]) <= 65536
        assert result["truncated"]
        assert result["exit_code"] == 7
    finally:
        await shell.close()


@pytest.mark.parametrize("arguments", [
    {}, {"command": "true", "job_id": "1"}, {"command": ""},
    {"command": "true", "wait_seconds": -1}, {"command": "true", "wait_seconds": True},
    {"command": "true", "stop": True}, {"job_id": "missing"}, [],
    {"command": "true", "timeout_s": 0}, {"command": "true", "timeout_s": True},
    {"command": "true", "timeout_s": 86401}, {"command": "true", "timeout_s": 1.5},
])
async def test_bad_tool_arguments_are_rejected(tmp_path, arguments):
    shell = Shell(tmp_path, quiet)
    with pytest.raises(ValueError):
        await shell.execute(arguments)


async def test_tool_error_is_fed_back_to_model(tmp_path):
    message = tool_call("true")
    message["tool_calls"][0]["function"]["arguments"] = "not JSON"
    provider = ScriptedProvider(message, {"role": "assistant", "content": "Done"})
    agent = make_agent(tmp_path, provider)
    try:
        await agent.run("test")
        assert "error" in json.loads(provider.requests[1][-1]["content"])
    finally:
        await agent.shell.close()
        agent.session.close()


async def test_interrupt_preserves_valid_history_and_cleans_up(tmp_path):
    message = tool_call("sleep 30")
    message["tool_calls"][0]["function"]["arguments"] = json.dumps({
        "command": "sleep 30", "timeout_s": 60,
    })
    agent = make_agent(tmp_path, ScriptedProvider(message))
    task = asyncio.create_task(agent.run("wait"))
    try:
        async with asyncio.timeout(3):
            while agent.shell.process is None:
                await asyncio.sleep(0.01)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert all(message["role"] == "user" for message in agent.session.messages)
        assert "interrupted" in agent.session.messages[-1]["content"]
    finally:
        await agent.shell.close()
        agent.session.close()


async def test_compaction_keeps_full_journal(tmp_path):
    agent = make_agent(tmp_path, ScriptedProvider({"role": "assistant", "content": "summary"}))
    try:
        agent.session.append([{"role": "user", "content": "original task"}])
        await agent.compact()
        assert "summary" in agent.session.messages[0]["content"]
        assert "original task" in agent.session.path.read_text()
        session_id = agent.session.id
        agent.session.close()
        resumed = Session(tmp_path / "state", tmp_path, session_id)
        assert resumed.messages == agent.session.messages
        resumed.close()
    finally:
        await agent.shell.close()
        if not agent.session._file.closed:
            agent.session.close()


async def test_turn_budget_keeps_session_resumable(tmp_path):
    agent = make_agent(tmp_path, ScriptedProvider(tool_call("true")), max_turns=1)
    try:
        with pytest.raises(RuntimeError, match="Stopped after 1"):
            await agent.run("work")
        assert agent.session.messages[-1]["role"] == "tool"
    finally:
        await agent.shell.close()
        agent.session.close()


async def test_steering_arriving_during_final_response_continues_same_task(tmp_path):
    provider = ScriptedProvider({"role": "assistant", "content": "First answer"},
                                {"role": "assistant", "content": "Corrected answer"})
    agent = make_agent(tmp_path, provider)
    applied = False

    def steer():
        nonlocal applied
        if len(provider.requests) == 1 and not applied:
            agent.add_input("Actually, change direction")
            applied = True
            return True
        return False

    agent.before_step = steer
    try:
        await agent.run("Start")
        assert len(provider.requests) == 2
        assert provider.requests[1][-1]["content"] == "Actually, change direction"
        assert agent.session.messages[-1]["content"] == "Corrected answer"
    finally:
        await agent.shell.close()
        agent.session.close()


async def test_full_raw_output_is_logged_with_a_short_preview(tmp_path):
    raw = b"START\xff\n" + b"middle\n" * 5000 + b"END\n"
    shell = Shell(tmp_path, quiet, output_dir=tmp_path / "logs")
    code = "import os; os.write(1," + repr(raw) + ")"
    try:
        result = await shell.execute({"command": shlex.join([sys.executable, "-c", code])})
        path = Path(result["output_path"])
        assert path.read_bytes() == raw
        assert result["output_bytes"] == len(raw)
        assert result["truncated"] and len(result["output"]) < 20000
        assert result["output"].startswith("START") and result["output"].endswith("END\n")
        assert "full output:" in result["output"]
        assert path.stat().st_mode & 0o777 == 0o600
    finally:
        await shell.close()


async def test_interrupted_command_keeps_its_partial_log(tmp_path):
    started = asyncio.Event()
    shell = Shell(tmp_path, lambda *_args, **data: started.set() if "ready" in data.get("text", "") else None,
                  output_dir=tmp_path / "logs")
    task = asyncio.create_task(shell.execute({"command": "printf ready; sleep 30"}))
    await asyncio.wait_for(started.wait(), 3)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert next((tmp_path / "logs").glob("*.log")).read_bytes() == b"ready"
    assert shell.process is None
