"""Compact file edit labels and numbered previews of saved unified diffs."""

import re
from collections import OrderedDict
from functools import lru_cache
from pathlib import Path

from prompt_toolkit.utils import get_cwidth
from rich.cells import cell_len, chop_cells
from rich.text import Text

from .themes import is_light, palette, resolve, rich_styles


def edit_label(change, width, styles=None):
    styles = styles or {"success": "green", "muted": "dim"}
    label = Text()
    label.append("• ", style=styles["muted"])
    label.append(change["kind"].capitalize(), style="bold")
    label.append(" " + "".join(c for c in change["path"] if c.isprintable()))
    if "added" in change:
        label.append(" (")
        label.append(f"+{change['added']}", style=styles["success"])
        label.append(f" -{change['removed']}", style="red")
        label.append(")")
    elif change.get("binary"):
        label.append(" (binary)", style=styles["muted"])
    label.truncate(width, overflow="ellipsis")
    return label


def _diff_rows(diff):
    """Use old line numbers for removals and new line numbers for other rows."""
    rows = []
    old = new = 0
    in_hunk = False
    for line in diff.splitlines():
        hunk = re.match(r"^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@", line)
        if hunk:
            if rows:
                rows.append(("", "", "…", "dim"))
            old, new = map(int, hunk.groups())
            in_hunk = True
            continue
        if not in_hunk:
            if line.startswith(("--- ", "+++ ")):
                continue
            rows.append(("", "", line, "dim"))
            continue
        marker, content = line[:1], line[1:]
        if marker == "+":
            rows.append((str(new), "+", content, "#b7e4c7 on #203c2b"))
            new += 1
        elif marker == "-":
            rows.append((str(old), "-", content, "#f2b8bd on #49272b"))
            old += 1
        elif marker == " ":
            rows.append((str(new), " ", content, ""))
            old += 1
            new += 1
        else:
            rows.append(("", "", line, "dim"))
    return rows


COMPACT_LINES = 8


def diff_preview(diff, width, *, limit=COMPACT_LINES, theme="dark"):
    """Prioritize changes in compact previews; expand context and wrap full lines."""
    return _render(diff, width, limit=limit, theme=theme)[0]


def _render(diff, width, *, limit, theme):
    rows = _diff_rows(diff)
    width = max(1, width)
    gutter = max((len(row[0]) for row in rows), default=1)
    changes = [row for row in rows if row[1] in {"+", "-"}]
    candidates = changes or rows
    compact = candidates[:COMPACT_LINES if limit is None else limit]
    visible = rows if limit is None else compact
    has_details = len(compact) < len(rows)
    light = is_light(theme)
    colors = {"+": "#14532d on #dcfce7" if light else "#b7e4c7 on #203c2b",
              "-": "#881337 on #ffe4e6" if light else "#f2b8bd on #49272b"}
    muted = palette(theme)["muted"]
    result = Text()
    for number, marker, content, style in visible:
        prefix = f"  {number:>{gutter}} {marker}"
        content = content.expandtabs(4)
        available = width - get_cwidth(prefix)
        if not has_details and available >= 2 and cell_len(content) > available:
            has_details = True
        if limit is None and available >= 2:
            segments = chop_cells(content, available) or [""]
        else:
            segments = [content]
        for index, segment in enumerate(segments):
            if result:
                result.append("\n")
            row = Text(prefix if index == 0 else " " * get_cwidth(prefix))
            row.append(segment)
            row.truncate(width, overflow="ellipsis")
            row.append(" " * max(0, width - get_cwidth(row.plain)))
            row.stylize(colors.get(marker, muted if style == "dim" else style))
            result.append_text(row)
    if limit is not None:
        hidden = len(candidates) - len(visible)
        context = sum(row[1] == " " for row in rows) if changes else 0
        notices = []
        if hidden:
            notices.append(f"{hidden} more lines")
        if context:
            notices.append(f"{context} context lines hidden")
        if notices:
            result.append("\n    … " + " · ".join(notices), style=muted)
    return result, has_details


def _read_diff(path):
    try:
        with Path(path).open("rb") as stream:
            raw = stream.read(65537)
    except OSError:
        return "Saved diff is unavailable; use /diff."
    text = raw[:65536].decode(errors="replace")
    if len(raw) > 65536:
        text += "\n… Preview truncated; full diff: " + str(path)
    return text


class DiffPreviews:
    """Cache immutable saved diffs per screen. Mouse callbacks stay with the current command."""

    def __init__(self, limit=1_000_000):
        self._source = lru_cache(maxsize=32)(_read_diff)
        self._limit = limit
        self._size = 0
        self._rendered = OrderedDict()

    def clear(self):
        self._source.cache_clear()
        self._rendered.clear()
        self._size = 0

    def render(self, change, width, theme, expanded, encode):
        theme = resolve(theme)
        # Review writes content-addressed files. Identical diffs may have different labels.
        key = (change["diff_path"], change["path"], change["kind"], change.get("added"),
               change.get("removed"), change.get("binary"), width, theme, expanded)
        if key in self._rendered:
            self._rendered.move_to_end(key)
            return self._rendered[key]
        preview, details = _render(self._source(change["diff_path"]), width,
                                   limit=None if expanded else COMPACT_LINES, theme=theme)
        styles = rich_styles(theme)
        action = "    − Hide details" if expanded else "    + Show details"
        parts = (encode(edit_label(change, width, styles)), encode(preview),
                 encode(Text(action, style=styles["muted"])) if details else "")
        size = sum(map(len, parts))
        if size <= self._limit:
            while self._size + size > self._limit:
                _, removed = self._rendered.popitem(last=False)
                self._size -= sum(map(len, removed))
            self._rendered[key] = parts
            self._size += size
        return parts
