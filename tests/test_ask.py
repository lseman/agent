import json

import pytest
from test_runtime import ScriptedProvider, make_agent, tool_call

from logician.ask import AskUser, normalize


def ask_call(arguments):
    return {
        "role": "assistant", "content": None, "tool_calls": [{
            "id": "call_ask", "type": "function", "function": {
                "name": "ask_user", "arguments": json.dumps(arguments),
            },
        }],
    }


QUESTIONS = {"questions": [{
    "id": "scope", "header": "Scope", "question": "How broad should this change be?",
    "choices": [
        {"value": "focused", "label": "Focused fix", "description": "Smallest safe change."},
        {"value": "redesign", "label": "Full redesign"},
    ],
}]}


def test_normalize_questions_form():
    questions = normalize(QUESTIONS)
    assert questions == [{"id": "scope", "header": "Scope", "question": "How broad should this change be?",
                          "choices": [{"value": "focused", "label": "Focused fix",
                                       "description": "Smallest safe change."},
                                      {"value": "redesign", "label": "Full redesign", "description": ""}]}]


def test_normalize_rejects_legacy_single_question_form():
    with pytest.raises(ValueError, match="accepts only a questions key"):
        normalize({"question": "Push now?", "choices": ["yes", "no"]})


@pytest.mark.parametrize("arguments, message", [
    ("not a dict", "accepts only a questions key"),
    ({}, "accepts only a questions key"),
    ({"questions": [{"question": "Q?", "choices": ["a"]}]}, "needs 2 to"),
    ({"questions": []}, "list of 1 to"),
    ({"questions": [{"question": "Q?", "choices": ["a", "a"]}]}, "duplicate choice values"),
    ({"questions": [{"question": "Q?", "choices": ["a", "b"], "id": "one"},
                    {"question": "Q2?", "choices": ["a", "b"], "id": "one"}]}, "duplicate question id"),
    ({"questions": [{"choices": ["a", "b"]}]}, "needs nonempty question text"),
    ({"questions": QUESTIONS["questions"], "question": "legacy"}, "accepts only a questions key"),
])
def test_normalize_rejects_bad_arguments(arguments, message):
    with pytest.raises(ValueError, match=message):
        normalize(arguments)


async def test_ask_without_handler_reports_error():
    with pytest.raises(ValueError, match="interactive terminal"):
        await AskUser().ask(QUESTIONS)


async def test_ask_returns_answers_and_dismissal():
    ask = AskUser()
    seen = []

    async def handler(questions):
        seen.append(questions)
        return {"scope": "focused"}

    ask.handler = handler
    assert await ask.ask(QUESTIONS) == {"answers": {"scope": "focused"}}
    assert seen[0][0]["id"] == "scope"
    ask.handler = lambda questions: _none()
    assert await ask.ask(QUESTIONS) == {"answers": "__dismissed__"}


async def _none():
    return None


async def test_agent_dispatches_ask_user_tool(tmp_path):
    provider = ScriptedProvider(
        ask_call(QUESTIONS),
        {"role": "assistant", "content": "Proceeding with the focused fix."},
    )
    agent = make_agent(tmp_path, provider)
    answers = {}

    async def handler(questions):
        answers.update({item["id"]: item["choices"][0]["value"] for item in questions})
        return {"scope": "focused"}

    agent.ask.handler = handler
    await agent.run("Refactor the module")
    assert answers == {"scope": "focused"}
    result = json.loads(provider.requests[1][-1]["content"])
    assert result == {"answers": {"scope": "focused"}}
    assert agent.session.messages[-3]["tool_calls"][0]["function"]["name"] == "ask_user"
    await agent.shell.close()


async def test_agent_reports_ask_user_validation_error(tmp_path):
    provider = ScriptedProvider(
        ask_call({"questions": "nope"}),
        {"role": "assistant", "content": "Corrected the questionnaire."},
    )
    agent = make_agent(tmp_path, provider)
    await agent.run("Ask me something")
    result = json.loads(provider.requests[1][-1]["content"])
    assert "list of 1 to" in result["error"]
    await agent.shell.close()


async def test_agent_registers_ask_tool(tmp_path):
    seen = {}

    class RecordingProvider(ScriptedProvider):
        async def complete(self, messages, tools, emit):
            seen["tools"] = [tool["function"]["name"] for tool in tools]
            return {"role": "assistant", "content": "done"}

    agent = make_agent(tmp_path, RecordingProvider())
    await agent.run("Say hello")
    assert seen["tools"] == ["bash"]

    async def dismiss(questions):
        return None

    agent.ask.handler = dismiss
    await agent.run("Say hello again")
    assert seen["tools"] == ["bash", "ask_user"]
    agent.ask.handler = None
    await agent.run("Say goodbye")
    assert seen["tools"] == ["bash"]
    await agent.shell.close()


@pytest.mark.parametrize("answer", [{"scope": "focused"}, None, "invalid"])
async def test_ask_user_stops_batch(tmp_path, answer):
    batch = ask_call(QUESTIONS)
    if answer == "invalid":
        batch["tool_calls"][0]["function"]["arguments"] = "{"
    batch["tool_calls"].extend(tool_call("touch skipped")["tool_calls"])
    batch["tool_calls"].append(dict(ask_call(QUESTIONS)["tool_calls"][0], id="another"))
    provider = ScriptedProvider(batch, tool_call("touch fresh"), {"role": "assistant", "content": "Done"})
    agent = make_agent(tmp_path, provider)
    seen = []

    async def handler(questions):
        seen.append(questions)
        return answer

    agent.ask.handler = handler
    try:
        await agent.run("Choose scope")
        results = provider.requests[1][-3:]
        assert [r["tool_call_id"] for r in results] == ["call_ask", "call_1", "another"]
        assert all("Skipped after ask_user" in json.loads(r["content"])["error"] for r in results[1:])
        assert len(seen) == (0 if answer == "invalid" else 1)
        assert not (tmp_path / "skipped").exists()
        assert (tmp_path / "fresh").exists()
    finally:
        await agent.shell.close()
        agent.session.close()
