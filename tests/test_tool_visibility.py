"""Active commands stay visible even when completed output is folded."""

from prompt_toolkit.input import create_pipe_input
from prompt_toolkit.output import DummyOutput
from rich.text import Text

from logician.composer import TerminalScreen
from logician.ui import COMMANDS


def test_active_commands_fold_after_success_and_keep_failure_details(tmp_path):
    with create_pipe_input() as pipe:
        screen = TerminalScreen(tmp_path, list, COMMANDS, lambda text: None, lambda: False,
                                lambda: None, terminal_input=pipe, terminal_output=DummyOutput())
        screen.begin_command(Text("first-command"), "first")
        screen.begin_command(Text("second-command"), "second")
        assert "first-command" in screen.visible_transcript
        assert "second-command" in screen.visible_transcript
        screen.finish_command({"exit_code": 0}, Text("passed"), Text("full-success"), "first")
        assert "first-command" not in screen.visible_transcript
        assert "second-command" in screen.visible_transcript
        screen.finish_command({"exit_code": 1}, Text("failure-details"), Text("full-failure"), "second")
        assert "Ran 2 tools · 1 failed" in screen.visible_transcript
        assert "second-command" in screen.visible_transcript
        assert "failure-details" in screen.visible_transcript
        screen.set_expanded_tools(True)
        assert "first-command" in screen.visible_transcript
        assert "full-success" in screen.visible_transcript
        assert "full-failure" in screen.visible_transcript
        screen.set_expanded_tools(False)
        assert "first-command" not in screen.visible_transcript
        assert "failure-details" in screen.visible_transcript


def test_interrupted_command_remains_visible_in_folded_group(tmp_path):
    with create_pipe_input() as pipe:
        screen = TerminalScreen(tmp_path, list, COMMANDS, lambda text: None, lambda: False,
                                lambda: None, terminal_input=pipe, terminal_output=DummyOutput())
        screen.begin_command(Text("long-running-command"), "long")
        screen.interrupt_command()
        assert "long-running-command" in screen.visible_transcript
        assert "Command interrupted" in screen.visible_transcript
        assert "1 failed" in screen.visible_transcript
