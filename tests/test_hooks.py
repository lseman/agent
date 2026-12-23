"""User lifecycle hooks: configuration, blocking, observation, and the agent seams that fire them."""

import json
from types import SimpleNamespace

import pytest

from logician import hooks
from logician.agent import Agent
from logician.config import validate
from logician.session import Session
from logician.shell import Shell


def quiet(*args, **kwargs):
    pass


def record(path, prefix=""):
    """A hook command that appends its stdin event to *path* and exits with *code*."""
    return f"cat >> {path}; echo {prefix}$? >&2; exit $?"


@pytest.fixture
async def shell(tmp_path):
    instance = Shell(tmp_path, quiet, timeout_s=5, output_dir=tmp_path / "outputs")
    yield instance
    await instance.close()


def test_validation_accepts_shapes_and_rejects_unknown_events():
    assert validate({}) == {}
    assert validate({"hooks": {"pre_bash": "check.sh"}}) == {"hooks": {"pre_bash": "check.sh"}}
    validate({"hooks": {"post_turn": [{"command": "notify.sh", "timeout_s": 3}]}})
    for data in ({"hooks": []},
                 {"hooks": {"pre_bashx": ["x"]}},
                 {"hooks": {"pre_bash": [""]}},
                 {"hooks": {"pre_bash": [{"command": "x", "extra": 1}]}},
                 {"hooks": {"pre_bash": [{"command": "x", "timeout_s": 0}]}},
                 {"hooks": {"pre_bash": [{"command": "x", "timeout_s": 121}]}}):
        with pytest.raises(ValueError):
            validate(data)


def test_configuration_normalizes_specs_and_clamps_timeouts():
    specs = hooks.configured({"pre_bash": ["a.sh", {"command": "b.sh", "timeout_s": 500},
                                        {"command": "c.sh", "timeout_s": "nope"}]}, "pre_bash")
    assert [spec["command"] for spec in specs] == ["a.sh", "b.sh", "c.sh"]
    assert [spec["timeout_s"] for spec in specs] == [15.0, 120.0, 15.0]
    assert hooks.configured({}, "post_turn") == []
    assert hooks.configured({"post_turn": 7}, "post_turn") == []


async def test_pre_bash_blocks_the_command_and_returns_its_reason(tmp_path, shell):
    log = tmp_path / "events.jsonl"
    shell.hooks = {"pre_bash": [str(tmp_path / "check.sh")]}
    (tmp_path / "check.sh").write_text(f"#!/bin/sh\ncat >> {log}\necho 'blocked by policy' >&2\nexit 3\n")
    (tmp_path / "check.sh").chmod(0o755)
    with pytest.raises(ValueError, match="Blocked by the pre_bash hook: blocked by policy"):
        await shell.execute({"command": "echo ran"})
    assert not (tmp_path / "ran").exists()
    event = json.loads(log.read_text().splitlines()[0])
    assert event["event"] == "pre_bash" and event["command"] == "echo ran"
    assert event["cwd"] == str(tmp_path) and event["background"] is False


async def test_pre_bash_allows_and_post_bash_reports_the_outcome(tmp_path, shell):
    log = tmp_path / "events.jsonl"
    shell.hooks = {"pre_bash": [f"cat >> {log}"], "post_bash": [f"cat >> {log}"]}
    result = await shell.execute({"command": "echo done"})
    assert result["exit_code"] == 0
    events = [json.loads(line) for line in log.read_text().splitlines()]
    assert [event["event"] for event in events] == ["pre_bash", "post_bash"]
    assert events[1]["exit_code"] == 0 and events[1]["duration_s"] >= 0
    assert events[1]["session"] is None and events[1]["background"] is False


async def test_observational_hooks_never_break_a_command(tmp_path, shell):
    shell.hooks = {"post_bash": ["exit 1", "false", "true"]}
    result = await shell.execute({"command": "echo kept"})
    assert result["exit_code"] == 0 and result["output"] == "kept\n"


async def test_blocking_hook_timeouts_and_missing_programs_are_reported(tmp_path, shell):
    shell.hooks = {"pre_bash": [{"command": "sleep 5", "timeout_s": 1}]}
    with pytest.raises(ValueError, match="hook timed out after 1s"):
        await shell.execute({"command": "echo ran"})
    shell.hooks = {"pre_bash": [{"command": "exit 4"}]}
    with pytest.raises(ValueError, match="hook exited with status 4"):
        await shell.execute({"command": "echo ran"})
    shell.hooks = {"post_bash": [{"command": "exit 4"}]}
    assert (await shell.execute({"command": "echo ran"}))["exit_code"] == 0


async def test_background_jobs_fire_pre_and_post_hooks(tmp_path, shell):
    log = tmp_path / "events.jsonl"
    shell.hooks = {"pre_bash": [f"cat >> {log}"], "post_bash": [f"cat >> {log}"]}
    result = await shell.execute({"command": "sleep 30", "background": True})
    events = [json.loads(line) for line in log.read_text().splitlines()]
    assert [event["event"] for event in events] == ["pre_bash", "post_bash"]
    assert events[1]["background"] is True and events[1]["job_id"] == result["job_id"]
    assert "exit_code" not in events[1]
    await shell.background_jobs.stop(result["job_id"])


class ScriptedProvider:
    def __init__(self, *responses):
        self.responses = iter(responses)

    async def complete(self, messages, tools, emit):
        response = next(self.responses)
        if isinstance(response, BaseException):
            raise response
        return response


def tool_call(command):
    return {"role": "assistant", "content": None, "tool_calls": [{
        "id": "call_1", "type": "function", "function": {"name": "bash", "arguments": json.dumps({"command": command})}}]}


def make_agent(tmp_path, provider, hook_log):
    session = Session(tmp_path / "state", tmp_path)
    shell = Shell(tmp_path, quiet, timeout_s=5, output_dir=tmp_path / "outputs",
                  hooks_config={"pre_bash": [f"cat >> {hook_log}"], "post_bash": [f"cat >> {hook_log}"],
                                "on_session_start": [f"cat >> {hook_log}"],
                                "post_turn": [f"cat >> {hook_log}"]})
    config = SimpleNamespace(workspace=tmp_path, max_turns=5, hooks=shell.hooks,
                             state_dir=tmp_path / "state", mcp_config=None, checkpoints=False)
    return Agent(config, session, provider, shell, quiet)


async def test_agent_fires_session_start_once_and_post_turn_per_task(tmp_path):
    log = tmp_path / "events.jsonl"
    agent = make_agent(tmp_path, ScriptedProvider(
        tool_call("echo hi"), {"role": "assistant", "content": "Done."},
        {"role": "assistant", "content": "Done again."}), log)
    await agent.run("Do the task")
    await agent.run("Do another")
    events = [json.loads(line) for line in log.read_text().splitlines()]
    kinds = [event["event"] for event in events]
    assert kinds.count("on_session_start") == 1
    assert kinds.count("post_turn") == 2
    assert [event["status"] for event in events if event["event"] == "post_turn"] == ["done", "done"]
    assert all(event["session"] == agent.session.id for event in events)
    await agent.shell.close()
    agent.session.close()


async def test_post_turn_reports_failure_and_a_blocked_command_reaches_the_model(tmp_path):
    log = tmp_path / "events.jsonl"
    agent = make_agent(tmp_path, ScriptedProvider(
        tool_call("echo hi"), {"role": "assistant", "content": "Done."}), log)
    agent.shell.hooks["pre_bash"] = ["exit 7"]
    await agent.run("Do the task")
    blocked = next(message for message in agent.session.messages if message["role"] == "tool")
    assert json.loads(blocked["content"]) == {"error": "Blocked by the pre_bash hook: hook exited with status 7"}
    events = [json.loads(line) for line in log.read_text().splitlines()]
    turns = [event for event in events if event["event"] == "post_turn"]
    assert len(turns) == 1 and turns[0]["status"] == "done"


async def test_post_turn_reports_an_error_status(tmp_path):
    log = tmp_path / "events.jsonl"
    agent = make_agent(tmp_path, ScriptedProvider(RuntimeError("provider failed")), log)
    with pytest.raises(RuntimeError):
        await agent.run("Do the task")
    events = [json.loads(line) for line in log.read_text().splitlines()]
    turn = next(event for event in events if event["event"] == "post_turn")
    assert turn["status"] == "error" and turn["turns"] == 0 and turn["elapsed_s"] >= 0
    await agent.shell.close()
    agent.session.close()


async def test_refresh_reloads_hooks_from_the_config_file(tmp_path):
    log = tmp_path / "events.jsonl"
    agent = make_agent(tmp_path, ScriptedProvider({"role": "assistant", "content": "Done."}), log)
    config_path = tmp_path / "config.json"
    agent.config = SimpleNamespace(**{**vars(agent.config), "config_path": config_path})
    config_path.write_text(json.dumps({"hooks": {"post_turn": [f"cat >> {log}"]}}))
    agent.refresh()
    assert agent.hooks == {"post_turn": [f"cat >> {log}"]}
    assert agent.shell.hooks == agent.hooks
    await agent.shell.close()
    agent.session.close()
