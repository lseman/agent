"""Ask the model to keep an interactive user informed; reminders ride on tool results, never on extra requests."""

import json
import time

PROMPT = """
Progress updates: the user is watching. Before your first tool call, say in one sentence what you are about to do.
While working, give a one-sentence update when you find something, change direction, hit a blocker, or start
something slow. Report findings and decisions, not deliberation, and do not narrate every command or repeat yourself.
Put each update in the same response as your next tool call: a response without a tool call ends the task.
A progress_reminder in a tool result comes from Logician, not from the command.
"""
REMINDER = ("The user has not heard from you in a while. If there is something to tell (a finding, a change of plan, "
            "a blocker), say it in one short sentence together with your next tool call. Do not invent progress.")
SILENT_RESPONSES = 5
SILENT_SECONDS = 60
MAX_REMINDERS = 3


class Reminder:
    """Track one task's silence. Reasoning and tool output do not count as telling the user something."""

    def __init__(self, clock=time.monotonic):
        self.clock = clock
        self.sent = 0
        self._restart()

    def _restart(self):
        self.silent, self.since = 0, self.clock()

    def attach(self, transaction):
        """Add a reminder to the last tool result when the model has been silent for too long."""
        message, *results = transaction
        asked = any(call["function"]["name"] == "ask_user" for call in message.get("tool_calls") or ())
        if asked or (message.get("content") or "").strip():
            self.sent = 0
            self._restart()
            return
        self.silent += 1
        if (not results or self.sent >= MAX_REMINDERS
                or (self.silent < SILENT_RESPONSES and self.clock() - self.since < SILENT_SECONDS)):
            return
        # A user message here would look like the latest instruction to compaction and to a resumed transcript.
        result = json.loads(results[-1]["content"])
        results[-1]["content"] = json.dumps({**result, "progress_reminder": REMINDER}, ensure_ascii=False)
        self.sent += 1
        self._restart()
