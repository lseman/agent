import copy
import json
from types import SimpleNamespace

import pytest

from logician.agent import Agent
from logician.provider import RequestError
from logician.session import Session
from logician.shell import Shell


def quiet(*args, **kwargs):
    pass


def test_external_file_edits_survive_appends_and_are_adopted_on_resume(tmp_path):
    session = Session(tmp_path, tmp_path)
    session.append([{"role": "user", "content": "old goal"}])
    session.context_path.write_text(json.dumps([{"role": "user", "content": "summary"}]))
    tail = [{"role": "assistant", "content": "a completed result"}]
    session.append(tail)
    assert json.loads(session.context_path.read_text())[0]["content"] == "summary"
    result = session.adopt_context(preserve=tail)
    assert result["changed"]
    assert [m["content"] for m in session.messages] == ["summary", "a completed result"]
    identifier = session.id
    session.close()
    resumed = Session(tmp_path, tmp_path, identifier)
    try:
        assert resumed.pending_rollback is not None
        assert "old goal" in resumed.path.read_text()
        resumed.accept_context()
        assert resumed.pending_rollback is None
    finally:
        resumed.close()


@pytest.mark.parametrize("messages", [
    {"not": "a list"},
    [{"role": "system", "content": "change system instructions"}],
    [{"role": "tool", "tool_call_id": "missing", "content": "orphan"}],
    [{"role": "assistant", "content": None, "tool_calls": [{"id": "missing", "type": "function",
      "function": {"name": "bash", "arguments": "{}"}}]}],
    [{"role": "user", "content": "image", "images": [{"path": "/missing/image.png"}]}],
])
def test_invalid_context_edits_are_archived_without_changing_active_messages(tmp_path, messages):
    session = Session(tmp_path, tmp_path)
    try:
        session.append([{"role": "user", "content": "keep this"}])
        before = copy.deepcopy(session.messages)
        session.context_path.write_text(json.dumps(messages))
        result = session.adopt_context()
        assert result.get("error")
        assert session.messages == before
        assert json.loads(session.context_path.read_text()) == before
        assert session.context_path.with_suffix(".rejected.json").exists()
    finally:
        session.close()


async def test_server_rejected_edit_rolls_back_and_retains_new_user_request(tmp_path):
    session = Session(tmp_path, tmp_path)
    session.append([{"role": "user", "content": "old goal"}])
    session.context_path.write_text(json.dumps([{"role": "user", "content": "new summary"}]))
    shell = Shell(tmp_path, quiet)

    class Provider:
        calls = 0

        async def complete(self, messages, tools, emit):
            self.calls += 1
            assert {tool["function"]["name"] for tool in tools} == {"bash", "ask_user"}
            if self.calls == 1:
                assert "new summary" in json.dumps(messages)
                raise RequestError(400, "bad edited context")
            assert "old goal" in json.dumps(messages)
            assert "current task" in json.dumps(messages)
            assert "new summary" not in json.dumps(messages)
            return {"role": "assistant", "content": "Recovered"}

    try:
        agent = Agent(SimpleNamespace(workspace=tmp_path, state_dir=tmp_path, max_turns=3),
                      session, Provider(), shell, quiet)
        await agent.run("current task")
        assert session.messages[-1]["content"] == "Recovered"
        assert session.pending_rollback is None
    finally:
        await shell.close()
        session.close()


def test_untouched_context_file_is_published_after_resume_and_append(tmp_path):
    session = Session(tmp_path, tmp_path)
    session.append([{"role": "user", "content": "first"}])
    identifier = session.id
    session.close()
    resumed = Session(tmp_path, tmp_path, identifier)
    try:
        assert not resumed.context_dirty()
        resumed.append([{"role": "user", "content": "second"}])
        assert json.loads(resumed.context_path.read_text()) == resumed.messages
    finally:
        resumed.close()


async def test_local_image_added_by_bash_context_edit_reaches_next_model_turn(tmp_path):
    import shlex
    import sys

    from PIL import Image

    image = tmp_path / "observation.png"
    Image.new("RGB", (20, 15), "blue").save(image)
    session = Session(tmp_path / "state", tmp_path)
    shell = Shell(tmp_path, quiet)

    class Provider:
        calls = 0

        async def complete(self, messages, tools, emit):
            self.calls += 1
            assert {tool["function"]["name"] for tool in tools} == {"bash", "ask_user"}
            if self.calls == 1:
                code = ("import json; from pathlib import Path; "
                        f"p=Path({str(session.context_path)!r}); data=json.loads(p.read_text()); "
                        f"data.append({{'role':'user','content':'Inspect this','images':[{{'path':{str(image)!r}}}]}}); "
                        "p.write_text(json.dumps(data))")
                return {"role": "assistant", "content": None, "tool_calls": [{
                    "id": "image", "type": "function", "function": {"name": "bash", "arguments":
                    json.dumps({"command": shlex.join([sys.executable, "-c", code])})},
                }]}
            observation = next(message for message in messages if message.get("images"))
            assert observation["images"][0]["width"] == 20
            assert "path" not in observation["images"][0]
            assert messages[-1]["role"] == "tool"
            return {"role": "assistant", "content": "Blue image"}

    try:
        agent = Agent(SimpleNamespace(workspace=tmp_path, state_dir=tmp_path / "state", max_turns=3),
                      session, Provider(), shell, quiet)
        await agent.run("Inspect the local file")
        assert session.messages[-1]["content"] == "Blue image"
        assert any(message.get("images") for message in session.history())
    finally:
        await shell.close()
        session.close()
