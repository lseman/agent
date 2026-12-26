import json
from unittest.mock import AsyncMock, Mock

from logician.tool_executor import execute_tools, reviewed_bash


async def test_bad_arguments_preserve_call_order_and_next_result():
    calls = [{"id": key, "function": {"name": "bash", "arguments": args}}
             for key, args in [("bad", "{"), ("ok", '{"command":"ls"}')]]
    bash = AsyncMock(return_value={"exit_code": 0})
    messages = await execute_tools(calls, emit=Mock(), reader=None, bash=bash, ask=AsyncMock())
    bash.assert_awaited_once_with({"command": "ls"})
    assert [message["tool_call_id"] for message in messages] == ["bad", "ok"]
    assert "error" in json.loads(messages[0]["content"])
    assert json.loads(messages[1]["content"]) == {"exit_code": 0}


async def test_path_discovery_failure_does_not_skip_or_repeat_execution(tmp_path):
    review = Mock(available=True)
    review.command_paths.side_effect = OSError("missing directory")
    execute = AsyncMock(return_value={"exit_code": 0})
    arguments = {"command": "ls"}
    result = await reviewed_bash(arguments, execute=execute, review=review, directory=tmp_path)
    execute.assert_awaited_once_with(arguments)
    assert result == {"exit_code": 0, "file_changes_unavailable": True}
