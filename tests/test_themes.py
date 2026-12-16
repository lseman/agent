from logician.themes import resolve, style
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
