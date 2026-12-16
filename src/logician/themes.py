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
    background, foreground = ("#f7f8fa", "#243443") if light else ("#101820", "#dce7ef")
    bar, muted = ("#e7edf2", "#4d6173") if light else ("#131a22", "#8295a8")
    accent = "#176952" if light else "#78c9ad"
    return Style.from_dict({
        "": "",
        "bottom-toolbar": f"noreverse bg:{bar} {muted}",
        "status-ready": accent, "status-busy": "#936117" if light else "#e4b574",
        "status-model": foreground, "status-value": "#255b7b" if light else "#a7c9dd",
        "status-muted": muted, "status-hint": muted, "prompt": f"bold {accent}",
        "completion-menu.completion": f"bg:{bar} {foreground}",
        "completion-menu.completion.current": f"bg:{accent} {background}",
        "completion-menu.meta.completion": f"bg:{bar} {muted}",
        "completion-menu.meta.completion.current": f"bg:{accent} {background}",
        "dialog": f"bg:{background} {foreground}", "dialog.body": f"bg:{background} {foreground}",
        "button.focused": f"bg:{accent} {background}",
    })
