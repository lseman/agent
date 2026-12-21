"""Tool groups stay compact throughout execution unless expanded."""

from prompt_toolkit.input import create_pipe_input
from prompt_toolkit.output import DummyOutput
from rich.text import Text

from logician.composer import TerminalScreen
from logician.ui import COMMANDS


def test_active_commands_stay_folded_and_keep_failure_details(tmp_path):
    with create_pipe_input() as pipe:
        screen = TerminalScreen(tmp_path, list, COMMANDS, lambda text: None, lambda: False,
                                lambda: None, terminal_input=pipe, terminal_output=DummyOutput())
        screen.begin_command(Text("first-command"), "first")
        screen.begin_command(Text("second-command"), "second")
        assert "Running 2 tools" in screen.visible_transcript
        assert "first-command" not in screen.visible_transcript
        assert "second-command" not in screen.visible_transcript
        screen.finish_command({"exit_code": 0}, Text("passed"), Text("full-success"), "first")
        assert "first-command" not in screen.visible_transcript
        assert "second-command" not in screen.visible_transcript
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


def test_streamed_output_stays_hidden_until_tools_are_expanded(tmp_path):
    from logician.ui import Display

    with create_pipe_input() as pipe:
        screen = TerminalScreen(tmp_path, list, COMMANDS, lambda text: None, lambda: False,
                                lambda: None, terminal_input=pipe, terminal_output=DummyOutput())
        display = Display(interactive=True)
        display.screen, display.console = screen, screen.console
        display.emit('tool_start', call_id='first', name='bash',
                     arguments='{"command":"example-command"}')
        display.emit('shell_output', text='streamed output\n')
        screen._content()
        assert 'Running 1 tool' in screen._rendered
        assert 'example-command' not in screen._rendered
        assert 'streamed output' not in screen._rendered
        screen.set_expanded_tools(True)
        screen._content()
        assert 'example-command' in screen._rendered
        assert 'streamed output' in screen._rendered
        screen.set_expanded_tools(False)
        display.emit('tool_result', result={'exit_code': 0, 'output': 'streamed output'})
        screen._content()
        assert 'Ran 1 tool' in screen._rendered
        assert 'example-command' not in screen._rendered
        assert 'streamed output' not in screen._rendered
        display.close()
