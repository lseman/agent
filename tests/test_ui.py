import io
import json
from types import SimpleNamespace

import pytest
from prompt_toolkit.document import Document
from prompt_toolkit.utils import get_cwidth
from rich.console import Console

from logician import brand
from logician.composer import CommandCompleter, status_bar
from logician.ui import COMMANDS, Display


def terminal(width=80):
    stream = io.StringIO()
    console = Console(file=stream, width=width, color_system=None)
    return Display(interactive=True, console=console), stream


def test_rendered_markdown_and_usage_receipt():
    display, stream = terminal()
    display.emit("turn", turn=1)
    display.emit("text", text="## Result\n\n**Done**\n\n```python\nprint('hello')\n```\n")
    display.emit("usage", prompt_tokens=120, completion_tokens=30)
    display.emit("meter", context_characters=2000, elapsed_seconds=1.25)
    display.emit("done", turns=1, session_id="session")
    output = stream.getvalue()
    assert "Result" in output
    assert "print('hello')" in output
    assert "**Done**" not in output
    assert "120 in / 30 out" in output
    assert "2,000 context chars" in output
    assert display._live is None


def test_thinking_stays_visible_when_answer_arrives_and_does_not_leak_between_turns():
    display, stream = terminal()
    display.emit("turn", turn=1)
    display.emit("reasoning", text="Check the arithmetic.")
    assert display.state == "thinking"
    display.emit("text", text="**The answer is 42.**")
    assert display.state == "responding"
    display.emit("meter", elapsed_seconds=1, context_characters=100)
    output = stream.getvalue()
    assert "Check the arithmetic." in output
    assert "The answer is 42." in output
    assert "**The answer" not in output
    display.emit("turn", turn=2)
    assert not display._thinking
    display.close()


def test_headless_thinking_uses_stderr_and_keeps_stdout_clean(capsys):
    display = Display()
    display.emit("turn", turn=1)
    display.emit("reasoning", text="Check the arithmetic.")
    display.emit("text", text="42")
    display.emit("done", turns=1, session_id="test")
    captured = capsys.readouterr()
    assert captured.out == "42\n"
    assert "Thinking" not in captured.err
    assert "Check the arithmetic." in captured.err


def test_compact_tool_preview_and_exit_status():
    display, stream = terminal()
    display.emit("tool_start", call_id="call", name="bash", arguments='{"command": "run-tests"}')
    display.emit("shell_output", job_id="job", text="running\n")
    display.emit("tool_result", call_id="call", result={
        "job_id": "job", "running": False, "exit_code": 7,
        "output": "\n".join(f"line {number}" for number in range(10)), "truncated": False,
    })
    output = stream.getvalue()
    assert "run-tests" in output
    assert "line 0\n" not in output
    assert "line 9" in output
    assert "4 earlier lines hidden" in output
    assert "exit 7" in output
    assert display._live is None


def test_full_tool_output_and_invalid_arguments_are_displayed():
    display, stream = terminal()
    display.show_tools = True
    display.emit("tool_start", call_id="call", name="bash", arguments="not JSON")
    display.emit("tool_result", call_id="call", result={"error": "invalid arguments"})
    display.emit("tool_result", call_id="call", result={
        "job_id": "job", "running": False, "exit_code": 0,
        "output": "\n".join(str(number) for number in range(10)), "truncated": True,
    })
    assert "not JSON" in stream.getvalue()
    assert "invalid arguments" in stream.getvalue()
    assert "earlier lines hidden" not in stream.getvalue()
    assert "capture limit" in stream.getvalue()


def test_mcp_tool_name_and_result_are_rendered():
    display, stream = terminal()
    display.emit("tool_start", call_id="call", name="mcp__math__add", arguments='{"a": 1, "b": 2}')
    display.emit("tool_result", call_id="call", result={
        "server": "math", "tool": "add", "output": "3", "is_error": False,
        "structured_content": {"sum": 3}, "truncated": False,
    })
    assert "mcp__math__add" in stream.getvalue()
    assert "tool completed" in stream.getvalue()
    assert "job ?" not in stream.getvalue()
    assert display._live is None


def test_errors_close_live_output_and_preserve_literal_markup():
    display, stream = terminal()
    display.emit("turn", turn=1)
    display.emit("text", text="Partial response")
    display.emit("error", message="[red]literal user content[/red]")
    assert display._live is None
    assert "[red]literal user content[/red]" in stream.getvalue()


def test_jsonl_bypasses_terminal_rendering(capsys):
    display = Display(jsonl=True, interactive=True)
    display.emit("text", text="**raw markdown**")
    captured = capsys.readouterr()
    assert json.loads(captured.out) == {"version": 1, "type": "text", "text": "**raw markdown**"}
    assert not captured.err


def test_headless_text_stays_on_stdout(capsys):
    display = Display()
    display.emit("text", text="answer")
    display.emit("done", turns=1, session_id="session")
    assert capsys.readouterr().out == "answer\n"


def test_slash_completion_only_activates_for_commands():
    completer = CommandCompleter(COMMANDS)
    assert {c.text for c in completer.get_completions(Document("/co"), None)} == {
        "/copy", "/context", "/compact", "/connection", "/context-mode",
    }
    assert not list(completer.get_completions(Document("ordinary text"), None))
    assert not list(completer.get_completions(Document("/context extra"), None))


def agent_at(workspace, **config):
    return SimpleNamespace(
        config=SimpleNamespace(model="unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M", workspace=workspace,
                               base_url="http://server:8080/v1", api_key="", **config),
        session=SimpleNamespace(id="abc", messages=[]), messages=list,
    )


def test_header_handles_narrow_terminals_and_literal_workspace(tmp_path):
    display, stream = terminal(width=40)
    display.welcome(agent_at("[project]"))
    output = stream.getvalue()
    assert "Logician" in output and brand.SLOGAN in output
    assert "[project]" in output  # a literal workspace is shown as it is, not folded under ~
    assert brand.MARK[0] not in output  # too narrow for the mark beside the text


@pytest.mark.parametrize("width", [80, 110])
def test_header_draws_the_owl_beside_the_session_details(width):
    display, stream = terminal(width=width)
    display.welcome(agent_at("/tmp", reasoning_effort="high"))
    output = stream.getvalue()
    rows = output.splitlines()
    assert rows[1].startswith("  " + brand.MARK[0] + brand.GAP + "Logician")
    assert rows[3].startswith("  " + brand.MARK[2])
    assert "high · " in output and "no API key" in output


@pytest.mark.parametrize("width", [0, 1, 8, 20, 40, 60, 80, 120])
def test_status_bar_fits_one_row(width):
    fragments = status_bar(
        "running command", "unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M",
        24500, 1200, 350, 2.4, width=width,
    )
    text = "".join(text for _, text in fragments)
    assert get_cwidth(text) <= max(0, width - 1)
    assert "\n" not in text
    if width >= 40:
        assert "24.5k chars" in text
    if width >= 80:
        assert "Qwen4-35B-A3B" in text
        assert "↑1.2k ↓350 tok" in text
        assert text.index("Running") < text.index("Qwen4") < text.index("chars")


def test_status_bar_removes_repository_and_quantization_noise():
    fragments = status_bar("ready", "unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M", 1000, 0, 0, 0, 100)
    text = "".join(text for _, text in fragments)
    assert "Qwen4-35B-A3B" in text
    assert "unsloth" not in text
    assert "GGUF" not in text
    assert "UD-Q4" not in text
    assert fragments[0][0] == "class:status-ready"


def test_task_stats_clear_missing_measurements_and_reset():
    display, stream = terminal()
    display.emit("usage", prompt_tokens=100, completion_tokens=20)
    display.emit("meter", context_characters=500, elapsed_seconds=1, context_tokens=120,
                 cached_tokens=70, tokens_per_second=25)
    display.stats()
    assert "70 / 100 (70%)" in stream.getvalue()
    display.emit("meter", context_characters=500, elapsed_seconds=2)
    assert display.context_tokens is display.cached_tokens is display.tokens_per_second is None
    assert display.turns == 2
    display.reset_stats()
    assert display.token_counts() == ("?", "?")
    assert display.turns == 0


def test_status_bar_icon_stays_still(monkeypatch):
    from logician import composer

    for state in ("running command", "thinking", "responding", "calling tool", "compacting"):
        icons = []
        for now in (0, 0.125, 0.25):
            monkeypatch.setattr(composer.time, "monotonic", lambda now=now: now)
            fragments = status_bar(state, "model", 100, 0, 0, 0, width=80)
            icons.append(fragments[0][1])
            assert get_cwidth(icons[-1]) == 3
        assert icons == [" ● "] * 3
    for now in (0, 0.125):
        monkeypatch.setattr(composer.time, "monotonic", lambda now=now: now)
        assert status_bar("ready · 1 pending", "model", 100, 0, 0, 0, width=80)[0][1] == " ● "


def test_main_screen_colors_follow_the_theme():
    from logician.themes import palette

    def rgb(hex_color):
        digits = hex_color.lstrip("#")
        return "38;2;" + ";".join(str(int(digits[i:i + 2], 16)) for i in (0, 2, 4))

    def render(theme):
        stream = io.StringIO()
        console = Console(file=stream, width=80, force_terminal=True, color_system="truecolor")
        display = Display(interactive=True, console=console)
        display.theme = theme
        display.emit("tool_start", call_id="call", name="bash", arguments='{"command": "ls"}')
        display.emit("tool_result", call_id="call",
                     result={"exit_code": 0, "output": "ok", "truncated": True})
        display.close()
        return stream.getvalue()

    dracula, nord = palette("dracula"), palette("nord")
    out = render("dracula")
    assert rgb(dracula["success"]) in out  # ✓ exit line
    assert rgb(dracula["busy"]) in out     # truncation warning
    assert rgb(dracula["accent"]) in out   # tool panel title and spinner
    out = render("nord")
    assert rgb(nord["success"]) in out
    assert rgb(nord["busy"]) in out
    assert rgb(nord["accent"]) in out
    assert rgb(dracula["success"]) not in out


def test_working_status_pulses_and_hides_when_ready(monkeypatch):
    from logician import display as rendering

    display = rendering.Display(interactive=True)
    assert display.working_status() == []
    display.state = "thinking"
    display._task_started = 100
    monkeypatch.setattr(rendering.time, "monotonic", lambda: 125)
    first = display.working_status()
    assert "".join(text for _, text in first) == " ● Working (25s · esc to interrupt)"
    monkeypatch.setattr(rendering.time, "monotonic", lambda: 125.25)
    assert display.working_status()[0][0] != first[0][0]
    display.state = "ready"
    assert display.working_status() == []
