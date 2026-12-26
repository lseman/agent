"""Render the actual application while output, typing, resize, and cancellation overlap."""

import asyncio
from types import SimpleNamespace

from prompt_toolkit.data_structures import Size
from prompt_toolkit.input import create_pipe_input
from prompt_toolkit.output import DummyOutput

from logician.composer import TerminalScreen
from logician.ui import COMMANDS, Display, interactive


class ResizableOutput(DummyOutput):
    size = Size(rows=24, columns=80)

    def get_size(self):
        return self.size


async def until(predicate):
    async with asyncio.timeout(4):
        while not predicate():
            await asyncio.sleep(0.02)


def rows(screen):
    rendered = screen.app.renderer._last_screen
    if rendered is None:
        return []
    size = screen.app.output.get_size()
    return ["".join(rendered.data_buffer[y][x].char for x in range(size.columns))
            for y in range(size.rows)]


async def test_input_and_footer_stay_at_bottom_during_output_and_resize(tmp_path):
    output = ResizableOutput()
    display = Display(interactive=True)
    display.model = "test-model"
    interrupts = []
    with create_pipe_input() as pipe:
        screen = TerminalScreen(
            tmp_path, display.footer, COMMANDS, lambda text: None,
            lambda: interrupts.append(True) or True, lambda: None,
            terminal_input=pipe, terminal_output=output,
        )
        display.screen, display.console = screen, screen.console
        app = asyncio.create_task(screen.app.run_async())
        try:
            await until(lambda: screen.app.is_running)
            for number in range(100):
                screen.console.print(f"output line {number}")
            display.emit("turn", turn=1)
            await until(lambda: rows(screen) and "Thinking" in rows(screen)[-1])
            assert any("❯" in line for line in rows(screen)[-5:-1])
            display.emit("reasoning", text="Check the arithmetic.")
            await until(lambda: "Check the arithmetic." in "\n".join(rows(screen)))
            display.emit("text", text="A response is streaming.")
            pipe.send_text("my next draft")
            await until(lambda: "my next draft" in "\n".join(rows(screen)[-5:]))
            assert "Writing" in rows(screen)[-1]
            assert "A response is streaming." in "\n".join(rows(screen)[:-3])
            assert "Check the arithmetic." in "\n".join(rows(screen)[:-3])

            # A multiline draft grows upward; the footer remains the final row.
            pipe.send_text("\x1b\rsecond line")
            await until(lambda: "second line" in "\n".join(rows(screen)[-5:]))
            output.size = Size(rows=18, columns=60)
            screen.app._on_resize()
            await until(lambda: len(rows(screen)) == 18 and "Writing" in rows(screen)[-1])
            assert any("second line" in line for line in rows(screen)[-5:-1])

            pipe.send_text("\x03")
            await until(lambda: interrupts)
            assert "my next draft" in screen.input.text
            display.emit("tool_start", call_id="call", name="bash",
                         arguments='{"command": "run-tests"}')
            display.emit("shell_output", job_id="job", text="Tests are running\n")
            await until(lambda: "Running" in rows(screen)[-1])
            assert any("second line" in line for line in rows(screen)[-5:-1])
            assert "Tests are running" not in "\n".join(rows(screen))
            display.emit("tool_result", call_id="call", result={
                "job_id": "job", "output": "All tests passed", "running": False,
                "exit_code": 0, "truncated": False,
            })
            display.emit("meter", elapsed_seconds=1, context_characters=1000)
            display.emit("done", session_id="test", turns=1)
            await until(lambda: "Ready" in rows(screen)[-1])
            assert "1k chars" in rows(screen)[-1]
            assert screen.footer.render_info.window_height == 1
            assert "context chars" not in screen.transcript
            assert "A response is streaming." in screen.transcript
        finally:
            display.close()
            if not screen.app.is_done:
                screen.app.exit()
            await app


async def test_queued_input_and_interrupt_keep_the_application_alive(tmp_path, monkeypatch):
    from logician import ui

    display = Display(interactive=True)
    started = []
    cancelled = []
    release = asyncio.Event()
    screens = []

    class Shell:
        def __init__(self):
            self.jobs = {}

        async def close(self):
            pass

    class Agent:
        config = SimpleNamespace(
            state_dir=tmp_path, model="test-model", workspace=tmp_path, base_url="http://local/v1",
        )
        session = SimpleNamespace(id="test", messages=[], path=tmp_path / "session.jsonl")
        shell = Shell()
        ask = SimpleNamespace(handler=None)

        def messages(self):
            return []

        async def run(self, text):
            started.append(text)
            display.emit("turn", turn=1)
            try:
                await release.wait()
            except asyncio.CancelledError:
                cancelled.append(text)
                raise
            display.emit("text", text="Done")
            display.emit("meter", elapsed_seconds=1, context_characters=100)
            display.emit("done", session_id="test", turns=1)

    with create_pipe_input() as pipe:
        def factory(*args, **kwargs):
            screen = TerminalScreen(*args, **kwargs, terminal_input=pipe,
                                    terminal_output=ResizableOutput())
            screens.append(screen)
            return screen

        monkeypatch.setattr(ui, "TerminalScreen", factory)
        running = asyncio.create_task(interactive(Agent(), display))
        try:
            await until(lambda: screens and screens[0].app.is_running)
            pipe.send_text("first\n")
            await until(lambda: started == ["first"])
            await until(lambda: "Steer" in rows(screens[0])[-4])
            pipe.send_text("second\x1bq")
            await until(lambda: "Queue" in rows(screens[0])[-4])
            assert screens[0].input.text == "/queue second"
            pipe.send_text("\x1bq\n")
            await until(lambda: display.pending == 1)
            await until(lambda: "pending" in rows(screens[0])[-1])
            pipe.send_text("\x03")
            await until(lambda: started == ["first", "second"])
            assert cancelled == ["first"]
            release.set()
            await until(lambda: display.state == "ready")
            assert screens[0].app.is_running
            pipe.send_text("/exit\n")
            await asyncio.wait_for(running, 3)
        finally:
            if not running.done():
                screens[0].app.exit()
                await running


async def test_pending_image_count_and_queued_attachment_are_kept_with_the_sent_message(tmp_path, monkeypatch):
    from PIL import Image

    from logician import ui

    image_path = tmp_path / "image.png"
    Image.new("RGB", (10, 8), "red").save(image_path)
    display = Display(interactive=True)
    screens, received = [], []

    class Shell:
        jobs = ()

        async def close(self):
            pass

    class Agent:
        config = SimpleNamespace(state_dir=tmp_path, workspace=tmp_path, model="vision")
        session = SimpleNamespace(id="test", path=tmp_path / "journal.jsonl", messages=[])
        shell = Shell()
        ask = SimpleNamespace(handler=None)

        def messages(self):
            return []

        async def run(self, text, *, images=()):
            received.append((text, images))
            display.emit("done", session_id="test", turns=1)

    with create_pipe_input() as pipe:
        def factory(*args, **kwargs):
            screen = TerminalScreen(*args, **kwargs, terminal_input=pipe, terminal_output=ResizableOutput())
            screens.append(screen)
            return screen

        monkeypatch.setattr(ui, "TerminalScreen", factory)
        running = asyncio.create_task(interactive(Agent(), display))
        try:
            await until(lambda: screens and screens[0].app.is_running)
            async def clipboard(store):
                return store.add_file(image_path, tmp_path)

            monkeypatch.setattr(ui, "clipboard_image", clipboard)
            pipe.send_text("\x16")
            await until(lambda: display.pending_images == 1)
            pipe.send_text("\x1b\x7f")
            await until(lambda: display.pending_images == 0)
            pipe.send_text("\x1b[200~image.png\x1b[201~")
            await until(lambda: display.pending_images == 1)
            await until(lambda: "1 img" in rows(screens[0])[-1])
            await until(lambda: "image.png" in rows(screens[0])[-4])
            pipe.send_text("Describe it\x16")
            await until(lambda: display.pending_images == 2)
            pipe.send_text("\x1bx")
            await until(lambda: display.pending_images == 1)
            assert screens[0].input.text == "Describe it"
            pipe.send_text("\n")
            await until(lambda: received)
            assert received[0][0] == "Describe it"
            assert len(received[0][1]) == 1
            assert received[0][1][0]["width"] == 10
            assert display.pending_images == 0
            pipe.send_text("/exit\n")
            await asyncio.wait_for(running, 3)
        finally:
            if not running.done():
                screens[0].app.exit()
                await running


async def test_steering_and_take_back_wait_for_complete_tool_batch(tmp_path, monkeypatch):
    import json

    from logician import ui
    from logician.agent import Agent
    from logician.config import Config
    from logician.session import Session

    display = Display(interactive=True)
    requested, response_release = asyncio.Event(), asyncio.Event()
    tool_started, tool_release = asyncio.Event(), asyncio.Event()
    screens, requests = [], []

    class Provider:
        async def complete(self, messages, tools, emit):
            requests.append(list(messages))
            if len(requests) == 1:
                requested.set()
                await response_release.wait()
                return {"role": "assistant", "content": None, "tool_calls": [
                    {"id": str(i), "type": "function", "function": {
                        "name": "bash", "arguments": json.dumps({"command": str(i)})}}
                    for i in range(2)]}
            return {"role": "assistant", "content": "Done"}

    class Shell:
        jobs = ()

        async def execute(self, arguments):
            tool_started.set()
            await tool_release.wait()
            return {"output": arguments["command"], "exit_code": 0}

        async def close(self):
            pass

    from PIL import Image

    Image.new("RGB", (10, 8), "red").save(tmp_path / "image.png")
    config = Config("test", "http://local/v1", "local", tmp_path, tmp_path / "state", checkpoints=False)
    session = Session(config.state_dir, tmp_path)
    agent = Agent(config, session, Provider(), Shell(), display.emit)
    with create_pipe_input() as pipe:
        def factory(*args, **kwargs):
            screen = TerminalScreen(*args, **kwargs, terminal_input=pipe, terminal_output=ResizableOutput())
            screens.append(screen)
            return screen

        monkeypatch.setattr(ui, "TerminalScreen", factory)
        running = asyncio.create_task(interactive(agent, display))
        try:
            await until(lambda: screens and screens[0].app.is_running)
            pipe.send_text("first\n")
            await requested.wait()
            pipe.send_text("\x1b[200~image.png\x1b[201~")
            await until(lambda: display.pending_images == 1)
            pipe.send_text("correction\n")
            await until(lambda: display.pending == 1)
            pipe.send_text("\x1b[A")
            await until(lambda: display.pending == 0)
            assert screens[0].input.text == "correction"
            assert display.pending_images == 1
            pipe.send_text(" revised\n")
            await until(lambda: display.pending == 1)
            response_release.set()
            await tool_started.wait()
            pipe.send_text("also check tests\n")
            await until(lambda: display.pending == 2)
            assert [m["role"] for m in session.messages] == ["user"]
            pipe.send_text("/queue separate follow-up\n")
            await until(lambda: display.pending == 3)
            pipe.send_text("\x1b[A")
            await until(lambda: display.pending == 2)
            assert screens[0].input.text == "/queue separate follow-up"
            pipe.send_text(" revised\n")
            await until(lambda: display.pending == 3)
            tool_release.set()
            await until(lambda: len(requests) == 3 and display.state == "ready")
            assert [m["role"] for m in requests[1][1:]] == ["user", "assistant", "tool", "tool", "user", "user"]
            assert [m["content"] for m in requests[1][-2:]] == ["correction revised", "also check tests"]
            assert requests[1][-2]["images"][0]["name"] == "image.png"
            assert requests[2][-1]["content"] == "separate follow-up revised"
            assert display.pending == 0
            pipe.send_text("/exit\n")
            await running
        finally:
            if not running.done():
                screens[0].app.exit()
                await running
            session.close()


async def test_user_shell_shares_only_requested_output_with_next_model_message(tmp_path, monkeypatch):
    from logician import ui
    from logician.agent import Agent
    from logician.config import Config
    from logician.session import Session
    from logician.shell import Shell

    screens, requests = [], []
    display = Display(interactive=True)

    class Provider:
        async def complete(self, messages, tools, emit):
            requests.append(list(messages))
            return {"role": "assistant", "content": "Done"}

    config = Config("test", "http://local/v1", "local", tmp_path, tmp_path / "state", checkpoints=False)
    session = Session(config.state_dir, tmp_path)
    shell = Shell(tmp_path, display.emit)
    agent = Agent(config, session, Provider(), shell, display.emit)
    with create_pipe_input() as pipe:
        def factory(*args, **kwargs):
            screen = TerminalScreen(*args, **kwargs, terminal_input=pipe, terminal_output=ResizableOutput())
            screens.append(screen)
            return screen

        monkeypatch.setattr(ui, "TerminalScreen", factory)
        running = asyncio.create_task(interactive(agent, display))
        try:
            await until(lambda: screens and screens[0].app.is_running)
            pipe.send_text("!printf shared-output\n")
            await until(lambda: "will be shared" in screens[0].transcript)
            pipe.send_text("!!printf only-for-terminal\n")
            await until(lambda: "Output stays private" in screens[0].transcript)
            assert not session.messages and not requests
            pipe.send_text("Explain the output\n")
            await until(lambda: requests and display.state == "ready")
            assert "shared-output" in str(requests[0])
            assert "only-for-terminal" not in str(requests[0])
            assert requests[0][-1]["content"] == "Explain the output"
            assert "only-for-terminal" not in session.path.read_text()
            pipe.send_text("/exit\n")
            await running
        finally:
            if not running.done():
                screens[0].app.exit()
                await running
            await shell.close()
            session.close()


async def test_command_groups_expand_full_logs_with_control_o(tmp_path):
    from rich.text import Text

    log = tmp_path / "command.log"
    log.write_text("begin\n" + "middle-output\n" * 2000 + "end\n")
    with create_pipe_input() as pipe:
        screen = TerminalScreen(tmp_path, list, COMMANDS, lambda text: None, lambda: False,
                                lambda: None, terminal_input=pipe, terminal_output=ResizableOutput())
        display = Display(interactive=True)
        display.screen, display.console = screen, screen.console
        app = asyncio.create_task(screen.app.run_async())
        try:
            await until(lambda: screen.app.is_running)
            for index in range(3):
                display.emit("tool_start", call_id=str(index), name="bash", arguments='{"command":"test-command"}')
                result = {"output": "FAILURE" if index == 1 else "short preview", "exit_code": 1 if index == 1 else 0}
                if index == 0:
                    result.update(output_path=str(log), truncated=True)
                display.emit("tool_result", result=result)
            compact = Text.from_ansi(screen.visible_transcript).plain
            assert "Ran 3 tools · 1 failed" in compact
            assert "FAILURE" in compact and "short preview" not in compact
            assert "middle-output" not in compact
            pipe.send_text("\x0f")
            await until(lambda: screen.expanded_tools)
            assert "middle-output" in screen.visible_transcript
            assert "test-command" in screen.visible_transcript
            pipe.send_text("\x0f")
            await until(lambda: not screen.expanded_tools)
            assert "middle-output" not in screen.visible_transcript
        finally:
            display.close()
            screen.app.exit()
            await app


def test_resumed_history_groups_commands_and_keeps_failures_visible(tmp_path):
    import json

    messages = [
        {"role": "assistant", "content": None, "tool_calls": [
            {"id": "one", "function": {"name": "bash", "arguments": '{"command":"first"}'}},
            {"id": "two", "function": {"name": "bash", "arguments": '{"command":"second"}'}},
        ]},
        {"role": "tool", "tool_call_id": "one", "content": json.dumps({"exit_code": 0, "output": "success details"})},
        {"role": "tool", "tool_call_id": "two", "content": json.dumps({"exit_code": 1, "output": "failure details"})},
    ]
    agent = SimpleNamespace(config=SimpleNamespace(model="test", workspace=tmp_path),
                            session=SimpleNamespace(id="test", messages=messages), messages=lambda: messages)
    with create_pipe_input() as pipe:
        screen = TerminalScreen(tmp_path, list, COMMANDS, lambda text: None, lambda: False,
                                lambda: None, terminal_input=pipe, terminal_output=ResizableOutput())
        display = Display(interactive=True)
        display.screen, display.console = screen, screen.console
        display.welcome(agent)
        assert "Ran 2 tools · 1 failed" in screen.visible_transcript
        assert "failure details" in screen.visible_transcript
        assert "success details" not in screen.visible_transcript
        screen.set_expanded_tools(True)
        assert "success details" in screen.visible_transcript
        screen.begin_command("unfinished")
        screen.interrupt_command()
        assert "Command interrupted" in screen.visible_transcript


async def test_wheel_scrolls_transcript_without_recalling_history(tmp_path):
    with create_pipe_input() as pipe:
        screen = TerminalScreen(tmp_path, list, COMMANDS, lambda text: None, lambda: False,
                                lambda: None, terminal_input=pipe, terminal_output=ResizableOutput())
        screen.input.buffer.history.append_string("previous prompt")
        for index in range(80):
            screen.console.print(f"line {index}")
        app = asyncio.create_task(screen.app.run_async())
        try:
            await until(lambda: rows(screen) and "line 79" in "\n".join(rows(screen)))
            assert screen.app.mouse_support()
            bottom = screen.output.vertical_scroll
            pipe.send_text("\x1b[<64;5;4M")
            await until(lambda: screen.output.vertical_scroll == bottom - 3
                        and "line 79" not in "\n".join(rows(screen)))
            assert not screen.input.text
            assert "line 79" not in "\n".join(rows(screen))
            pipe.send_text("draft")
            await until(lambda: screen.input.text == "draft")
            pipe.send_text("\x1b[<64;5;23M")
            await until(lambda: screen.output.vertical_scroll == bottom - 6)
            screen.console.print("line 80")
            await until(lambda: screen.scroll_offset == 7)
            assert screen.output.vertical_scroll == bottom - 6
            pipe.send_text("\x1b[<65;5;4M" * 3)
            await until(lambda: "line 80" in "\n".join(rows(screen)))
            assert screen.scroll_offset == 0
            assert screen.input.text == "draft"
            pipe.send_text("\x01\x0b\x1b[A")
            await until(lambda: screen.input.text == "previous prompt")
        finally:
            if not screen.app.is_done:
                screen.app.exit()
            await app


async def test_composer_queue_toggle_and_compact_layout(tmp_path):
    output = ResizableOutput()
    submitted = []
    with create_pipe_input() as pipe:
        screen = TerminalScreen(tmp_path, list, COMMANDS, submitted.append, lambda: False,
                                lambda: None, terminal_input=pipe, terminal_output=output)
        app = asyncio.create_task(screen.app.run_async())
        try:
            await until(lambda: "Ask Logician…" in "\n".join(rows(screen)))
            screen.set_theme("light")
            pipe.send_text("x" * 80 + "\x1b\r")
            await until(lambda: "Line 2/2" in "\n".join(rows(screen)))
            assert rows(screen)[-4].startswith("   xxx")
            assert rows(screen)[-3].rstrip() == ""
            pipe.send_text("\x03")
            await until(lambda: "Ask Logician…" in "\n".join(rows(screen)))
            pipe.send_text('Read @"my folder/file.py"\x1b\rplease\x02\x1bq')
            await until(lambda: "Line 2/2" in "\n".join(rows(screen)))
            assert rows(screen)[-3].startswith("   please")
            assert rows(screen)[-4].startswith(" ❯ /queue ")
            draft = 'Read @"my folder/file.py"\nplease'
            assert screen.input.text == "/queue " + draft
            pipe.send_text("\x1bq")
            await until(lambda: screen.input.text == draft)
            assert screen.input.buffer.cursor_position == len(draft) - 1
            output.size = Size(rows=5, columns=32)
            screen.app._on_resize()
            await until(lambda: "please" in "\n".join(rows(screen)))
            assert "Alt+Enter" not in "\n".join(rows(screen))
            pipe.send_text("\r")
            await until(lambda: submitted)
            assert submitted == [draft]
        finally:
            screen.app.exit()
            await app


async def test_working_line_escape_interrupts_and_preserves_draft(tmp_path):
    busy = True
    interrupted = []

    def interrupt():
        nonlocal busy
        interrupted.append(True)
        busy = False
        return True

    with create_pipe_input() as pipe:
        screen = TerminalScreen(
            tmp_path, list, COMMANDS, lambda text: None, interrupt, lambda: None,
            terminal_input=pipe, terminal_output=ResizableOutput(),
            working=lambda: [("", " ● Working (25s · esc to interrupt)")] if busy else [],
        )
        screen.app.timeoutlen = 0.05
        app = asyncio.create_task(screen.app.run_async())
        try:
            await until(lambda: any("Working (25s" in row for row in rows(screen)))
            pipe.send_text("unfinished draft")
            await until(lambda: screen.input.text == "unfinished draft")
            pipe.send_text("\x1b")
            await until(lambda: interrupted)
            await until(lambda: not any("Working (25s" in row for row in rows(screen)))
            assert screen.input.text == "unfinished draft"
        finally:
            screen.app.exit()
            await app


async def test_command_timer_ticks_without_output_and_clears_on_finish(tmp_path, monkeypatch):
    from logician import display as rendering

    now = 100
    monkeypatch.setattr(rendering, "time", SimpleNamespace(monotonic=lambda: now))
    output = ResizableOutput()
    display = Display(interactive=True)
    with create_pipe_input() as pipe:
        screen = TerminalScreen(
            tmp_path, display.footer, COMMANDS, lambda text: None, lambda: False, lambda: None,
            working=display.working_status, terminal_input=pipe, terminal_output=output,
        )
        display.screen, display.console = screen, screen.console
        app = asyncio.create_task(screen.app.run_async())
        try:
            await until(lambda: screen.app.is_running)
            display.emit("turn", turn=1)
            now += 30
            display.emit("tool_start", call_id="a", name="bash",
                         arguments='{"command":"pytest -q tests/test_terminal.py","description":"Testing"}')
            pipe.send_text("my draft")
            await until(lambda: "my draft" in "\n".join(rows(screen)))
            assert "pytest" not in "\n".join(rows(screen))
            now += 1
            await until(lambda: "$ pytest -q tests/test_terminal.py · 1s" in "\n".join(rows(screen)))
            frame = rows(screen)
            index = next(i for i, line in enumerate(frame) if "$ pytest" in line)
            assert "Working (31s" in frame[index - 1]
            now += 1
            await until(lambda: "test_terminal.py · 2s" in "\n".join(rows(screen)))
            display.emit("shell_output", text="progress\n")
            now += 61
            output.size = Size(rows=18, columns=32)
            screen.app._on_resize()
            await until(lambda: "… · 1m 03s" in "\n".join(rows(screen)))
            assert "$ pytest" in "\n".join(rows(screen))
            display.emit("tool_result", result={"exit_code": 0, "output": ""})
            await until(lambda: "$ pytest" not in "\n".join(rows(screen)))
            assert "my draft" in "\n".join(rows(screen))
            display.emit("tool_start", call_id="user-shell", name="bash", arguments='{"command":"sleep 10"}')
            now += 3
            await until(lambda: "$ sleep 10 · 3s" in "\n".join(rows(screen)))
            display.close()
            await until(lambda: "$ sleep" not in "\n".join(rows(screen)))
        finally:
            display.close()
            screen.app.exit()
            await app


async def test_exit_offers_the_resume_command(tmp_path, monkeypatch):
    import io

    from rich.console import Console

    from logician.agent import Agent
    from logician.config import Config
    from logician.session import Session
    from logician.shell import Shell
    from logician import ui
    from test_runtime import ScriptedProvider

    config = Config("test", "http://local/v1", "local", tmp_path, tmp_path / "state", checkpoints=False)
    stream = io.StringIO()
    display = Display(interactive=True, console=Console(file=stream, width=120))
    session = Session(config.state_dir, tmp_path)
    shell = Shell(tmp_path, display.emit)
    agent = Agent(config, session, ScriptedProvider(), shell, display.emit)
    screens = []
    with create_pipe_input() as pipe:
        def factory(*args, **kwargs):
            screen = TerminalScreen(*args, **kwargs, terminal_input=pipe, terminal_output=ResizableOutput())
            screens.append(screen)
            return screen

        monkeypatch.setattr(ui, "TerminalScreen", factory)
        running = asyncio.create_task(interactive(agent, display))
        try:
            await until(lambda: screens and screens[0].app.is_running)
            pipe.send_text("/exit\n")
            await asyncio.wait_for(running, 3)
        finally:
            if not running.done():
                screens[0].app.exit()
                await running
            await shell.close()
            session.close()
    printed = stream.getvalue()
    assert f"To resume this session, run:\nlogician --resume {session.id}" in printed
