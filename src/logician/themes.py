"""Terminal palettes; auto follows COLORFGBG when available, otherwise dark."""

import os

from prompt_toolkit.styles import Style


def resolve(name):
    if name != "auto":
        if name not in {"dark", "light"}:
            raise ValueError("Theme must be auto, dark or light")
        return name
    try:
        background = int(os.getenv("COLORFGBG", "0").split(";")[-1])
    except ValueError:
        background = 0
    return "light" if background in {7, 15} else "dark"


def style(name):
    light = resolve(name) == "light"
    background, foreground = ("#f3f7fc", "#182b42") if light else ("#192330", "#e5edf7")
    bar, muted = ("#e2ebf6", "#455e78") if light else ("#101720", "#a0b3c9")
    accent = "#135fa6" if light else "#85c5ff"
    success = "#10664b" if light else "#77dfb2"
    return Style.from_dict({
        "": "",
        "bottom-toolbar": f"noreverse bg:{bar} {muted}",
        "composer": foreground,
        "composer-mode": f"bold {accent}",
        "choice-selected": f"bold {accent}",
        "choice-number": f"nobold {muted}",
        "choice-description": f"nobold {muted}",
        "choice-action": accent,
        "composer-rule": "#9cb7d2" if light else "#395872",
        "attachment": accent,
        "status-ready": success, "status-busy": "#885309" if light else "#ffc77c",
        "status-model": foreground, "status-value": "#255b7b" if light else "#a7c9dd",
        "status-muted": muted, "status-hint": muted, "prompt": f"bold {accent}",
        "completion-menu.completion": f"bg:{bar} {foreground}",
        "completion-menu.completion.current": f"bg:{accent} {background}",
        "completion-menu.meta.completion": f"bg:{bar} {muted}",
        "completion-menu.meta.completion.current": f"bg:{accent} {background}",
        "dialog": f"bg:{background} {foreground}", "dialog.body": f"bg:{background} {foreground}",
        "dialog frame.label": f"bold {accent}", "dialog frame.border": muted,
        "button.focused": f"bg:{accent} {background}",
    })
