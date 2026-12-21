"""Compact file edit labels and numbered previews of saved unified diffs."""

import re

from prompt_toolkit.utils import get_cwidth
from rich.text import Text


def edit_label(change, width):
    label = Text()
    label.append("• ", style="dim")
    label.append(change["kind"].capitalize(), style="bold")
    label.append(" " + "".join(c for c in change["path"] if c.isprintable()))
    if "added" in change:
        label.append(" (")
        label.append(f"+{change['added']}", style="green")
        label.append(f" -{change['removed']}", style="red")
        label.append(")")
    elif change.get("binary"):
        label.append(" (binary)", style="dim")
    label.truncate(width, overflow="ellipsis")
    return label


def diff_preview(diff, width, *, limit=8):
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
    gutter = max((len(row[0]) for row in rows), default=1)
    visible = rows if limit is None else rows[:limit]
    result = Text()
    for index, (number, marker, content, style) in enumerate(visible):
        if index:
            result.append("\n")
        row = Text(f"  {number:>{gutter}} ")
        row.append(marker)
        row.append(content.expandtabs(4))
        row.truncate(width, overflow="ellipsis")
        row.append(" " * max(0, width - get_cwidth(row.plain)))
        row.stylize(style)
        result.append_text(row)
    if limit is not None and len(rows) > limit:
        result.append(f"\n    … {len(rows) - limit} more lines", style="dim")
    return result
