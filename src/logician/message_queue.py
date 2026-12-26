"""Delivery rules for input submitted while the interactive agent is busy."""

from collections import deque
from dataclasses import dataclass
from itertools import islice

from .commands import QUEUED
from .draft_text import QUEUE_PREFIX
from .images import MAX_BATCH_IMAGES


@dataclass(frozen=True, slots=True)
class PendingMessage:
    text: str
    images: list[dict]
    steering: bool
    follow_up: bool

    @property
    def draft(self) -> str:
        return (QUEUE_PREFIX if self.follow_up else "") + self.text


class MessageQueue:
    def __init__(self):
        self._items: deque[PendingMessage] = deque()
        self.running = False
        self.steer_requested = False

    def __len__(self):
        return len(self._items)

    def preview(self):
        return islice(self._items, 3)

    def _can_steer(self) -> bool:
        return self.running and all(item.steering for item in self._items)

    def delivery(self, busy: bool) -> str:
        if self._can_steer():
            return "Steer"
        return "Queue" if self or busy else "Send"

    def submit(self, text: str, images: list[dict]) -> None:
        """Transfer draft images only to prompts. Commands leave them in place."""
        follow_up = text.startswith(QUEUE_PREFIX)
        if follow_up:
            text = text.removeprefix(QUEUE_PREFIX).strip()
        head = text.partition(" ")[0]
        prompt = not text.startswith("!") and head != "/compact" and head not in QUEUED
        attached = images.copy() if prompt else []
        if prompt:
            images.clear()
        steering = prompt and not follow_up and self._can_steer()
        self._items.append(PendingMessage(text, attached, steering, follow_up))

    def can_interrupt(self, item: PendingMessage) -> bool:
        return (self.running and not self.steer_requested and bool(self._items)
                and self._items[0] is item and not item.text.startswith("!")
                and (not item.text.startswith("/") or item.text.startswith("/skill ")))

    def next_message(self) -> PendingMessage:
        return self._items.popleft()

    def consume_steering(self, journal):
        """Acknowledge after journaling and before display, so UI errors never cause replays."""
        while self._items and self._items[0].steering:
            journal(self._items[0])
            yield self._items.popleft()

    def take_back(self, images: list[dict]) -> str | None:
        if not self._items:
            return None
        item = self._items[-1]
        if len(images) + len(item.images) > MAX_BATCH_IMAGES:
            raise ValueError("Clear draft images with Alt+Backspace before taking this message back.")
        self._items.pop()
        images.extend(item.images)
        return item.draft
