"""Logician’s pixel owl and terminal welcome banner."""
from __future__ import annotations

from importlib.metadata import PackageNotFoundError
from importlib.metadata import version as installed_version
from itertools import zip_longest
from pathlib import Path

from rich.style import Style
from rich.text import Text

MARK = [
    "█▄         ▄█",
    "█ ▀▄▀▀▀▀▀▄▀ █",
    "█ ▄▀▀▄ ▄▀▀▄ █",
    "█ ▀▄▄▀ ▀▄▄▀ █",
    " ▀▄  ▀█▀  ▄▀ ",
    "   ▀▀▄▄▄▀▀   ",
]
# Columns occupied by the eyes and beak, excluding the outline.
HIGHLIGHTS = {2: (2, 11), 3: (2, 11), 4: (5, 8)}
WIDTH = max(map(len, MARK))
NAME = "Logician"
SLOGAN = "Give the model a reason!"
GAP = "   "  # the columns between the mark and the text beside it


def version() -> str:
    """The installed version, or the one pyproject.toml declares when running from a checkout."""
    try:
        return installed_version(NAME.lower())
    except PackageNotFoundError:
        try:
            for line in (Path(__file__).parents[2] / "pyproject.toml").read_text().splitlines():
                if line.startswith("version"):
                    return line.split('"')[1]
        except OSError:
            pass
        return "dev"


def mark(p: dict[str, str]) -> list[Text]:
    """The owl, a row of the terminal per entry, each padded to WIDTH."""
    rows = [Text(cells.ljust(WIDTH), style=p["muted"]) for cells in MARK]
    for index, (start, end) in HIGHLIGHTS.items():
        rows[index].stylize(p["busy"], start, end)
    return rows


def slogan(p: dict[str, str]) -> Text:
    """The slogan under the name, in the muted tone: the mark beside it is the only place colour is drawn."""
    return Text(SLOGAN, style=Style(color=p["muted"], italic=True))


def indent(drawn: bool = True) -> str:
    """The columns the text beside the mark starts at, so later lines can line up with it."""
    return "  " if not drawn else "  " + " " * WIDTH + GAP


def banner(p: dict[str, str], lines: list[Text], drawn: bool = True) -> list[Text]:
    """Align the owl's ear tips with the name, omitting the owl on narrow terminals."""
    head = Text()
    head.append(NAME, style="bold")
    head.append(f"  v{version()}", style="dim")
    beside = [head, slogan(p), Text(), *lines]
    if not drawn:
        return [Text("  ") + row for row in beside]

    rows = [Text()]
    for owl, detail in zip_longest(mark(p), beside):
        row = Text("  ") + owl if owl is not None else Text("  " + " " * WIDTH)
        if detail and detail.plain:
            row += Text(GAP) + detail
        row.rstrip()
        rows.append(row)
    return rows
