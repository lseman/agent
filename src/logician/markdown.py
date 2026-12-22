"""Shared Markdown presentation, with readable hex-color literals and intact code blocks."""

import re

from markdown_it.token import Token
from rich.markdown import Markdown as RichMarkdown
from rich.style import Style
from rich.theme import Theme

from .themes import NAMES, code_theme, palette

HEX_COLOR = re.compile(r"(?<![\w/#])#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{3})(?!\w)")


def color_style(value):
    digits = value[1:]
    if len(digits) == 3:
        digits = "".join(char * 2 for char in digits)
    rgb = [int(digits[index:index + 2], 16) / 255 for index in (0, 2, 4)]
    linear = [channel / 12.92 if channel <= 0.04045 else ((channel + 0.055) / 1.055) ** 2.4 for channel in rgb]
    luminance = sum(channel * weight for channel, weight in zip(linear, (0.2126, 0.7152, 0.0722), strict=True))
    foreground = "#000000" if (luminance + 0.05) / 0.05 >= 1.05 / (luminance + 0.05) else "#ffffff"
    return Style(color=foreground, bgcolor="#" + digits, dim=False)


class Markdown(RichMarkdown):
    def __init__(self, markup, **kwargs):
        super().__init__(markup, **kwargs)
        self.color_styles = {}
        self.inlines = set(self.inlines)
        self.parsed = self._colors(self.parsed)

    def _colors(self, tokens):
        result = []
        link_depth = 0
        for token in tokens:
            if token.type == "link_open":
                link_depth += 1
            elif token.type == "link_close":
                link_depth = max(0, link_depth - 1)
            if token.children and token.type != "image":
                token.children = self._colors(token.children)
            inline_color = token.type == "code_inline" and HEX_COLOR.fullmatch(token.content)
            if (token.type != "text" and not inline_color) or link_depth:
                result.append(token)
                continue
            if inline_color:
                result.append(Token("code_open", "code", 1))
            offset = 0
            for match in HEX_COLOR.finditer(token.content):
                if match.start() > offset:
                    result.append(Token("text", "", 0, content=token.content[offset:match.start()]))
                value = match.group()
                tag = "hex_" + value[1:].lower()
                self.inlines.add(tag)
                self.color_styles["markdown." + tag] = color_style(value)
                result.extend([Token("hex_open", tag, 1), Token("text", "", 0, content=value),
                               Token("hex_close", tag, -1)])
                offset = match.end()
            if offset < len(token.content):
                result.append(Token("text", "", 0, content=token.content[offset:]))
            elif not token.content:
                result.append(token)
            if inline_color:
                result.append(Token("code_close", "code", -1))
        return result

    def __rich_console__(self, console, options):
        fallback = next((name for name in NAMES if code_theme(name) == self.code_theme), "auto")
        theme = getattr(console, "logician_theme", fallback)
        colors = palette(theme)
        self.code_theme = code_theme(theme)
        styles = {
            "markdown.code": Style(color=colors["accent"], bold=True),
            "markdown.link": Style(color=colors["accent"], underline=True),
            "markdown.link_url": Style(color=colors["accent"], underline=True),
            "markdown.h1": Style(color=colors["accent"], bold=True),
            "markdown.h2": Style(color=colors["accent"], bold=True),
            **self.color_styles,
        }
        with console.use_theme(Theme(styles)):
            yield from super().__rich_console__(console, options)
