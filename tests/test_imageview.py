import io

from PIL import Image
from rich.console import Console

from logician.images import ImageStore
from logician.imageview import half_block_text
from logician.ui import Display


def png(color="red", size=(64, 32)):
    output = io.BytesIO()
    Image.new("RGB", size, color).save(output, format="PNG")
    return output.getvalue()


def test_half_block_renders_truecolor_cells_within_bounds():
    text = half_block_text(png(size=(200, 100)), 40)
    lines = text.plain.split("\n")
    assert len(lines) == 11  # 200x100 at width 40 -> 20 pixel rows -> 10 cell rows + trailing newline
    assert all(len(line) == 40 for line in lines[:10])
    assert "\u2588" in text.plain
    assert text.spans  # styled runs carry the per-cell colors


def test_half_block_caps_tall_images_and_rejects_garbage():
    text = half_block_text(png(size=(20, 400)), 20)
    assert len(text.plain.rstrip("\n").split("\n")) == 36  # capped at max_rows
    assert half_block_text(b"not an image", 20) is None


def test_display_renders_stored_attachments_and_falls_back_without_state(tmp_path):
    store = ImageStore(tmp_path / "state")
    image = store.add_bytes(png(color="steelblue", size=(120, 60)), name="shot.png")
    stream = io.StringIO()
    display = Display(interactive=True, console=Console(file=stream, width=100, color_system="truecolor"))
    display.state_dir = tmp_path / "state"

    display.emit("image_attached", **image)
    output = stream.getvalue()
    assert "shot.png \u00b7 120\u00d760" in output
    assert "\u2588" in output and "38;2;" in output

    stream.truncate(0)
    stream.seek(0)
    display.state_dir = None
    display.emit("image_attached", **image)
    assert "Image attached: shot.png \u00b7 120\u00d760" in stream.getvalue()
