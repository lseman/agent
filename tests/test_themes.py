from logician.themes import NAMES, code_theme, is_light, palette, resolve, style
from logician.ui import Display


def test_auto_theme_and_readable_palettes(monkeypatch):
    monkeypatch.setenv("COLORFGBG", "0;15")
    assert resolve("auto") == "light"
    monkeypatch.setenv("COLORFGBG", "15;0")
    assert resolve("auto") == "dark"
    monkeypatch.setenv("COLORFGBG", "unknown")
    assert resolve("auto") == "dark"
    light = style("light").get_attrs_for_style_str("class:bottom-toolbar")
    dark = style("dark").get_attrs_for_style_str("class:bottom-toolbar")
    for theme in ("light", "dark", "auto"):
        base = style(theme).get_attrs_for_style_str("")
        assert not base.bgcolor and not base.color
    assert light.bgcolor != dark.bgcolor
    assert light.color != light.bgcolor and dark.color != dark.bgcolor
    display = Display()
    display.theme = "light"
    assert display.code_theme == "ansi_light"


def test_named_themes_have_distinct_readable_palettes():
    assert "ayu-mirage" in NAMES and "github-dark" in NAMES and "monokai" in NAMES
    seen = set()
    for name in NAMES:
        colors = palette(name)
        assert colors["background"] not in seen, f"{name} reuses a background"
        seen.add(colors["background"])
        assert colors["foreground"] != colors["background"]
        assert colors["accent"] != colors["foreground"]
        assert style(name).get_attrs_for_style_str("class:prompt").color
        assert code_theme(name)
        assert is_light(name) == colors["light"]
    assert is_light("github-light") and is_light("solarized-light")
    assert not is_light("dracula")


def test_unknown_theme_is_rejected():
    try:
        style("solarized-darkish")
    except ValueError as error:
        assert "auto" in str(error)
    else:
        raise AssertionError("unknown theme accepted")


def test_config_accepts_named_themes():
    from logician.config import validate
    for name in ("auto", "dark", "ayu-mirage", "tokyo-night"):
        validate({"theme": name})
    try:
        validate({"theme": "pastel"})
    except ValueError as error:
        assert "ayu-mirage" in str(error)
    else:
        raise AssertionError("invalid theme accepted")


def test_rich_styles_mirror_the_palette():
    from logician.themes import PALETTES, rich_styles
    for name, colors in PALETTES.items():
        styles = rich_styles(name)
        assert styles["user"] == styles["heading"] == f"bold {colors['accent']}"
        assert styles["tool"] == colors["accent"]
        assert styles["success"] == colors["success"]
        assert styles["warn"] == colors["busy"]
        assert styles["muted"] == colors["muted"]


def test_agent_markdown_recolors_on_theme_change(tmp_path):
    from prompt_toolkit.input import create_pipe_input
    from rich.text import Text
    from test_terminal import ResizableOutput

    from logician.composer import TerminalScreen
    from logician.markdown import Markdown

    with create_pipe_input() as pipe:
        screen = TerminalScreen(tmp_path, list, {}, lambda text: None, lambda: False,
                                lambda: None, terminal_input=pipe,
                                terminal_output=ResizableOutput(), theme="dracula")
        message = Markdown("Run `example` and [docs](https://example.com).")
        screen.print_block("answer", message)
        before = Text.from_ansi(screen._blocks[-1]["text"])
        screen.set_theme("nord")
        after = Text.from_ansi(screen._blocks[-1]["text"])
        assert before.plain == after.plain
        assert screen._characters == sum(block["size"] for block in screen._blocks)
        for text, name in ((before, "dracula"), (after, "nord")):
            for word in ("example", "docs"):
                position = text.plain.index(word)
                spans = [span for span in text.spans if span.start <= position < span.end]
                assert any(span.style.color and span.style.color.name == palette(name)["accent"]
                           for span in spans)
        assert message.code_theme == code_theme("nord")
