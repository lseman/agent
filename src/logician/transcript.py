"""Retain transcript text and match command completions without rendering the history."""

from collections import deque
from typing import NotRequired, TypedDict

TRANSCRIPT_LIMIT = 1_000_000


class Command(TypedDict):
    id: str | None
    panel: str
    label: str
    detail: str
    preview: str
    result: dict | None
    expanded: NotRequired[bool]
    file_expanded: NotRequired[dict[str, bool]]
    diff_cache: NotRequired[dict[str, str]]


class Block(TypedDict):
    kind: str
    text: str
    size: NotRequired[int]
    full: NotRequired[str | None]
    commands: NotRequired[deque[Command]]
    expanded: NotRequired[bool]
    agent: NotRequired[str]
    image: NotRequired[object]
    open_image: NotRequired[object]
    renderable: NotRequired[object]
    full_renderable: NotRequired[object]


def _cost(command: Command) -> int:
    return 1 + sum(len(command[key]) for key in ("panel", "label", "detail", "preview"))


class Transcript:
    def __init__(self, limit: int = TRANSCRIPT_LIMIT):
        self.limit = limit
        self.blocks: deque[Block] = deque()
        self.characters = 0
        self._pending: dict[int, tuple[Block, Command]] = {}
        self._calls: dict[str, dict[int, None]] = {}

    def clear(self):
        self.blocks.clear()
        self.characters = 0
        self._pending.clear()
        self._calls.clear()

    def _forget(self, item: Command):
        if self._pending.pop(id(item), None) and (key := item["id"]) is not None:
            calls = self._calls[key]
            del calls[id(item)]
            if not calls:
                del self._calls[key]

    def _trim(self):
        while self.characters > self.limit and self.blocks:
            block = self.blocks[0]
            if "commands" in block and len(block["commands"]) > 1:
                item = block["commands"].popleft()
                self._forget(item)
                removed = _cost(item)
                block["size"] -= removed
                self.characters -= removed
            elif len(self.blocks) > 1:
                self.characters -= self.blocks.popleft()["size"]
                for item in block.get("commands", ()):
                    self._forget(item)
            else:
                break  # Preserve the newest entry even if its metadata exceeds the limit.

    def _measure(self, block: Block):
        for key in ("text", "full"):
            if block.get(key):
                block[key] = block[key][-self.limit:]
        size = max(len(block["text"]), len(block.get("full") or ""))
        self.characters += size - block.get("size", 0)
        block["size"] = size

    def append(self, block: Block):
        self._measure(block)
        self.blocks.append(block)
        self._trim()

    def recolor(self, encode):
        for block in self.blocks:
            if "renderable" in block:
                full = block["full_renderable"]
                block["text"] = encode(block["renderable"])
                block["full"] = encode(full) if full is not None else None
                self._measure(block)
        self._trim()

    def begin(self, call_id: str | None, panel: str, label: str):
        if not self.blocks or "commands" not in self.blocks[-1]:
            self.blocks.append(Block(kind="tool", text="", commands=deque(), size=0))
        block = self.blocks[-1]
        item = Command(id=call_id, panel=panel[-4096:], label=label[:4096], detail="", preview="", result=None)
        block["commands"].append(item)
        self._pending[id(item)] = block, item
        if call_id is not None:
            self._calls.setdefault(call_id, {})[id(item)] = None
        size = _cost(item)
        block["size"] += size
        self.characters += size
        self._trim()

    def finish(self, call_id: str | None, result: dict, preview: str, detail: str) -> bool:
        matches = self._pending if call_id is None else self._calls.get(call_id)
        if not matches:
            return False
        block, item = self._pending[next(reversed(matches))]
        self._forget(item)
        # Output already lives in the encoded preview and detail.
        item["result"] = {key: result[key] for key in (
            "background", "state", "error", "is_error", "timed_out", "exit_code",
            "file_changes", "file_changes_unavailable",
        ) if key in result}
        item["preview"] = preview[-3000:]
        available = max(0, self.limit - _cost(item))
        item["detail"] = detail[-available:] if available else ""
        added = len(item["preview"]) + len(item["detail"])
        block["size"] += added
        self.characters += added
        self._trim()
        return True
