"""Retry resumes a failed request boundary without repeating committed side effects."""

import asyncio
from types import SimpleNamespace

import httpx2
import pytest
from prompt_toolkit.input import create_pipe_input
from test_runtime import tool_call
from test_terminal import ResizableOutput

from logician.agent import Agent
from logician.composer import TerminalScreen
from logician.session import Session
from logician.shell import Shell
from logician.ui import COMMANDS, Display


class Provider:
    def __init__(self, *responses):
        self.responses = iter(responses)
        self.requests = []

    async def complete(self, messages, tools, emit):
        self.requests.append(messages)
        response = next(self.responses)
        if isinstance(response, BaseException):
            emit('text', text='Unfinished response that should disappear')
            raise response
        return response


def agent_for(tmp_path, provider, emit=lambda *a, **k: None, session_id=None):
    session = Session(tmp_path / 'state', tmp_path, session_id)
    shell = Shell(tmp_path, emit)
    config = SimpleNamespace(workspace=tmp_path, max_turns=5)
    return Agent(config, session, provider, shell, emit)


async def test_retry_preserves_completed_tools_and_does_not_duplicate_user_message(tmp_path):
    provider = Provider(tool_call('printf once >> count.txt'), httpx2.ReadError('lost stream'),
                        {'role': 'assistant', 'content': 'Recovered'})
    agent = agent_for(tmp_path, provider)
    try:
        with pytest.raises(httpx2.ReadError):
            await agent.run('Append once and report')
        assert (tmp_path / 'count.txt').read_text() == 'once'
        failed_request = provider.requests[-1]
        assert failed_request[-1]['role'] == 'tool'
        assert agent.session.retry_available
        await agent.retry()
        assert provider.requests[-1] == failed_request
        assert (tmp_path / 'count.txt').read_text() == 'once'
        assert sum(message['role'] == 'user' for message in agent.session.messages) == 1
        assert not agent.session.retry_available
        with pytest.raises(ValueError, match='No failed'):
            await agent.retry()
    finally:
        await agent.shell.close()
        agent.session.close()


async def test_retry_state_survives_process_resume(tmp_path):
    agent = agent_for(tmp_path, Provider(RuntimeError('incomplete stream')))
    try:
        with pytest.raises(RuntimeError):
            await agent.run('Original request')
        session_id = agent.session.id
    finally:
        await agent.shell.close()
        agent.session.close()
    resumed = agent_for(tmp_path, Provider({'role': 'assistant', 'content': 'Recovered'}), session_id=session_id)
    try:
        assert resumed.session.retry_available
        await resumed.retry()
        assert [m['content'] for m in resumed.session.messages if m['role'] == 'user'] == ['Original request']
    finally:
        await resumed.shell.close()
        resumed.session.close()


async def test_new_input_invalidates_previous_retry(tmp_path):
    agent = agent_for(tmp_path, Provider(RuntimeError('failed')))
    try:
        with pytest.raises(RuntimeError):
            await agent.run('Old task')
        agent.add_input('New task')
        with pytest.raises(ValueError, match='No failed'):
            await agent.retry()
    finally:
        await agent.shell.close()
        agent.session.close()


async def test_interruption_during_a_tool_is_not_retried_as_a_model_failure(tmp_path):
    started = asyncio.Event()
    emit = lambda kind, **data: started.set() if kind == 'shell_output' else None
    agent = agent_for(tmp_path, Provider(tool_call('printf ready; sleep 30')), emit)
    task = asyncio.create_task(agent.run('Work'))
    try:
        await asyncio.wait_for(started.wait(), 2)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert not agent.session.retry_available
        with pytest.raises(ValueError, match='No failed'):
            await agent.retry()
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        await agent.shell.close()
        agent.session.close()


async def test_failed_stream_is_discarded_from_terminal_but_previous_work_stays(tmp_path):
    with create_pipe_input() as pipe:
        display = Display(interactive=True)
        screen = TerminalScreen(tmp_path, display.footer, COMMANDS, lambda *a: None,
                                lambda: False, lambda: None, terminal_input=pipe, terminal_output=ResizableOutput())
        display.screen, display.console = screen, screen.console
        provider = Provider(tool_call('printf completed'), RuntimeError('stream failed'),
                            {'role': 'assistant', 'content': 'Recovered'})
        agent = agent_for(tmp_path, provider, display.emit)
        try:
            screen.input.text = 'unsent draft'
            with pytest.raises(RuntimeError):
                await agent.run('Work')
            display.emit('error', message='stream failed')
            assert 'Unfinished response' not in screen.visible_transcript
            assert 'Ran 1 tool' in screen.visible_transcript
            assert '/retry' in screen.visible_transcript
            await agent.retry()
            assert screen.input.text == 'unsent draft'
            assert 'Unfinished response' not in screen.visible_transcript
        finally:
            display.close()
            await agent.shell.close()
            agent.session.close()


def test_invalid_binding_does_not_poison_the_journal_or_store_secrets(tmp_path):
    session = Session(tmp_path, tmp_path)
    before = session.path.read_bytes()
    try:
        with pytest.raises(ValueError):
            session.bind_config({'name': 'bad', 'config': {'model': 'm', 'base_url': 'http://local/v1',
                                                         'api_key': 'never-store-this'}}, 'auto')
        with pytest.raises(ValueError):
            session.set_retry_available('yes')
        assert session.path.read_bytes() == before
    finally:
        session.close()
