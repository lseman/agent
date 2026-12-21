"""Diagnostic recording is optional, bounded, redacted, and safe to replay offline."""

import asyncio
import json

import httpx2
import pytest
from test_provider import Stream, event, response
from test_provider import adapter as transport_fixture

from logician.trace import Trace, main, records, replay

adapter = transport_fixture


async def test_provider_trace_captures_effective_requests_retries_usage_and_responses(adapter, tmp_path):
    requests = []

    def handler(request):
        requests.append(json.loads(request.content))
        if len(requests) == 1:
            return httpx2.Response(503, headers={'retry-after': '0'})
        return response(Stream([event({'content': 'done'}, 'stop'),
                                event(usage={'prompt_tokens': 12, 'completion_tokens': 2}),
                                b'data: [DONE]\n\n']))

    provider = await adapter(handler)
    path = tmp_path / 'traces' / 'session.jsonl'
    provider.trace = Trace(path, secrets=('secret',))
    provider.reasoning_effort = 'low'
    provider.context_limit = 4096
    await provider.complete([{'role': 'user', 'content': 'test'}], [], lambda *a, **k: None)
    observed = list(records(path))
    sent = [record for record in observed if record['kind'] == 'request']
    assert [record['payload'] for record in sent] == requests
    assert len({record['request_id'] for record in sent}) == 2
    assert [record['settings']['attempt'] for record in sent] == [1, 2]
    outcomes = [record for record in observed if record['kind'] == 'response']
    assert [record['status'] for record in outcomes] == ['http_error', 'ok']
    assert outcomes[-1]['message'] == {'role': 'assistant', 'content': 'done'}
    assert outcomes[-1]['elapsed_seconds'] >= 0
    assert any(record.get('event') == 'usage' for record in observed)
    assert any(record.get('data', {}).get('state') == 'retrying' for record in observed)
    assert 'authorization' not in path.read_text().lower()
    assert path.stat().st_mode & 0o777 == 0o600
    assert path.parent.stat().st_mode & 0o777 == 0o700


async def test_disabled_provider_has_no_trace_side_effects(adapter, tmp_path):
    provider = await adapter(lambda request: response(Stream([event({'content': 'ok'}, 'stop'),
                                                             b'data: [DONE]\n\n'])))
    await provider.complete([], [], lambda *a, **k: None)
    assert provider.trace is None
    assert not list(tmp_path.glob('**/*trace*'))


def test_redaction_covers_credentials_urls_argument_json_and_inline_images(tmp_path):
    path = tmp_path / 'trace.jsonl'
    trace = Trace(path, secrets=('actual-api-key',))
    request_id = trace.request({
        'messages': [{'content': 'The key is actual-api-key. Authorization: Bearer arbitrary-token'}],
        'image_url': {'url': 'data:image/png;base64,c2VjcmV0'},
        'arguments': json.dumps({'api_key': 'another-key', 'nested': {'password': 'private'}}),
        'refresh_token': 'refresh-credential',
    }, endpoint='https://user:password@service/v1/chat?api_key=url-secret', settings={})
    trace.finish(request_id, status='ok', message={'content': 'actual-api-key'})
    text = path.read_text()
    for secret in ('actual-api-key', 'arbitrary-token', 'another-key', 'private',
                   'refresh-credential', 'c2VjcmV0', 'url-secret', 'user:password'):
        assert secret not in text
    request = next(records(path))
    assert request['endpoint'] == 'https://service/v1/chat'
    assert request['payload']['image_url']['url'] == '[image data omitted]'
    assert json.loads(request['payload']['arguments'])['api_key'] == '[redacted]'


async def test_stream_error_and_cancellation_are_recorded_without_retries(adapter, tmp_path):
    provider = await adapter(lambda request: response(Stream([event({'content': 'partial'})])))
    path = tmp_path / 'trace.jsonl'
    provider.trace = Trace(path)
    with pytest.raises(RuntimeError, match='Incomplete'):
        await provider.complete([], [], lambda *a, **k: None)
    failed = [r for r in records(path) if r['kind'] == 'response'][-1]
    assert failed['status'] == 'error' and failed['partial_output']['text'] == 'partial'

    started = asyncio.Event()

    class WaitingStream(httpx2.AsyncByteStream):
        async def __aiter__(self):
            started.set()
            await asyncio.Event().wait()
            yield b''

    provider = await adapter(lambda request: response(WaitingStream()))
    provider.trace = Trace(path)
    task = asyncio.create_task(provider.complete([], [], lambda *a, **k: None))
    await asyncio.wait_for(started.wait(), 1)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    observed = list(records(path))
    assert [r for r in observed if r['kind'] == 'response'][-1]['status'] == 'cancelled'
    assert len([r for r in observed if r['kind'] == 'request']) == 2


def test_trace_limits_keep_valid_json_and_warn_once_without_stopping_execution(tmp_path, monkeypatch):
    import logician.trace as module

    monkeypatch.setattr(module, 'RECORD_LIMIT', 500)
    path, warnings = tmp_path / 'trace.jsonl', []
    trace = Trace(path, limit=700, emit=lambda *a, **k: warnings.append((a, k)))
    trace.record('large', payload='x' * 1000)
    trace.record('event', payload='a' * 350)
    trace.record('event', payload='b' * 350)
    trace.record('event', payload='more')
    observed = list(records(path))
    assert observed[0]['omitted']
    assert len(warnings) == 1 and trace.disabled
    assert path.stat().st_size <= 700


def test_resuming_trace_repairs_torn_append_and_retains_previous_requests(tmp_path):
    path = tmp_path / 'trace.jsonl'
    trace = Trace(path)
    first = trace.request({}, endpoint='http://local/v1', settings={})
    trace.finish(first, status='ok')
    with path.open('ab') as stream:
        stream.write(b'{"partial":')
    trace = Trace(path)
    second = trace.request({'model': 'other'}, endpoint='http://local/v1', settings={})
    trace.finish(second, status='ok')
    assert len(list(records(path))) == 4
    assert first != second


def test_replay_and_cli_treat_recorded_commands_as_inert_data(tmp_path, capsys, monkeypatch):
    path, target = tmp_path / 'trace.jsonl', tmp_path / 'must-not-exist'
    trace = Trace(path)
    request_id = trace.request({'model': 'test'}, endpoint='http://local/v1', settings={})
    trace.finish(request_id, status='ok', message={'role': 'assistant', 'tool_calls': [{
        'id': 'tool', 'function': {'name': 'bash', 'arguments': json.dumps({'command': f'touch {target}'})}
    }]})

    def forbidden(*args, **kwargs):
        raise AssertionError('Replay must not execute anything')

    monkeypatch.setattr('subprocess.Popen', forbidden)
    monkeypatch.setattr('asyncio.create_subprocess_exec', forbidden)
    assert list(replay(path)) == list(records(path))
    assert main(['replay', str(path)]) == 0
    assert 'touch' in capsys.readouterr().out
    assert not target.exists()
    assert main(['inspect', str(path)]) == 0
    assert json.loads(capsys.readouterr().out)['incomplete_requests'] == 0
    path.write_text('{"version": 999, "kind": "request"}\n')
    assert main(['inspect', str(path)]) == 1


def test_unwritable_trace_disables_itself_without_raising(tmp_path):
    parent = tmp_path / 'not-a-directory'
    parent.write_text('file')
    warnings = []
    trace = Trace(parent / 'trace.jsonl', emit=lambda *a, **k: warnings.append(k))
    trace.record('event', message='test')
    assert trace.disabled and len(warnings) == 1


async def test_agent_records_context_tools_and_session_switches(tmp_path):
    from test_runtime import ScriptedProvider, tool_call

    from logician.agent import Agent
    from logician.config import Config
    from logician.session import Session
    from logician.shell import Shell

    workspace = tmp_path / 'project'
    workspace.mkdir()
    config = Config('test', 'http://local/v1', 'credential-to-redact', workspace, workspace / '.state',
                    trace_requests=True, config_path=tmp_path / 'config.json')
    session = Session(config.state_dir, workspace)
    provider = ScriptedProvider(tool_call('printf change > file.txt'), {'role': 'assistant', 'content': 'Done'})
    shell = Shell(workspace, lambda *a, **k: None)
    agent = Agent(config, session, provider, shell, lambda *a, **k: None)
    try:
        await agent.run('work')
        first_path = agent.trace.path
        observed = list(records(first_path))
        assert observed[0]['kind'] == 'session'
        assert observed[0]['settings']['model'] == 'test'
        assert any(r.get('event') == 'tool_result' for r in observed)
        assert [r['phase'] for r in observed if r['kind'] == 'checkpoint'] == ['start', 'finish']
        assert not any('/traces/' in path for path in agent.review.capture()['files'])
        session.context_path.write_text(json.dumps([{'role': 'user', 'content': 'revised objective'}]))
        agent._adopt_context()
        changed = [r for r in records(first_path) if r.get('event') == 'context_changed']
        assert changed[-1]['data']['active_context'][-1]['content'] == 'revised objective'
        await agent.switch_session(Session(config.state_dir, workspace))
        assert agent.trace.path != first_path
        assert provider.trace is agent.trace
        assert next(records(agent.trace.path))['kind'] == 'session'
    finally:
        await shell.close()
        agent.session.close()
