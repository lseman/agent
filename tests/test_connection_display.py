"""Recovery activity reaches the terminal and stderr without polluting stdout."""

import asyncio

import httpx2
from prompt_toolkit.input import create_pipe_input
from rich.console import Console
from test_provider import Stream
from test_terminal import ResizableOutput, rows, until
from test_ui import terminal

from logician.composer import TerminalScreen
from logician.ui import COMMANDS, Display


def test_connection_states_and_headless_output(capsys):
    display, stream = terminal()
    renderer = Console(width=160)
    display.emit("turn", turn=1)
    labels = []
    for state in ("connecting", "retrying", "waiting"):
        display.emit("connection", state=state, attempt=2, max_attempts=3,
                     delay_seconds=0.5, reason="Model HTTP 503")
        assert display.state == state
        with renderer.capture() as capture:
            renderer.print(display._live.renderable)
        labels.append(capture.get())
    display.emit("text", text="Recovered reply")
    assert display.state == "responding"
    display.emit("done")
    assert display.state == "ready" and display._live is None
    text = "\n".join(labels)
    assert "Connecting to model" in text and "retrying in 0.5s" in text
    assert "Waiting for model response" in text and "Ctrl+C to cancel" in text
    assert "Recovered reply" in stream.getvalue()
    headless = Display()
    headless.emit("connection", state="retrying", attempt=2, max_attempts=3,
                  delay_seconds=0.5, reason="Connection failed")
    captured = capsys.readouterr()
    assert captured.out == "" and "retrying in 0.5s" in captured.err


async def test_control_c_cancels_backoff_and_preserves_draft(tmp_path):
    from types import SimpleNamespace

    from logician.provider import Provider

    with create_pipe_input() as pipe:
        display = Display(interactive=True)
        tasks, requests = [], []

        def interrupt():
            tasks[0].cancel()
            return True

        screen = TerminalScreen(tmp_path, display.footer, COMMANDS, lambda text: None,
                                interrupt, lambda: None, terminal_input=pipe,
                                terminal_output=ResizableOutput())
        display.screen, display.console = screen, screen.console
        provider = Provider(SimpleNamespace(model="test", base_url="http://local/v1", api_key="local"))
        rejected = Stream([b"busy"])

        def handler(request):
            requests.append(request)
            return httpx2.Response(503, headers={"retry-after": "30"}, stream=rejected)

        await provider.client.aclose()
        provider.client = httpx2.AsyncClient(transport=httpx2.MockTransport(handler))
        app = asyncio.create_task(screen.app.run_async())
        try:
            await until(lambda: screen.app.is_running)
            tasks.append(asyncio.create_task(provider.complete([], [], display.emit)))
            await until(lambda: "retrying in 30s" in "\n".join(rows(screen)))
            assert display.state == "retrying"
            pipe.send_text("preserved draft")
            await until(lambda: screen.input.text == "preserved draft")
            pipe.send_text("\x03")
            await until(lambda: tasks[0].cancelled())
            assert rejected.closed and len(requests) == 1
            assert screen.input.text == "preserved draft"
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            display.close()
            screen.app.exit()
            await app
            await provider.close()
