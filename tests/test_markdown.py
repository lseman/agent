"""Check rendered styles, not merely removal of Markdown punctuation."""

import asyncio
import io
from types import SimpleNamespace

import pytest
from prompt_toolkit.input import create_pipe_input
from rich.console import Console
from rich.text import Text
from test_terminal import ResizableOutput, rows, until

from logician.composer import TerminalScreen
from logician.markdown import Markdown
from logician.ui import COMMANDS, Display, response_view


def rendered(value):
    return list(Console(width=100, force_terminal=True, color_system="truecolor", no_color=False).render(value))


def test_bold_italic_nested_emphasis_and_escaped_markers():
    segments = rendered(Markdown("**bold** *italic* ***both*** \\*literal\\*"))
    assert any("bold" in item.text and item.style.bold for item in segments)
    assert any("italic" in item.text and item.style.italic for item in segments)
    assert any("both" in item.text and item.style.bold and item.style.italic for item in segments)
    assert "*literal*" in "".join(item.text for item in segments)


@pytest.mark.parametrize("value,expected,foreground", [
    ("#ffffff", (255, 255, 255), (0, 0, 0)),
    ("#000000", (0, 0, 0), (255, 255, 255)),
    ("#F0A", (255, 0, 170), None),
])
def test_hex_colors_have_exact_background_and_readable_foreground(value, expected, foreground):
    segments = rendered(Markdown(f"***{value}***"))
    chip = next(item for item in segments if value in item.text)
    assert tuple(chip.style.bgcolor.triplet) == expected
    if foreground:
        assert tuple(chip.style.color.triplet) == foreground
    assert chip.style.bold and chip.style.italic
    assert chip.style.dim is False


def test_code_links_and_invalid_hex_literals_are_not_colorized():
    content = "`#ffffff **literal**` [#fff](https://example.com/#fff) #ffff #abcdefg\n\n```text\n#ffffff **literal**\n```"
    markdown = Markdown(content)
    assert not markdown.color_styles
    plain = "".join(item.text for item in rendered(markdown))
    assert "#ffffff **literal**" in plain
    assert "#ffff" in plain and "#abcdefg" in plain


def test_standalone_inline_color_literal_is_readable_without_changing_its_value():
    segments = rendered(Markdown("Color: `#ffffff`"))
    chip = next(item for item in segments if "#ffffff" in item.text)
    assert tuple(chip.style.bgcolor.triplet) == (255, 255, 255)
    assert tuple(chip.style.color.triplet) == (0, 0, 0)
    assert "Color: #ffffff" in "".join(item.text for item in segments)


def test_inline_code_has_no_background_and_preserves_emphasis():
    segments = rendered(Markdown("`running` **`logs`** *`/tmp/demo.txt`* `#fff`"))
    for value in ("running", "logs", "/tmp/demo.txt"):
        segment = next(item for item in segments if value in item.text)
        from logician.themes import palette
        assert segment.style.color.name == palette("monokai")["accent"]
        assert segment.style.bold
        assert segment.style.bgcolor is None
    assert next(item for item in segments if "/tmp/demo.txt" in item.text).style.italic
    chip = next(item for item in segments if "#fff" in item.text)
    assert tuple(chip.style.bgcolor.triplet) == (255, 255, 255)


def test_lists_tables_and_unfinished_fences_keep_their_markdown_structure():
    text = "# Heading\n\n- **Item** #f00\n\n| Color | Value |\n| --- | --- |\n| White | #fff |"
    segments = rendered(Markdown(text))
    plain = "".join(item.text for item in segments)
    assert "Heading" in plain and "Item" in plain and "White" in plain
    assert any("#f00" in item.text and item.style.bgcolor for item in segments)
    assert any("#fff" in item.text and item.style.bgcolor for item in segments)
    unfinished = Markdown("```text\n#ffffff **literal**")
    assert not unfinished.color_styles
    assert "#ffffff **literal**" in "".join(item.text for item in rendered(unfinished))


def test_reasoning_and_response_share_markdown_and_styles_do_not_leak():
    segments = rendered(response_view("**inspect** *carefully* #ffffff", "**Done**"))
    assert any("inspect" in item.text and item.style.bold for item in segments)
    assert any("carefully" in item.text and item.style.italic for item in segments)
    assert any("#ffffff" in item.text and item.style.bgcolor for item in segments)
    assert any("Done" in item.text and item.style.bold and not item.style.bgcolor for item in segments)
    assert "**inspect**" not in "".join(item.text for item in segments)


@pytest.mark.parametrize("theme", ["dark", "light"])
def test_resumed_history_preserves_markdown_and_colors(tmp_path, theme):
    stream = io.StringIO()
    console = Console(file=stream, width=100, force_terminal=True,
                      color_system="truecolor", no_color=False)
    display = Display(interactive=True, console=console)
    display.theme = theme
    history = [{"role": "assistant", "reasoning_content": "**Inspect** #ffffff",
                "content": "*Done* #000000"}]
    agent = SimpleNamespace(config=SimpleNamespace(model="test", workspace=tmp_path),
                            session=SimpleNamespace(id="test", messages=history),
                            messages=lambda: history)

    display.welcome(agent)

    output = stream.getvalue()
    plain = Text.from_ansi(output).plain
    assert "Inspect" in plain and "Done" in plain
    assert "**Inspect**" not in plain and "*Done*" not in plain
    assert "48;2;255;255;255" in output
    assert "48;2;0;0;0" in output
    assert history[0]["content"] == "*Done* #000000"


@pytest.mark.parametrize("theme", ["dark", "light"])
async def test_streaming_and_committed_terminal_preserve_emphasis_and_colors(tmp_path, monkeypatch, theme):
    monkeypatch.delenv("NO_COLOR", raising=False)
    with create_pipe_input() as pipe:
        display = Display(interactive=True)
        display.theme = theme
        screen = TerminalScreen(tmp_path, display.footer, COMMANDS, lambda text: None, lambda: False,
                                lambda: None, terminal_input=pipe, terminal_output=ResizableOutput(), theme=theme)
        display.screen, display.console = screen, screen.console
        app = asyncio.create_task(screen.app.run_async())
        try:
            await until(lambda: screen.app.is_running)
            display.emit("turn", turn=1)
            for fragment in ("**bo", "ld** ", "*italic* ", "#ffffff"):
                display.emit("text", text=fragment)
            await until(lambda: "bold italic #ffffff" in "\n".join(rows(screen)))
            display.emit("done")
            await until(lambda: "bold italic #ffffff" in screen.visible_transcript or
                        "bold italic #ffffff" in "\n".join(rows(screen)))
            # Inspect the actual prompt_toolkit fragments after Rich/ANSI conversion.
            screen._content()
            styles = [(part[0], part[1]) for part in screen._fragments]
            assert "bold" in "".join(text for style, text in styles if "bold" in style)
            assert "italic" in "".join(text for style, text in styles if "italic" in style)
            assert "#ffffff" in "".join(text for style, text in styles if "bg:" in style)
            assert "**bold**" not in "\n".join(rows(screen))
        finally:
            display.close()
            screen.app.exit()
            await app
