import json

import pytest
from test_runtime import ScriptedProvider, make_agent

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


def test_normalize_legacy_form():
    questions = normalize({"question": "Push now?", "choices": ["yes", "no"]})
    assert [item["id"] for item in questions] == ["answer"]
    assert [choice["value"] for choice in questions[0]["choices"]] == ["yes", "no"]
    assert questions[0]["choices"][0]["label"] == "yes"


@pytest.mark.parametrize("arguments, message", [
    ("not a dict", "must be an object"),
    ({}, "Provide questions"),
    ({"question": "Only one choice"}, "needs 2 to"),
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


def test_agent_registers_ask_tool(tmp_path, monkeypatch):
    seen = {}

    class RecordingProvider(ScriptedProvider):
        async def complete(self, messages, tools, emit):
            seen["tools"] = [tool["function"]["name"] for tool in tools]
            return {"role": "assistant", "content": "done"}

    agent = make_agent(tmp_path, RecordingProvider())
    import asyncio
    asyncio.run(agent.run("Say hello"))
    assert seen["tools"] == ["bash", "ask_user"]
