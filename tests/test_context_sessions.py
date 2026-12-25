import json
import shlex
import sys
from types import SimpleNamespace

from logician.agent import Agent
from logician.session import Session, records
from logician.shell import Shell


def quiet(*args, **kwargs):
    pass


def test_context_groups_preserve_pairs_and_original_journal_across_fork(tmp_path):
    session = Session(tmp_path, tmp_path)
    try:
        session.append([{"role": "user", "content": "original goal"}])
        session.append([
            {"role": "assistant", "content": None, "tool_calls": [{"id": "one", "type": "function",
             "function": {"name": "bash", "arguments": "{}"}}]},
            {"role": "tool", "tool_call_id": "one", "content": "result"},
        ])
        paired = session.groups[-1]["id"]
        session.append([{"role": "user", "content": "new request"}])
        session.set_context([group for group in session.groups if group["id"] != paired])
        assert not any(message["role"] == "tool" for message in session.messages)
        assert "tool_call_id" in session.path.read_text()
        old_id = session.id
        session.rename("Parser work")
        session.compact("Preserve the parser goal")
        branch = session.fork("Alternative parser")
        try:
            assert branch.messages == session.messages
            assert branch.name == "Alternative parser"
            assert "original goal" in branch.path.read_text()
            assert any(r.get("parent_session") == old_id for r in records(branch.path))
        finally:
            branch.close()
        found = Session.list(tmp_path, tmp_path, "original goal")
        assert {row["name"] for row in found} == {"Parser work", "Alternative parser"}
        expected = session.messages
        session.close()
        session = Session(tmp_path, tmp_path, old_id)
        assert session.messages == expected
        assert session.name == "Parser work"
    finally:
        session.close()


async def test_model_edits_context_file_and_retains_current_tool_receipt(tmp_path):
    session = Session(tmp_path, tmp_path)
    shell = Shell(tmp_path, quiet)
    session.append([{"role": "user", "content": "old material"}])
    session.append([{"role": "assistant", "content": "old response"}])

    class Provider:
        calls = 0

        async def complete(self, messages, tools, emit):
            self.calls += 1
            if self.calls == 1:
                code = ("import json; from pathlib import Path; "
                        f"Path({str(session.context_path)!r}).write_text(json.dumps(["
                        "{'role':'user','content':'The original goal remains: current task.'}]))")
                command = shlex.join([sys.executable, "-c", code])
                return {"role": "assistant", "content": None, "tool_calls": [{
                    "id": "summarize", "type": "function", "function": {"name": "bash", "arguments":
                    json.dumps({"command": command})},
                }]}
            assert "old material" not in json.dumps(messages)
            assert "current task" in json.dumps(messages)
            assert "original goal" in messages[1]["content"]
            assert messages[-1]["role"] == "tool"
            assert messages[-2]["tool_calls"][0]["id"] == messages[-1]["tool_call_id"]
            return {"role": "assistant", "content": "Done"}

    try:
        agent = Agent(SimpleNamespace(workspace=tmp_path, max_turns=3), session, Provider(), shell, quiet)
        await agent.run("current task")
        assert "old material" in session.path.read_text()
    finally:
        await shell.close()
        session.close()


def test_editable_context_reordering_preserves_group_identifiers(tmp_path):
    session = Session(tmp_path, tmp_path)
    try:
        session.append([{"role": "user", "content": "first"}])
        session.append([{"role": "user", "content": "second"}])
        identifiers = [group["id"] for group in session.groups]
        session.context_path.write_text(json.dumps(list(reversed(session.messages))))
        assert session.adopt_context()["changed"]
        assert [group["id"] for group in session.groups] == list(reversed(identifiers))
    finally:
        session.close()


def test_records_filters_workspace_before_decoding_body(tmp_path):
    path = tmp_path / "session.jsonl"
    path.write_bytes(b'{"workspace":"/other"}\ninvalid\n')
    assert records(path, workspace=tmp_path) == []
    path.write_bytes(b'{"workspace":"/other"}\n{"partial":')
    assert records(path) == [{"workspace": "/other"}]


def test_replay_preserves_group_ids_and_message_snapshots(tmp_path):
    path = tmp_path / "sessions" / "test.jsonl"
    path.parent.mkdir()
    message = {"role": "user", "content": "current"}
    rows = [
        {"type": "session", "workspace": str(tmp_path)},
        {"type": "context", "groups": [{"id": 40, "messages": [message]}]},
        {"type": "reset", "group_id": 2, "messages": [message]},
        {"type": "messages", "messages": [message]},
    ]
    path.write_text("".join(json.dumps(row) + "\n" for row in rows))
    session = Session(tmp_path, tmp_path, path.stem)
    try:
        before = session.messages
        session.append([{"role": "assistant", "content": "next"}])
        assert before == [message, message]
        assert len(session.messages) == 3
        assert [group["id"] for group in session.groups] == [2, 41, 42]
    finally:
        session.close()
