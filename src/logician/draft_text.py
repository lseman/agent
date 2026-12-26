"""Text editing rules for the composer, independent of the terminal buffer."""

import re

PASTE_MARKER = re.compile(r"\[Paste \d+: \d+ lines, \d+ chars\]")
QUEUE_PREFIX = "/queue "


def toggle_queue(text: str, cursor: int) -> tuple[str, int] | None:
    """Keep the cursor anchored to the draft when adding or removing /queue."""
    stripped = text.lstrip()
    if stripped.startswith(QUEUE_PREFIX):
        start = len(text) - len(stripped)
        end = start + len(QUEUE_PREFIX)
        return text[:start] + text[end:], cursor - min(max(cursor - start, 0), len(QUEUE_PREFIX))
    if stripped.startswith(("/", "!")):
        return None
    return QUEUE_PREFIX + text, cursor + len(QUEUE_PREFIX)


class DraftPastes:
    """Keep large pastes outside the editable text until submission or editing."""

    def __init__(self):
        self._contents: dict[str, str] = {}
        self._counter = 0

    def collapse(self, text: str) -> str:
        if len(text) <= 1000 and text.count("\n") < 10:
            return text
        self._counter += 1
        marker = f"[Paste {self._counter}: {len(text.splitlines())} lines, {len(text)} chars]"
        self._contents[marker] = text
        return marker

    def expand(self, text: str) -> str:
        # Only interpret markers in the draft itself, never in pasted content.
        return PASTE_MARKER.sub(lambda m: self._contents.get(m[0], m[0]), text)

    def clear(self) -> None:
        # Keep IDs unique across drafts so stale markers cannot resolve to new text.
        self._contents.clear()
