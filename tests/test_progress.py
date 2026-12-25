"""Interactive tasks get progress instructions and a few reminders; headless requests are unchanged."""

import json

import pytest

from logician import progress
from logician.agent import Agent
from logician.config import Config
from logician.context import partition
from logician.session import Session


def reply(text=None, *names):
    message = {"role": "assistant", "content": text}
    if names:
        message["tool_calls"] = [{"id": str(i), "type": "function", "function": {
            "name": name, "arguments": '{"command": "true"}'}} for i, name in enumerate(names)]
    return message


class Clock:
    now = 0

    def __call__(self):
        return self.now


def step(reminder, message):
    transaction = [message, *({"role": "tool", "tool_call_id": call["id"], "content": '{"exit_code": 0}'}
                              for call in message.get("tool_calls", ()))]
    reminder.attach(transaction)
    return ["progress_reminder" in json.loads(item["content"]) for item in transaction[1:]]


def test_reminds_after_five_silent_responses_and_stops_after_three_reminders():
    reminder = progress.Reminder(Clock())
    sent = [step(reminder, reply(None, "bash"))[0] for _ in range(30)]
    assert [i for i, value in enumerate(sent, 1) if value] == [5, 10, 15]
    step(reminder, reply("Found it.", "bash"))
    assert [step(reminder, reply("  ", "bash"))[0] for _ in range(5)] == [False] * 4 + [True]


def test_reminds_after_a_minute_on_the_last_result_only():
    clock = Clock()
    reminder = progress.Reminder(clock)
    assert step(reminder, reply(None, "bash")) == [False]
    clock.now = 60
    assert step(reminder, reply(None, "bash", "bash")) == [False, True]
    clock.now = 119
    assert step(reminder, reply(None, "bash")) == [False]


@pytest.mark.parametrize("message", [reply("Checking the parser.", "bash"), reply(None, "ask_user")])
def test_text_and_questions_count_as_contact(message):
    clock = Clock()
    reminder = progress.Reminder(clock)
    clock.now = 500
    assert step(reminder, message) == [False]
    assert step(reminder, reply(None, "bash")) == [False]


@pytest.mark.parametrize(("interactive", "enabled"), [(True, True), (True, False), (False, True)])
async def test_only_enabled_interactive_tasks_are_asked_for_updates(tmp_path, interactive, enabled):
    requests, shown = [], []

    class Provider:
        async def complete(self, messages, tools, emit):
            requests.append(json.loads(json.dumps(messages)))
            return reply(None, "bash") if len(requests) <= 6 else reply("Done")

    class Shell:
        async def execute(self, arguments):
            return {"exit_code": 0, "output": ""}

        async def close(self):
            pass

    config = Config("test", "http://local/v1", "local", tmp_path, tmp_path / "state",
                    checkpoints=False, progress_updates=enabled)
    session = Session(config.state_dir, tmp_path)
    agent = Agent(config, session, Provider(), Shell(),
                  lambda event, **data: shown.append(data["result"]) if event == "tool_result" else None)
    agent.ask.handler = (lambda questions: None) if interactive else None
    try:
        await agent.run("the real request")
        active = interactive and enabled
        assert (progress.PROMPT in requests[0][0]["content"]) is active
        results = [json.loads(m["content"]) for m in session.messages if m["role"] == "tool"]
        assert ["progress_reminder" in result for result in results] == [False] * 4 + [active, False]
        assert len(requests) == 7 and not any("progress_reminder" in result for result in shown)
        # Compaction still protects the user's own request.
        assert [m["content"] for m in session.messages if m["role"] == "user"] == ["the real request"]
        _, keep = partition(session.groups, 4, minimal=True)
        assert session.groups[0]["id"] in keep
    finally:
        session.close()
