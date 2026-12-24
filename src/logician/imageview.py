"""Half-block truecolor rendering of stored image attachments for the terminal transcript."""

import io

from rich.color import Color, ColorTriplet
from rich.style import Style
from rich.text import Text


def _cells(raw, width, max_rows):
    """Scale image bytes to (width, 2*max_rows) cells and yield per-cell (char, fg, bg)."""
    from PIL import Image, UnidentifiedImageError

    try:
        with Image.open(io.BytesIO(raw)) as source:
            image = source.convert("RGB")
    except (UnidentifiedImageError, OSError, ValueError):
        return None
    width = max(8, int(width))
    height = max(1, round(image.height * width / image.width))
    if height > max_rows * 2:
        height = max_rows * 2
        width = max(8, round(image.width * height / image.height))
    image = image.resize((width, height), Image.Resampling.BILINEAR)
    pixels = image.load()

    def generate():
        for row in range(0, height - 1, 2):
            for column in range(width):
                top = pixels[column, row]
                bottom = pixels[column, row + 1]
                if top == bottom:
                    yield "\u2588", top, top
                else:
                    yield "\u2580", top, bottom
            yield None  # end of this cell row
    return generate()


def half_block_text(raw, width, max_rows=36):
    """Render image bytes as a rich Text of truecolor half-block cells, None if undecodable.

    Each cell carries two stacked pixels: the foreground paints the upper half and the
    background the lower one, so a full-color image fits in half the rows.
    """
    cells = _cells(raw, width, max_rows)
    if cells is None:
        return None
    text = Text(no_wrap=True, overflow="fold")
    run, style = [], None

    def flush():
        if run:
            text.append("".join(run), style)

    for cell in cells:
        if cell is None:
            flush()
            run, style = [], None
            text.append("\n")
            continue
        char, fg, bg = cell
        cell_style = Style(color=Color.from_triplet(ColorTriplet(*fg)),
                           bgcolor=Color.from_triplet(ColorTriplet(*bg)))
        if cell_style != style:
            flush()
            run, style = [], cell_style
        run.append(char)
    flush()
    return text
