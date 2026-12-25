"""Terminal palettes; auto follows COLORFGBG when available, otherwise dark."""

import os

# Each palette: background/foreground for dialogs, bar for toolbars and menus,
# muted for secondary text, accent for prompts and selection, success/busy for
# status, value for status values, rule for separators, light for diff and
# code-block fallbacks, code for the rich syntax theme used in markdown.
PALETTES = {
    "light": {
        "background": "#f3f7fc", "foreground": "#182b42", "bar": "#e2ebf6", "muted": "#455e78",
        "accent": "#135fa6", "success": "#10664b", "busy": "#885309", "value": "#255b7b",
        "rule": "#9cb7d2", "light": True, "code": "ansi_light",
    },
    "dark": {
        "background": "#192330", "foreground": "#e5edf7", "bar": "#101720", "muted": "#a0b3c9",
        "accent": "#85c5ff", "success": "#77dfb2", "busy": "#ffc77c", "value": "#a7c9dd",
        "rule": "#395872", "light": False, "code": "ansi_dark",
    },
    "ayu-mirage": {
        "background": "#1f2430", "foreground": "#cbccc6", "bar": "#171b24", "muted": "#5c6773",
        "accent": "#73d0ff", "success": "#a6cc70", "busy": "#f29d72", "value": "#5ccfe6",
        "rule": "#303845", "light": False, "code": "ayu-mirage",
    },
    "github-dark": {
        "background": "#0d1117", "foreground": "#e6edf3", "bar": "#161b22", "muted": "#7d8590",
        "accent": "#58a6ff", "success": "#3fb950", "busy": "#d29922", "value": "#79c0ff",
        "rule": "#30363d", "light": False, "code": "github-dark",
    },
    "github-light": {
        "background": "#ffffff", "foreground": "#1f2328", "bar": "#f6f8fa", "muted": "#59636e",
        "accent": "#0969da", "success": "#1a7f37", "busy": "#9a6700", "value": "#0550ae",
        "rule": "#d1d9e0", "light": True, "code": "github-light",
    },
    "monokai": {
        "background": "#272822", "foreground": "#f8f8f2", "bar": "#1e1f19", "muted": "#75715e",
        "accent": "#66d9ef", "success": "#a6e22e", "busy": "#e6db74", "value": "#ae81ff",
        "rule": "#3e3d32", "light": False, "code": "monokai",
    },
    "nord": {
        "background": "#2e3440", "foreground": "#eceff4", "bar": "#272c36", "muted": "#616e88",
        "accent": "#88c0d0", "success": "#a3be8c", "busy": "#ebcb8b", "value": "#81a1c1",
        "rule": "#3b4252", "light": False, "code": "nord",
    },
    "gruvbox": {
        "background": "#282828", "foreground": "#ebdbb2", "bar": "#1d2021", "muted": "#928374",
        "accent": "#83a598", "success": "#b8bb26", "busy": "#fabd2f", "value": "#8ec07c",
        "rule": "#3c3836", "light": False, "code": "gruvbox",
    },
    "tokyo-night": {
        "background": "#1a1b26", "foreground": "#c0caf5", "bar": "#16161e", "muted": "#565f89",
        "accent": "#7aa2f7", "success": "#9ece6a", "busy": "#e0af68", "value": "#7dcfff",
        "rule": "#292e42", "light": False, "code": "tokyo-night",
    },
    "solarized-light": {
        "background": "#fdf6e3", "foreground": "#586e75", "bar": "#eee8d5", "muted": "#93a1a1",
        "accent": "#268bd2", "success": "#859900", "busy": "#b58900", "value": "#2aa198",
        "rule": "#ddd3ba", "light": True, "code": "solarized-light",
    },
    "dracula": {
        "background": "#282a36", "foreground": "#f8f8f2", "bar": "#21222c", "muted": "#6272a4",
        "accent": "#8be9fd", "success": "#50fa7b", "busy": "#f1fa8c", "value": "#bd93f9",
        "rule": "#343746", "light": False, "code": "dracula",
    },
}

NAMES = tuple(PALETTES)


def resolve(name):
    """Return a concrete palette name; auto follows the terminal background."""
    if name != "auto":
        if name not in PALETTES:
            raise ValueError(f"Theme must be auto or one of: {', '.join(NAMES)}")
        return name
    try:
        background = int(os.getenv("COLORFGBG", "0").split(";")[-1])
    except ValueError:
        background = 0
    return "light" if background in {7, 15} else "dark"


def palette(name):
    return PALETTES[resolve(name)]


def is_light(name):
    return palette(name)["light"]


def code_theme(name):
    return palette(name)["code"]


def rich_styles(name):
    """Rich transcript styles derived from the palette; errors stay plain red."""
    colors = palette(name)
    return {
        "user": f"bold {colors['accent']}",
        "heading": f"bold {colors['accent']}",
        "tool": colors["accent"],
        "success": colors["success"],
        "warn": colors["busy"],
        "muted": colors["muted"],
    }


def style(name):
    from prompt_toolkit.styles import Style

    colors = palette(name)
    background, foreground = colors["background"], colors["foreground"]
    bar, muted = colors["bar"], colors["muted"]
    accent, success = colors["accent"], colors["success"]
    return Style.from_dict({
        "": "",
        "bottom-toolbar": f"noreverse bg:{bar} {muted}",
        "composer": foreground,
        "composer-mode": f"bold {accent}",
        "choice-selected": f"bold {accent}",
        "session-title": f"bold {foreground}",
        "session-selected": f"bold bg:{accent} {background}",
        "choice-number": f"nobold {muted}",
        "choice-description": f"nobold {muted}",
        "choice-action": accent,
        "composer-rule": colors["rule"],
        "attachment": accent,
        "status-ready": success, "status-busy": colors["busy"],
        "status-model": foreground, "status-value": colors["value"],
        "status-muted": muted, "status-hint": muted, "prompt": f"bold {accent}",
        "completion-menu.completion": f"bg:{bar} {foreground}",
        "completion-menu.completion.current": f"bg:{accent} {background}",
        "completion-menu.meta.completion": f"bg:{bar} {muted}",
        "completion-menu.meta.completion.current": f"bg:{accent} {background}",
        "dialog": f"bg:{background} {foreground}", "dialog.body": f"bg:{background} {foreground}",
        "dialog frame.label": f"bold {accent}", "dialog frame.border": muted,
        "button.focused": f"bg:{accent} {background}",
    })
