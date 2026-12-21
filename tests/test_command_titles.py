"""Readable tool titles never change execution or require newer session formats."""

import json

import pytest
from prompt_toolkit.input import create_pipe_input
from rich.text import Text
from test_runtime import ScriptedProvider, make_agent
from test_terminal import ResizableOutput

from logician.composer import TerminalScreen, status_bar
from logician.shell import Shell, tool_schema
from logician.ui import COMMANDS, Display


async def test_description_is_optional_metadata_not_shell_code(tmp_path):
    shell = Shell(tmp_path, lambda *args, **kwargs: None)
    try:
        result = await shell.execute({'command': 'printf exact', 'description': 'Explain $(touch unwanted) safely'})
        assert result['output'] == 'exact'
        assert not (tmp_path / 'unwanted').exists()
        assert (await shell.execute({'command': 'printf legacy'}))['output'] == 'legacy'
        for invalid in (None, '', 1, 'x' * 201):
            with pytest.raises(ValueError, match='description'):
                await shell.execute({'command': 'touch unwanted', 'description': invalid})
        assert not (tmp_path / 'unwanted').exists()
    finally:
        await shell.close()


def test_only_interactive_schema_offers_optional_descriptions(tmp_path):
    agent = make_agent(tmp_path, ScriptedProvider())
    try:
        assert 'description' not in agent._tools()[0]['function']['parameters']['properties']
        agent.ask.handler = lambda *args: None
        params = agent._tools()[0]['function']['parameters']
        assert 'description' in params['properties'] and 'description' not in params['required']
        assert 'description' not in tool_schema()['function']['parameters']['properties']
    finally:
        agent.session.close()


def test_titles_show_in_expanded_steps_and_footer_but_commands_stay_available(tmp_path):
    with create_pipe_input() as pipe:
        display = Display(interactive=True)
        screen = TerminalScreen(tmp_path, display.footer, COMMANDS, lambda text: None,
                                lambda: False, lambda: None, terminal_input=pipe, terminal_output=ResizableOutput())
        display.screen, display.console = screen, screen.console
        display.emit('tool_start', call_id='test', name='bash', arguments=json.dumps({
            'command': 'python -m pytest tests/test_parser.py', 'description': 'Run parser tests',
        }))
        assert display.activity == 'Run parser tests'
        assert 'Run parser tests' in ''.join(text for _, text in display.footer())
        display.emit('tool_result', result={'exit_code': 0, 'output': 'passed'})
        assert 'Run parser tests' not in Text.from_ansi(screen.visible_transcript).plain
        # The purpose stays in the footer across the next model request.
        display.emit('turn', turn=2)
        assert display.activity == 'Run parser tests'
        screen.set_expanded_tools(True)
        assert 'Run parser tests' in Text.from_ansi(screen.visible_transcript).plain
        item = screen._blocks[0]['commands'][0]
        item['expanded'] = True
        assert 'python -m pytest tests/test_parser.py' in Text.from_ansi(screen.visible_transcript).plain
        display.emit('done', session_id='test', turns=2)
        assert display.activity is None
        display.close()


def test_long_title_keeps_narrow_footer_within_terminal_width():
    from prompt_toolkit.utils import get_cwidth

    for width in (5, 24, 40, 80):
        result = status_bar('running command', 'test-model', 100, 1, 1, 1,
                            width=width, activity='Run the complete multilingual 漢字 parser checks')
        assert get_cwidth(''.join(text for _, text in result)) <= width


def test_warning_between_start_and_finish_does_not_expand_or_orphan_tool(tmp_path):
    with create_pipe_input() as pipe:
        display = Display(interactive=True)
        screen = TerminalScreen(tmp_path, display.footer, COMMANDS, lambda text: None,
                                lambda: False, lambda: None, terminal_input=pipe, terminal_output=ResizableOutput())
        display.screen, display.console = screen, screen.console
        display.emit('tool_start', call_id='test', name='bash',
                     arguments='{"command":"private-command","description":"Run checks"}')
        display.emit('trace_warning', message='Trace reached its size limit')
        display.emit('tool_result', result={'exit_code': 0, 'output': 'private-output'})
        text = Text.from_ansi(screen.visible_transcript).plain
        assert 'Ran 1 tool' in text
        assert 'private-command' not in text and 'private-output' not in text
        assert screen._blocks[0]['commands'][0]['result']['exit_code'] == 0
        display.close()


@pytest.mark.parametrize('width', [36, 80])
async def test_command_title_stays_visible_between_requests_without_flashing_details(tmp_path, width):
    from test_terminal import rows, until
    from test_terminal_regressions import terminal

    async with terminal(tmp_path, width=width) as (screen, display, _pipe, _output):
        frames = []
        screen.app.after_render += lambda app: frames.append(rows(screen))
        display.emit('turn', turn=1)
        display.emit('tool_start', call_id='title', name='bash', arguments=json.dumps({
            'command': 'secret-command', 'description': 'Checks',
        }))
        await until(lambda: 'Checks' in rows(screen)[-1])
        display.emit('shell_output', text='secret-output\n')
        version = screen._version
        await until(lambda: screen._cache_key[0] >= version)
        display.emit('tool_result', result={'exit_code': 0, 'output': 'secret-output'})
        await until(lambda: 'Ran 1 tool' in '\n'.join(rows(screen)))
        assert 'Checks' in rows(screen)[-1]
        display.emit('turn', turn=2)
        await until(lambda: 'Thinking' in rows(screen)[-1])
        assert 'Checks' in rows(screen)[-1]
        assert all('secret-command' not in '\n'.join(frame) and
                   'secret-output' not in '\n'.join(frame) for frame in frames)
