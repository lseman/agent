"""Explicit context policy separates routine compaction from overflow recovery."""

import pytest
from test_auto_context import add_history
from test_auto_context import agent as context_fixture

from logician.provider import RequestError

agent = context_fixture


async def test_model_mode_keeps_fitting_history_without_routine_summaries(agent):
    agent.config.context_mode = 'model'
    agent.session.append([{'role': 'user', 'content': 'Earlier decision'}])
    agent.session.append([{'role': 'assistant', 'content': 'Recorded'}])
    await agent.run('Continue')
    assert len(agent.provider.requests) == 1
    assert agent.provider.requests[0][1]
    assert 'Earlier decision' in str(agent.provider.requests[0][0])


async def test_model_mode_summarizes_only_as_last_resort_before_local_overflow(agent):
    agent.config.context_mode = 'model'
    agent.config.auto_compact = False  # An explicit policy takes precedence over the legacy switch.
    add_history(agent.session)
    await agent.run('Continue')
    assert len(agent.provider.requests) >= 2
    assert all(not tools for _, tools in agent.provider.requests[:-1])
    assert agent.provider.requests[-1][1]
    assert any(name == 'context_overflow' for name, _ in agent.events)
    assert agent.session.pending_rollback is None
    assert 'old work' in str(agent.session.history())


async def test_manual_mode_stops_and_allows_manual_compact_then_retry(agent):
    agent.config.context_mode = 'manual'
    add_history(agent.session)
    with pytest.raises(ValueError, match='prompt budget'):
        await agent.run('Continue')
    assert not agent.provider.requests and agent.session.retry_available
    await agent.compact()
    await agent.retry()
    assert len(agent.provider.requests) >= 2
    assert all(not tools for _, tools in agent.provider.requests[:-1])
    assert agent.provider.requests[-1][1]
    assert sum(m.get('content') == 'Continue' for m in agent.session.history()) == 1


@pytest.mark.parametrize('known_window', [True, False])
@pytest.mark.parametrize('reject_again', [True, False])
async def test_model_mode_recovers_once_from_server_overflow_and_rolls_back_rejection(agent, known_window, reject_again):
    agent.config.context_mode = 'model'
    agent.provider.context_limit = 16000 if known_window else None
    add_history(agent.session)
    original = list(agent.session.messages)
    complete = agent.provider.complete
    calls = []

    async def rejecting(messages, tools, emit):
        calls.append((messages, tools))
        if tools and (len(calls) == 1 or reject_again):
            raise RequestError(400, 'context_length_exceeded')
        return await complete(messages, tools, emit)

    agent.provider.complete = rejecting
    if reject_again:
        with pytest.raises(RequestError):
            await agent.run('Continue')
        assert agent.session.messages[:len(original)] == original
        assert agent.session.retry_available
    else:
        await agent.run('Continue')
    assert [bool(tools) for _, tools in calls] == [True, False, True]
    assert agent.session.pending_rollback is None


async def test_manual_mode_does_not_recover_from_http_overflow(agent):
    agent.config.context_mode = 'manual'
    agent.provider.context_limit = 16000
    add_history(agent.session)
    calls = []

    async def reject(messages, tools, emit):
        calls.append((messages, tools))
        raise RequestError(400, 'context_length_exceeded')

    agent.provider.complete = reject
    with pytest.raises(RequestError):
        await agent.run('Continue')
    assert len(calls) == 1 and calls[0][1]
