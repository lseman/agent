"""Terminal previews of stored image attachments for the terminal transcript."""

import base64
import io
import os
import secrets

from rich.color import Color, ColorTriplet
from rich.style import Style
from rich.text import Text

# Bit order is top left, top right, bottom left, bottom right.
_QUADRANTS = " ▘▝▀▖▌▞▛▗▚▐▜▄▙▟█"


def _quadrant(colors):
    """Split four samples on the channel with the strongest local contrast."""
    if colors[0] == colors[1] == colors[2] == colors[3]:
        return "█", colors[0], colors[0]
    channel = max(zip(*colors), key=lambda values: max(values) - min(values))
    midpoint = (min(channel) + max(channel)) // 2
    low, high = [], []
    mask = 0
    for i, value in enumerate(channel):
        if value > midpoint:
            high.append(colors[i])
            mask |= 1 << i
        else:
            low.append(colors[i])

    def average(group):
        return tuple(round(sum(values) / len(group)) for values in zip(*group))

    return _QUADRANTS[mask], average(high), average(low)


def _cells(raw, width, max_rows):
    """Fit two horizontal and two vertical samples into each terminal cell."""
    from PIL import Image, ImageStat, UnidentifiedImageError

    try:
        with Image.open(io.BytesIO(raw)) as source:
            image = source.convert("RGB")
    except (UnidentifiedImageError, OSError, ValueError):
        return None
    scale = min(max(1, int(width)) / image.width, 2 * max_rows / image.height)
    width = max(1, round(image.width * scale))
    rows = max(1, round(image.height * scale / 2))
    image = image.resize((2 * width, 2 * rows), Image.Resampling.LANCZOS)
    # Lift shadows in very dark previews without changing the stored attachment.
    luminance = ImageStat.Stat(image.convert("L"))
    if luminance.mean[0] < 32 and luminance.stddev[0] > 5:
        image = image.point([round(255 * (v / 255) ** 0.75) for v in range(256)] * 3)
    pixels = image.load()

    def generate():
        for y in range(0, image.height, 2):
            for x in range(0, image.width, 2):
                yield _quadrant((pixels[x, y], pixels[x + 1, y],
                                 pixels[x, y + 1], pixels[x + 1, y + 1]))
            yield None
    return generate()


def block_text(raw, width, max_rows=36):
    """Render a truecolor block preview, or None for undecodable data."""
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


def supports_graphics(output):
    """Herdr can forward direct Kitty placements while reporting TERM=xterm."""
    term = os.getenv("TERM", "")
    if os.getenv("TMUX") or os.getenv("STY") or term.startswith(("screen", "tmux", "dumb")):
        return False
    stream = getattr(output, "stdout", None)
    if stream is None or not stream.isatty():
        return False
    return (term in ("xterm-kitty", "xterm-ghostty")
            or os.getenv("TERM_PROGRAM", "").lower() in ("ghostty", "kitty"))


class KittyImage:
    """Place a PNG directly over the visible part of its reserved transcript rows."""

    def __init__(self, data):
        from PIL import Image

        with Image.open(io.BytesIO(data)) as image:
            self.width, self.height = image.size
            if image.format != "PNG" or image.width > 960 or image.height > 640:
                image.thumbnail((960, 640), Image.Resampling.LANCZOS)
                buffer = io.BytesIO()
                image.save(buffer, "PNG", compress_level=2)
                data = buffer.getvalue()
            self.pixel_width, self.pixel_height = image.size
        self.data = data
        self.identifier = secrets.randbelow(0xffffff) + 1

    def size(self, width):
        # A typical terminal cell is twice as tall as it is wide.
        scale = min(max(1, min(60, width - 2)) / self.width, 40 / self.height)
        return max(1, round(self.width * scale)), max(1, round(self.height * scale / 2))

    def remove(self, output, *, unload=False):
        # Lowercase i removes placements only. Uppercase I frees the pixels too.
        mode = "I" if unload else "i"
        output.write_raw(f"\033_Ga=d,d={mode},i={self.identifier},q=2;\033\\")

    def draw(self, output, x, y, columns, rows, first, count, *, cached=False):
        # Let the terminal clip the full raster. Replacing the same placement
        # ID moves it without a blank frame between delete and redraw.
        top = first * self.pixel_height // rows
        bottom = (first + count) * self.pixel_height // rows
        placement = (f"i={self.identifier},p=1,c={columns},r={count},C=1,"
                     f"y={top},w={self.pixel_width},h={max(1, bottom - top)},q=2")
        output.write_raw(f"\0337\033[{y + 1};{x + 1}H")
        if cached:
            output.write_raw(f"\033_Ga=p,{placement};\033\\")
        else:
            payload = base64.b64encode(self.data).decode("ascii")
            prefix = f"a=T,t=d,f=100,{placement},"
            for start in range(0, len(payload), 4096):
                more = int(start + 4096 < len(payload))
                output.write_raw(f"\033_G{prefix}m={more};{payload[start:start+4096]}\033\\")
                prefix = "q=2,"
        output.write_raw("\0338")
