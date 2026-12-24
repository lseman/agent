"""Logician’s pixel owl and terminal welcome banner."""
from __future__ import annotations

from importlib.metadata import PackageNotFoundError
from importlib.metadata import version as installed_version
from itertools import zip_longest
from pathlib import Path

from rich.style import Style
from rich.text import Text

# Two pixel rows per terminal row, matching site/owl-touch.png.
# Spaces leave the terminal background visible outside the silhouette.
_PIXELS = (
    "###          ###",
    "#.###      ###.#",
    "#...########...#",
    "#..............#",
    "#.####....####.#",
    "#.#ooo#..#ooo#.#",
    "#.#o..#..#..o#.#",
    "#.#o..#..#..o#.#",
    "#.#ooo#..#ooo#.#",
    "#..####..####..#",
    "###...oooo...###",
    "  #....oo....#  ",
    "  ###......###  ",
    "    ########    ",
)
_COLORS = {"#": "#fcfaf4", ".": "#22211f", "o": "#ff893e", " ": None}


def _pixel_pair(top: str, bottom: str) -> tuple[str, Style]:
    # Keep the silhouette and pupils legible when the terminal strips colour.
    if top in " .":
        if bottom in " .":
            return " ", Style(bgcolor=_COLORS[top])
        return "▄", Style(color=_COLORS[bottom], bgcolor=_COLORS[top])
    if top == bottom:
        return "█", Style(color=_COLORS[top])
    return "▀", Style(color=_COLORS[top], bgcolor=_COLORS[bottom])


_CELLS = [
    [_pixel_pair(a, b) for a, b in zip(upper, lower, strict=True)]
    for upper, lower in zip(_PIXELS[::2], _PIXELS[1::2], strict=True)
]
MARK = ["".join(char for char, _ in row) for row in _CELLS]
WIDTH = len(MARK[0])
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


def mark() -> list[Text]:
    """Draw the owl in its brand colours, leaving the surrounding cells transparent."""
    return [Text.assemble(*row) for row in _CELLS]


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
    for owl, detail in zip_longest(mark(), beside):
        row = Text("  ") + owl if owl is not None else Text("  " + " " * WIDTH)
        if detail and detail.plain:
            row += Text(GAP) + detail
        row.rstrip()
        rows.append(row)
    return rows
