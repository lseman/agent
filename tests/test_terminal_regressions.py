"""Check rendered terminal frames through tool, diff, resize, and theme transitions."""

import asyncio
from contextlib import asynccontextmanager

import pytest
from prompt_toolkit.data_structures import Size
from prompt_toolkit.input import create_pipe_input
from rich.text import Text
from test_terminal import ResizableOutput, rows, until
from test_tool_disclosures import click

from logician.composer import TerminalScreen
from logician.ui import COMMANDS, Display


@asynccontextmanager
async def terminal(tmp_path, *, theme="dark", width=80, height=28):
    output = ResizableOutput()
    output.size = Size(rows=height, columns=width)
    display = Display(interactive=True)
    display.theme = theme
    with create_pipe_input() as pipe:
        screen = TerminalScreen(tmp_path, display.footer, COMMANDS, lambda text: None,
                                lambda: False, lambda: None, theme=theme,
                                terminal_input=pipe, terminal_output=output)
        display.screen, display.console = screen, screen.console
        app = asyncio.create_task(screen.app.run_async())
        try:
            await until(lambda: screen.app.is_running and bool(rows(screen)))
            yield screen, display, pipe, output
        finally:
            display.close()
            if not screen.app.is_done:
                screen.app.exit()
            await app


@pytest.mark.parametrize("theme,width", [("dark", 80), ("light", 80), ("dark", 36), ("light", 36)])
async def test_compact_tools_never_flash_details_in_any_frame(tmp_path, theme, width):
    async with terminal(tmp_path, theme=theme, width=width) as (screen, display, pipe, _output):
        frames = []
        screen.app.after_render += lambda app: frames.append(rows(screen))
        pipe.send_text("unfinished draft")
        await until(lambda: screen.input.text == "unfinished draft")
        for index in range(1, 4):
            display.emit("tool_start", call_id=str(index), name="bash",
                         arguments='{"command":"secret-command"}')
            await until(lambda index=index: f"Running {index} tool" in "\n".join(rows(screen)))
            display.emit("shell_output", text="secret-output\n")
            version = screen._version
            await until(lambda version=version: screen._cache_key[0] >= version)
            display.emit("tool_result", result={"exit_code": 0, "output": "secret-output"})
            await until(lambda index=index: f"Ran {index} tool" in "\n".join(rows(screen)))
        assert frames
        header_rows = []
        for frame in frames:
            text = "\n".join(frame)
            assert "secret-command" not in text
            assert "secret-output" not in text
            assert "Running command" not in text
            header_rows.extend(y for y, line in enumerate(frame)
                               if "▸ Running " in line or "▸ Ran " in line)
        assert len(set(header_rows)) == 1
        await click(pipe, screen, "Ran 3 tools")
        await until(lambda: "secret-command" in "\n".join(rows(screen)))
        assert screen.input.text == "unfinished draft"


async def test_reading_position_survives_changes_above_below_and_resize(tmp_path):
    async with terminal(tmp_path) as (screen, _display, pipe, output):
        screen.print_block("thinking", Text("Earlier reasoning\n" * 5))
        screen.begin_command(Text("earlier-command"), "earlier")
        screen.finish_command({"exit_code": 0}, Text("preview"), Text("earlier output\n" * 15))
        for index in range(90):
            screen.console.print(f"reading line {index:03}")
        await until(lambda: "reading line 089" in "\n".join(rows(screen)))
        pipe.send_text("\x1b[5~")  # Page Up.
        await until(lambda: screen.scroll_offset > 0 and "reading line 089" not in "\n".join(rows(screen)))
        anchor = rows(screen)[0].strip()
        assert anchor.startswith("reading line")

        async def settle():
            version = screen._version
            await until(lambda version=version: screen._cache_key[0] >= version)
            await until(lambda: rows(screen)[0].strip() == anchor)

        screen.console.print("new output below the reading position")
        await settle()
        screen.set_expanded_tools(True)  # Inserts output above the viewport.
        await settle()
        screen.set_hidden("thinking", True)  # Removes content above the viewport.
        await settle()
        output.size = Size(rows=34, columns=48)
        screen.app._on_resize()
        await until(lambda: len(rows(screen)) == 34)
        await settle()
        pipe.send_text("draft while reading")
        await until(lambda: screen.input.text == "draft while reading")
        assert rows(screen)[0].strip() == anchor
        pipe.send_text("\x1b[1;5F")  # Ctrl+End resumes following.
        await until(lambda: screen.scroll_offset == 0)
        await until(lambda: "new output below" in "\n".join(rows(screen)))


async def test_diff_context_wrapping_resize_and_theme_use_real_cells(tmp_path, monkeypatch):
    monkeypatch.delenv("NO_COLOR", raising=False)
    saved = tmp_path / "example.diff"
    saved.write_text('--- before/demo.py\n+++ after/demo.py\n@@ -1,4 +1,4 @@\n'
                     ' context before\n-old value\n+' + 'new value ' * 7 + 'TAIL\n'
                     ' context after\n context end\n')
    change = {"path": "demo.py", "kind": "edited", "added": 1, "removed": 1,
              "diff_path": str(saved)}
    async with terminal(tmp_path, width=48, height=30) as (screen, display, pipe, output):
        display.emit("tool_start", call_id="edit", name="bash", arguments='{"command":"edit"}')
        display.emit("tool_result", result={"exit_code": 0, "file_changes": [change]})
        await until(lambda: "Show details" in "\n".join(rows(screen)))
        compact = "\n".join(rows(screen))
        assert "+new value" in compact
        assert "context before" not in compact
        assert "TAIL" not in compact
        assert "3 context lines hidden" in compact
        await click(pipe, screen, "Show details")
        await until(lambda: "TAIL" in "\n".join(rows(screen)))
        assert "context before" in "\n".join(rows(screen))
        assert "Hide details" in "\n".join(rows(screen))
        assert screen.scroll_offset == 0  # Small expansions should keep following output.

        def assert_colors(added, removed):
            frame = rows(screen)
            rendered = screen.app.renderer._last_screen
            for needle, background in [("+new value", added), ("-old value", removed)]:
                y = next(y for y, line in enumerate(frame) if needle in line)
                # Verify background survives Rich -> ANSI -> prompt_toolkit -> actual cells,
                # including row padding at the terminal edge.
                for x in (0, frame[y].index(needle), output.size.columns - 1):
                    assert f"bg:{background}" in rendered.data_buffer[y][x].style

        assert_colors("#203c2b", "#49272b")
        screen.set_theme("light")
        version = screen._version
        await until(lambda version=version: screen._cache_key[0] >= version)
        assert_colors("#dcfce7", "#ffe4e6")
        output.size = Size(rows=30, columns=32)
        screen.app._on_resize()
        await until(lambda: screen._cache_key[1] == 32)
        assert "TAIL" in "\n".join(rows(screen))
        assert_colors("#dcfce7", "#ffe4e6")
        await click(pipe, screen, "Hide details")
        await until(lambda: "Show details" in "\n".join(rows(screen)))
        assert "TAIL" not in "\n".join(rows(screen))


async def test_global_tool_expansion_keeps_header_and_collapse_resumes_following(tmp_path):
    async with terminal(tmp_path) as (screen, display, pipe, _output):
        display.emit("tool_start", call_id="large", name="bash", arguments='{"command":"large-command"}')
        display.emit("tool_result", result={"exit_code": 0, "output": "long output\n" * 100})
        await until(lambda: "Ran 1 tool" in "\n".join(rows(screen)))
        pipe.send_text("\x0f")
        await until(lambda: "long output" in "\n".join(rows(screen)))
        assert "Ran 1 tool" in "\n".join(rows(screen))
        assert screen.scroll_offset > 0
        pipe.send_text("\x0f")
        await until(lambda: "long output" not in "\n".join(rows(screen)))
        assert screen.scroll_offset == 0
        screen.console.print("following new output")
        await until(lambda: "following new output" in "\n".join(rows(screen)))


async def test_batched_mouse_wheel_events_accumulate_before_the_next_frame(tmp_path):
    async with terminal(tmp_path) as (screen, _display, pipe, _output):
        for index in range(90):
            screen.console.print(f"wheel line {index:03}")
        await until(lambda: "wheel line 089" in "\n".join(rows(screen)))
        top = int(rows(screen)[0].split()[-1])
        pipe.send_text("\x1b[<64;5;4M" * 3)
        await until(lambda: rows(screen)[0].strip() == f"wheel line {top - 9:03}")
        pipe.send_text("\x1b[<65;5;4M" * 2)
        await until(lambda: rows(screen)[0].strip() == f"wheel line {top - 3:03}")
