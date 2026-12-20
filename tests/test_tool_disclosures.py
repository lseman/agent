"""Exercise disclosures through real terminal mouse input and layout."""

import asyncio

from prompt_toolkit.input import create_pipe_input
from test_terminal import ResizableOutput, rows, until

from logician.composer import TerminalScreen
from logician.ui import COMMANDS, Display


async def click(pipe, screen, label):
    await until(lambda: screen._cache_key and screen._cache_key[0] == screen._version)
    await until(lambda: any(label in line for line in rows(screen)))
    y, line = next((y, line) for y, line in enumerate(rows(screen)) if label in line)
    x = line.index(label) + 1
    pipe.send_text(f"\x1b[<0;{x};{y + 1}M\x1b[<0;{x};{y + 1}m")


def test_clicking_plain_text_tool_output_and_live_text_has_no_handler(tmp_path):
    from prompt_toolkit.data_structures import Point
    from prompt_toolkit.mouse_events import MouseButton, MouseEvent, MouseEventType
    from rich.text import Text

    with create_pipe_input() as pipe:
        screen = TerminalScreen(tmp_path, list, COMMANDS, lambda text: None, lambda: False,
                                lambda: None, terminal_input=pipe, terminal_output=ResizableOutput())
        screen.console.print("ordinary reply")
        screen.begin_command(Text("example-command"), "example")
        screen.finish_command({"exit_code": 0}, Text("preview"), Text("tool output"), "example")
        screen.set_expanded_tools(True)
        screen.show_live(Text("streaming reply"))
        for query in ("", "output"):
            screen.find(query)
            control = screen.output.content
            control._fragment_cache.clear()  # Simulate the next terminal render.
            content = control.create_content(80, 24)
            for label in ("ordinary reply", "tool output", "streaming reply"):
                y = next(y for y in range(content.line_count)
                         if label in "".join(part[1] for part in content.get_line(y)))
                for event_type in (MouseEventType.MOUSE_DOWN, MouseEventType.MOUSE_UP):
                    result = control.mouse_handler(MouseEvent(Point(1, y), event_type,
                                                              MouseButton.LEFT, frozenset()))
                    assert result is NotImplemented
        assert screen.app.layout.has_focus(screen.input)


async def test_click_group_then_individual_tools_and_preserve_draft(tmp_path):
    with create_pipe_input() as pipe:
        output = ResizableOutput()
        screen = TerminalScreen(tmp_path, list, COMMANDS, lambda text: None, lambda: False,
                                lambda: None, terminal_input=pipe, terminal_output=output)
        display = Display(interactive=True)
        display.screen, display.console = screen, screen.console
        for name in ("first", "second"):
            display.emit("tool_start", call_id=name, name="bash",
                         arguments='{"command":"' + name + '-command"}')
            display.emit("tool_result", result={"exit_code": 0, "output": name + "-details"})
        screen.console.print("An answer between groups.")
        display.emit("tool_start", call_id="third", name="custom_tool",
                     arguments='{"file":"third-file"}')
        display.emit("tool_result", result={"output": "third-details"})
        app = asyncio.create_task(screen.app.run_async())
        try:
            await until(lambda: screen.app.is_running)
            pipe.send_text("unfinished draft")
            await until(lambda: screen.input.text == "unfinished draft")
            await click(pipe, screen, "Ran 2 tools")
            await until(lambda: "first-command" in screen.visible_transcript)
            assert "first-details" not in screen.visible_transcript
            assert "third-file" not in screen.visible_transcript
            await click(pipe, screen, "first-command")
            await until(lambda: "first-details" in screen.visible_transcript)
            assert "second-details" not in screen.visible_transcript
            await click(pipe, screen, "second-command")
            await until(lambda: "second-details" in screen.visible_transcript)
            await click(pipe, screen, "first-command")
            await until(lambda: "first-details" not in screen.visible_transcript)
            assert "second-details" in screen.visible_transcript
            await click(pipe, screen, "Ran 2 tools")
            await until(lambda: "second-command" not in screen.visible_transcript)
            await click(pipe, screen, "Ran 2 tools")
            await until(lambda: "second-details" in screen.visible_transcript)
            # Resizing, filtering and search retain the same handlers.
            output.size = type(output.size)(rows=30, columns=44)
            screen.app._on_resize()
            screen.find("second-command")
            await click(pipe, screen, "second-command")
            await until(lambda: "second-details" not in screen.visible_transcript)
            screen.set_hidden("tool", True)
            assert "Ran 2 tools" not in screen.visible_transcript
            screen.set_hidden("tool", False)
            assert "Ran 2 tools" in screen.visible_transcript
            await click(pipe, screen, "Ran 1 tool")
            await click(pipe, screen, "custom_tool")
            await until(lambda: "third-details" in screen.visible_transcript)
            assert screen.input.text == "unfinished draft"
            assert screen.app.layout.has_focus(screen.input)
        finally:
            display.close()
            screen.app.exit()
            await app


async def test_large_tool_expansion_keeps_header_on_screen(tmp_path):
    from rich.text import Text

    with create_pipe_input() as pipe:
        screen = TerminalScreen(tmp_path, list, COMMANDS, lambda text: None, lambda: False,
                                lambda: None, terminal_input=pipe, terminal_output=ResizableOutput())
        for index in range(50):
            screen.console.print(f"old line {index}")
        screen.begin_command(Text("long-command"), "long")
        screen.finish_command({"exit_code": 0}, Text("preview"), Text("output\n" * 100), "long")
        app = asyncio.create_task(screen.app.run_async())
        try:
            await until(lambda: screen.app.is_running)
            await click(pipe, screen, "Ran 1 tool")
            await click(pipe, screen, "long-command")
            await until(lambda: "output\n" in screen.visible_transcript)
            await until(lambda: any("long-command" in line for line in rows(screen)))
            await until(lambda: screen._cache_key[0] == screen._version)
            top = screen.output.vertical_scroll
            pipe.send_text("\x1b[<65;5;4M")
            await until(lambda: screen.output.vertical_scroll > top)
            await click(pipe, screen, "long-command")
            await until(lambda: "output\n" not in screen.visible_transcript)
            assert "old line 49" in screen.visible_transcript
        finally:
            screen.app.exit()
            await app
