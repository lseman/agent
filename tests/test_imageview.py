import io

from PIL import Image
from rich.console import Console

from logician.images import ImageStore
from logician.imageview import block_text
from logician.ui import Display


def png(color="red", size=(64, 32)):
    output = io.BytesIO()
    Image.new("RGB", size, color).save(output, format="PNG")
    return output.getvalue()


def test_block_renders_truecolor_cells_within_bounds():
    text = block_text(png(size=(200, 100)), 40)
    lines = text.plain.split("\n")
    assert len(lines) == 11  # 200x100 at width 40 -> 20 pixel rows -> 10 cell rows + trailing newline
    assert all(len(line) == 40 for line in lines[:10])
    assert "\u2588" in text.plain
    assert text.spans  # styled runs carry the per-cell colors


def test_block_caps_tall_images_and_rejects_garbage():
    text = block_text(png(size=(20, 400)), 20)
    assert len(text.plain.rstrip("\n").split("\n")) == 36  # capped at max_rows
    assert block_text(b"not an image", 20) is None


def test_display_renders_stored_attachments_and_falls_back_without_state(tmp_path):
    store = ImageStore(tmp_path / "state")
    image = store.add_bytes(png(color="steelblue", size=(120, 60)), name="shot.png")
    stream = io.StringIO()
    display = Display(interactive=True, console=Console(file=stream, width=100, no_color=False, color_system="truecolor"))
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


async def test_native_image_in_full_screen_transcript(tmp_path, monkeypatch):
    import asyncio
    import base64
    import re

    from prompt_toolkit.data_structures import Size
    from prompt_toolkit.input import create_pipe_input
    from prompt_toolkit.output.vt100 import Vt100_Output
    from test_terminal import until

    from logician.composer import TerminalScreen
    from logician.ui import COMMANDS

    monkeypatch.setenv("TERM", "xterm")
    monkeypatch.setenv("TERM_PROGRAM", "ghostty")
    monkeypatch.setenv("HC_TERMINAL_ID", "t49")
    for key in ("TMUX", "STY"):
        monkeypatch.delenv(key, raising=False)
    stream = io.StringIO()
    stream.isatty = lambda: True
    size = Size(rows=32, columns=80)
    output = Vt100_Output(stream, lambda: size)
    display = Display(interactive=True)
    display.state_dir = tmp_path
    store = ImageStore(tmp_path)
    reference = store.add_bytes(png(size=(640, 320)), name="photo.png")
    with create_pipe_input() as pipe:
        screen = TerminalScreen(tmp_path, list, COMMANDS, lambda text: None, lambda: False,
                                lambda: None, terminal_input=pipe, terminal_output=output)
        display.screen, display.console = screen, screen.console
        display.emit("image_attached", **reference)
        task = asyncio.create_task(screen.app.run_async())
        try:
            await until(lambda: "a=T," in stream.getvalue())
            raw = stream.getvalue()
            assert "c=60,r=15,C=1," in raw
            assert "\U0010eeee" not in raw and "U=1" not in raw
            assert "\0337\033[2;1H\033_Ga=T," in raw
            chunks = re.findall(r"m=[01];([a-zA-Z0-9+/=]+)", raw)
            assert base64.b64decode("".join(chunks)) == store.read(reference)[0]
            assert "photo.png" in screen.transcript
            assert "\U0010eeee" not in screen.transcript and "\033_G" not in screen.transcript
            size = Size(rows=32, columns=42)
            screen.invalidate()
            await until(lambda: "c=40,r=10," in stream.getvalue())
            screen.write("line\n" * 30)
            await until(lambda: not screen._placements)
            assert "a=d,d=i," in stream.getvalue()
            assert "a=d,d=I," not in stream.getvalue()
            pipe.send_text("\x1b[5~")
            await until(lambda: bool(screen._placements))
            count = stream.getvalue().count("a=T,")
            screen.invalidate()
            await asyncio.sleep(0.15)
            raw = stream.getvalue()
            assert count == 1 and raw.count("a=T,") == count
            assert raw.count("a=p,") == 2  # Resize and scroll back into view.
            assert raw.count("\033[?2026h") == raw.count("\033[?2026l") > 0
            screen.clear()
            await until(lambda: "a=d,d=I," in stream.getvalue())
            assert not screen._image_cache
        finally:
            if screen.app.is_running:
                screen.app.exit()
            await task


def test_block_keeps_thin_images_visible_without_overflow():
    assert block_text(png(size=(300, 1)), 5).plain == "█" * 5 + "\n"
    assert block_text(png(size=(1, 300)), 5).plain == "█\n" * 36


def test_native_jpeg_transmits_as_chunked_png():
    import base64
    from unittest.mock import Mock

    from logician.imageview import KittyImage

    source = io.BytesIO()
    Image.effect_noise((256, 256), 64).save(source, "JPEG")
    output = Mock()
    KittyImage(source.getvalue()).draw(output, 0, 0, 40, 20, 0, 20)
    commands = [call.args[0] for call in output.write_raw.call_args_list if "_G" in call.args[0]]
    assert len(commands) > 1
    assert all("m=1;" in command for command in commands[:-1])
    assert "m=0;" in commands[-1]
    payload = "".join(command.split(";")[1][:-2] for command in commands)
    with Image.open(io.BytesIO(base64.b64decode(payload))) as decoded:
        assert decoded.format == "PNG" and decoded.size == (256, 256)
        decoded.verify()


async def test_tmux_fallback_keeps_image_colors_with_no_color(tmp_path, monkeypatch):
    import asyncio
    from unittest.mock import AsyncMock

    from prompt_toolkit.data_structures import Size
    from prompt_toolkit.input import create_pipe_input
    from prompt_toolkit.output.vt100 import Vt100_Output
    from test_terminal import until

    from logician.composer import TerminalScreen
    from logician.imageview import supports_graphics
    from logician.ui import COMMANDS

    monkeypatch.setenv("COLORTERM", "truecolor")
    monkeypatch.setenv("TERM_PROGRAM", "ghostty")
    monkeypatch.setenv("TERM", "xterm")
    monkeypatch.setenv("NO_COLOR", "1")
    for key in ("TMUX", "HC_TERMINAL_ID", "STY"):
        monkeypatch.delenv(key, raising=False)
    stream = io.StringIO()
    stream.isatty = lambda: True
    output = Vt100_Output(stream, lambda: Size(rows=24, columns=80))
    assert supports_graphics(output)
    monkeypatch.setenv("TMUX", "session")
    display = Display(interactive=True)
    display.state_dir = tmp_path
    reference = ImageStore(tmp_path).add_bytes(png("steelblue"), name="blue.png")
    with create_pipe_input() as pipe:
        screen = TerminalScreen(tmp_path, list, COMMANDS, lambda text: None, lambda: False,
                                lambda: None, terminal_input=pipe, terminal_output=output)
        display.screen, display.console = screen, screen.console
        display.emit("image_attached", **reference)
        assert not screen.native_images
        assert screen.console.no_color
        assert "38;2;70;130;180" in screen.transcript
        task = asyncio.create_task(screen.app.run_async())
        try:
            await until(lambda: "█" in stream.getvalue())
            assert "38;2;70;130;180" in stream.getvalue()
            assert "\033_G" not in stream.getvalue()
            from test_tool_disclosures import click

            viewer = AsyncMock()
            viewer.return_value.wait.return_value = 0
            monkeypatch.setattr(asyncio, "create_subprocess_exec", viewer)
            await click(pipe, screen, "Open image")
            await until(lambda: viewer.await_count == 1)
            assert viewer.await_args.args[1] == str(tmp_path / "attachments" / reference["id"])
        finally:
            if screen.app.is_running:
                screen.app.exit()
            await task


def test_block_preview_preserves_diagonal_detail_and_lifts_dark_shadows():
    image = Image.new("RGB", (2, 2))
    image.putpixel((0, 0), (12, 24, 36))
    image.putpixel((1, 1), (12, 24, 36))
    data = io.BytesIO()
    image.save(data, "PNG")
    preview = block_text(data.getvalue(), 1)
    assert preview.plain == "▚\n"
    style = preview.spans[0].style
    assert style.bgcolor.triplet == (0, 0, 0)
    r, g, b = style.color.triplet
    assert 12 < r < g < b and b > 36


def test_native_preview_clips_to_visible_rows():
    import base64
    from unittest.mock import Mock

    from logician.imageview import KittyImage

    original = Image.new("RGB", (2048, 1150), "navy")
    original.paste("lime", (0, 575, 2048, 1150))
    data = io.BytesIO()
    original.save(data, "PNG")
    image = KittyImage(data.getvalue())
    assert image.size(192) == (60, 17)
    output = Mock()
    image.draw(output, 0, 1, 60, 17, 10, 7)
    commands = [call.args[0] for call in output.write_raw.call_args_list]
    assert commands[0] == "\0337\033[2;1H"
    assert "c=60,r=7,C=1" in commands[1]
    assert commands[-1] == "\0338"
    payload = "".join(command.split(";")[1][:-2] for command in commands[1:-1])
    with Image.open(io.BytesIO(base64.b64decode(payload))) as decoded:
        assert decoded.size == (960, 539)  # Whole raster is available for later moves.
    assert "y=317,w=960,h=222," in commands[1]
    output.reset_mock()
    image.draw(output, 0, 0, 60, 17, 0, 10, cached=True)
    move = "".join(call.args[0] for call in output.write_raw.call_args_list)
    assert f"a=p,i={image.identifier},p=1," in move
    assert "y=0,w=960,h=317," in move
    assert len(move) < 128 and "a=d" not in move


def test_scroll_many_images_reuses_recent_previews_and_evicts_oldest(tmp_path):
    from types import SimpleNamespace
    from unittest.mock import Mock

    from prompt_toolkit.input import create_pipe_input
    from test_terminal import ResizableOutput

    from logician.composer import TerminalScreen
    from logician.imageview import KittyImage
    from logician.ui import COMMANDS

    output = ResizableOutput()
    output.write_raw = Mock()
    with create_pipe_input() as pipe:
        screen = TerminalScreen(tmp_path, list, COMMANDS, lambda text: None, lambda: False,
                                lambda: None, terminal_input=pipe, terminal_output=output)
        images = [KittyImage(png()) for _ in range(13)]
        screen._image_lines = {
            i * 15 + row: (image, row, 60, 15)
            for i, image in enumerate(images) for row in range(15)
        }

        def scroll(top):
            output.write_raw.reset_mock()
            screen.output.render_info = SimpleNamespace(
                visible_line_to_input_line={y: top + y for y in range(24)},
                window_height=24, _x_offset=0, _y_offset=0,
            )
            screen._draw_images(screen.app)
            return "".join(call.args[0] for call in output.write_raw.call_args_list)

        assert scroll(0).count("a=T,") == 2
        move = scroll(3)
        assert move.count("a=p,") == 2 and "a=d" not in move and "a=T" not in move
        assert len(move) < 256
        for index in range(1, 12):
            added = scroll(index * 15)
            assert added.count("a=T,") == 1
        assert f"a=d,d=I,i={images[0].identifier}," in added
        assert len(screen._image_cache) == 12
        assert "a=T" not in scroll(15)
        assert scroll(0).count("a=T,") == 1
