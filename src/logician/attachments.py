"""Draft image attachments shared by clipboard, file drops, and pending messages."""

import shlex
from pathlib import Path

from rich.text import Text

from .images import MAX_BATCH_IMAGES, ImageStore


class Attachments:
    def __init__(self, state_dir, display):
        self.store = ImageStore(state_dir)
        self.display = display
        self.items: list[dict] = []
        self.display.pending_images = 0

    def changed(self):
        self.display.pending_images = len(self.items)
        self.display.screen.invalidate()

    def _check_capacity(self, count):
        if len(self.items) + count > MAX_BATCH_IMAGES:
            raise ValueError("Attach at most four images to a message")

    def _attach(self, loaded):
        self._check_capacity(len(loaded))
        self.items.extend(loaded)
        self.changed()
        names = ", ".join(item["name"] for item in self.items)
        self.display.console.print(Text("Images for this message: " + names, style=self.display.styles["tool"]))

    async def paste(self, read_clipboard):
        try:
            self._check_capacity(1)
            self._attach([await read_clipboard(self.store)])
        except (ValueError, OSError) as error:
            self.display.console.print(Text(str(error), style="red"))

    def drop(self, text, workspace):
        if "\n" in text or len(text) > 8192:
            return False
        try:
            paths = shlex.split(text)
        except ValueError:
            return False  # Ordinary prose can contain unmatched quotes.
        try:
            if not paths or not all(Path(path).suffix.lower() in {".png", ".jpg", ".jpeg", ".gif", ".webp"}
                                    and (workspace / Path(path).expanduser()).is_file() for path in paths):
                return False
            self._check_capacity(len(paths))
            self._attach([self.store.add_file(path, workspace) for path in paths])
        except (ValueError, OSError) as error:
            self.display.console.print(Text(str(error), style="red"))
            return False
        return True

    def remove(self):
        if self.items:
            self.items.pop()
            self.changed()

    def clear(self):
        self.items.clear()
        self.changed()
