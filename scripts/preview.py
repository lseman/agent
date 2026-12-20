"""Render the real pinned terminal layout with a sample conversation, without an API call."""

import asyncio
import io
import json
from pathlib import Path
from types import SimpleNamespace

from prompt_toolkit.data_structures import Size
from prompt_toolkit.input import create_pipe_input
from prompt_toolkit.output import DummyOutput
from rich.console import Console
from rich.style import Style
from rich.terminal_theme import MONOKAI
from rich.text import Text

from logician.composer import TerminalScreen
from logician.ui import COMMANDS, Display


class PreviewOutput(DummyOutput):
    def get_size(self):
        return Size(rows=32, columns=100)


def rich_color(color):
    if not color:
        return None
    if color == "ansigray":
        return "white"  # ANSI slot 7 in Rich.
    if color == "ansiwhite":
        return "bright_white"
    if color.startswith("ansi"):
        name = color.removeprefix("ansi")
        return name.replace("bright", "bright_")
    return "#" + color


async def preview():
    display = Display(interactive=True)
    with create_pipe_input() as pipe:
        screen = TerminalScreen(
            Path(__file__).resolve().parents[1] / ".venv" / "preview-state",
            display.footer, COMMANDS, lambda text: None, lambda: False, lambda: None,
            terminal_input=pipe, terminal_output=PreviewOutput(),
        )
        display.screen, display.console = screen, screen.console
        agent = SimpleNamespace(
            config=SimpleNamespace(model="unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M",
                                   workspace=Path("~/projects/logician")),
            session=SimpleNamespace(id="a4e8d21f · sample conversation", messages=[]), messages=list,
        )
        display.welcome(agent)
        task = asyncio.create_task(screen.app.run_async())
        try:
            await asyncio.sleep(0.05)
            screen.console.print(Text("❯ Fix the parser and run its tests.\n", style="bold cyan"))
            display.emit("turn", turn=1)
            display.emit("tool_start", call_id="sample", name="bash", arguments=json.dumps({
                "command": "python -m pytest tests/test_parser.py -q",
            }))
            display.emit("tool_result", call_id="sample", result={
                "job_id": "sample", "running": False, "exit_code": 0, "truncated": False,
                "output": ".................. [100%]\n18 passed in 0.24s",
            })
            display.emit("turn", turn=2)
            display.emit("reasoning", text="The parser tests cover the changed behavior; all 18 pass.")
            display.emit("text", text=(
                "### Parser fixed\n\nEmpty fields now return `None`; quoted values retain whitespace."
                "\n\n```python\ndef parse_field(value: str) -> str | None:\n"
                "    return value if value else None\n```\n\nVerified with **18 passing tests**."
            ))
            display.emit("usage", prompt_tokens=12400, completion_tokens=380)
            display.context_characters, display.elapsed = 24500, 2.4
            display.context_tokens, display.context_limit = 12780, 500224
            display.cached_tokens, display.tokens_per_second = 11000, 42.5
            display.emit("done", session_id=agent.session.id, turns=2)
            pipe.send_text("Explain the edge cases in @tests/test_parser.py.\x1b\rWhich inputs are missing?")
            await asyncio.sleep(0.2)
            rendered = screen.app.renderer._last_screen
            console = Console(file=io.StringIO(), width=100, record=True, color_system="truecolor")
            for row in range(32):
                line = Text()
                for column in range(100):
                    cell = rendered.data_buffer[row][column]
                    attrs = screen.app._merged_style.get_attrs_for_style_str(cell.style)
                    line.append(cell.char, Style(
                        color=rich_color(attrs.color), bgcolor=rich_color(attrs.bgcolor),
                        bold=attrs.bold, italic=attrs.italic, reverse=attrs.reverse,
                    ))
                console.print(line, soft_wrap=True)
            destination = Path(__file__).resolve().parents[1] / "docs" / "terminal-preview.svg"
            destination.parent.mkdir(parents=True, exist_ok=True)
            console.save_svg(str(destination), title="Logician · pinned terminal", theme=MONOKAI)
            print(destination)
        finally:
            display.close()
            screen.app.exit()
            await task


if __name__ == "__main__":
    asyncio.run(preview())
