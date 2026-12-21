"""Named connections retain session identity without mixing credentials or defaults."""

import io
import json
from dataclasses import replace
from types import SimpleNamespace

import pytest
from prompt_toolkit.input import create_pipe_input
from prompt_toolkit.output import DummyOutput
from rich.console import Console

from logician.agent import Agent
from logician.cli import parser
from logician.commands import UserCommands
from logician.composer import TerminalScreen
from logician.config import Config, Settings, connection_snapshot, restore_session_config
from logician.connections import main
from logician.session import Session
from logician.shell import Shell
from logician.ui import COMMANDS, Display

PROFILES = {
    'Local Qwen': {'model': 'qwen', 'base_url': 'http://local/v1', 'api_key_env': 'LOCAL_KEY', 'context_window': 8192},
    'Remote': {'model': 'other', 'base_url': 'https://remote/v1', 'api_key_env': 'REMOTE_KEY', 'reasoning_effort': 'low'},
}


@pytest.fixture
async def connected(tmp_path, monkeypatch):
    path = tmp_path / 'config.json'
    Settings(path).update({'connections': PROFILES, 'active_connection': 'Local Qwen',
                           'model': 'legacy', 'base_url': 'http://old/v1', 'api_key_env': 'LEGACY_KEY'})
    monkeypatch.setenv('LOCAL_KEY', 'local-credential')
    monkeypatch.setenv('REMOTE_KEY', 'remote-credential')
    args = parser().parse_args(['--workspace', str(tmp_path), '--state-dir', str(tmp_path / 'state'), '--config', str(path)])
    config = Config.load(args)
    instances = []

    class Provider:
        def __init__(self, config):
            self.config = config
            self.model, self.base_url = config.model, config.base_url
            self.context_limit = config.context_window or 4096
            self.reasoning_effort = config.reasoning_effort
            self.metrics, self.closed = {}, False
            instances.append(self)

        async def initialize(self):
            if 'broken' in self.base_url:
                raise OSError('endpoint unavailable')

        async def close(self):
            self.closed = True

    monkeypatch.setattr('logician.agent.Provider', Provider)
    session = Session(config.state_dir, tmp_path)
    shell = Shell(tmp_path, lambda *a, **k: None)
    agent = Agent(config, session, Provider(config), shell, lambda *a, **k: None)
    display = Display(interactive=True, console=Console(file=io.StringIO()))
    with create_pipe_input() as pipe:
        screen = TerminalScreen(config.state_dir, display.footer, COMMANDS, lambda *a: None,
                                lambda: False, lambda: None, terminal_input=pipe, terminal_output=DummyOutput())
        try:
            yield SimpleNamespace(agent=agent, settings=Settings(path), commands=UserCommands(agent, display, screen),
                                  instances=instances, args=args, display=display)
        finally:
            await agent.provider.close()
            await shell.close()
            agent.session.close()


def test_explicit_profiles_do_not_inherit_another_connections_fields(tmp_path, monkeypatch):
    path = tmp_path / 'config.json'
    Settings(path).update({'connections': {'remote': {'model': 'chosen', 'base_url': 'https://remote/v1'}},
                           'model': 'legacy', 'base_url': 'http://legacy/v1', 'context_window': 123,
                           'reasoning_effort': 'max', 'api_key_env': 'LEGACY_KEY'})
    monkeypatch.setenv('LEGACY_KEY', 'wrong-key')
    monkeypatch.setenv('LOGICIAN_MODEL', 'wrong-model')
    monkeypatch.setenv('OPENAI_BASE_URL', 'http://wrong/v1')
    args = parser().parse_args(['--config', str(path), '--workspace', str(tmp_path), '--connection', 'remote'])
    config = Config.load(args)
    assert (config.model, config.base_url, config.api_key) == ('chosen', 'https://remote/v1', '')
    assert config.context_window is None and config.reasoning_effort is None
    args.model = 'explicit'
    assert Config.load(args).model == 'explicit'


async def test_switch_new_resume_and_fork_preserve_their_own_connections(connected):
    app = connected
    app.agent.add_input('preserve this task')
    original = app.agent.session.id
    old = app.agent.provider
    await app.commands.execute('/connection Remote')
    assert old.closed and app.agent.provider is not old
    assert app.agent.config.api_key == 'remote-credential'
    assert app.settings.read()['active_connection'] == 'Local Qwen'
    assert app.agent.session.connection['config']['base_url'] == 'https://remote/v1'
    assert 'remote-credential' not in app.agent.session.path.read_text()
    await app.commands.execute('/new Fresh')
    assert app.agent.config.connection == 'Local Qwen'
    assert app.agent.config.api_key == 'local-credential'
    # Editing a registered profile cannot silently retarget an older conversation.
    app.settings.update({'connections': {**PROFILES, 'Remote': {**PROFILES['Remote'], 'base_url': 'https://changed/v1'}}})
    await app.commands.execute('/resume ' + original)
    assert app.agent.config.base_url == 'https://remote/v1'
    assert app.agent.session.messages[0]['content'] == 'preserve this task'
    await app.commands.execute('/fork Alternative')
    assert app.agent.config.base_url == 'https://remote/v1'
    assert app.agent.session.connection['name'] == 'Remote'


async def test_failed_connection_change_keeps_original_provider_and_metadata(connected):
    app = connected
    app.settings.update({'connections': {**PROFILES, 'broken': {'model': 'bad', 'base_url': 'http://broken/v1'}}})
    config, provider = app.agent.config, app.agent.provider
    snapshot = app.agent.session.connection
    with pytest.raises(OSError, match='unavailable'):
        await app.commands.execute('/connection broken')
    assert app.agent.config is config and app.agent.provider is provider
    assert not provider.closed and app.instances[-1].closed
    assert app.agent.session.connection == snapshot


async def test_old_connection_model_changes_do_not_overwrite_new_default(connected):
    app = connected
    await app.commands.execute('/connection Remote')
    await app.commands.execute('/model changed-in-session')
    assert app.agent.session.connection['config']['model'] == 'changed-in-session'
    assert app.settings.read()['connections']['Remote']['model'] == 'other'
    assert app.settings.read()['connections']['Local Qwen']['model'] == 'qwen'
    await app.commands.execute('/connection Local Qwen')
    await app.commands.execute('/effort high')
    assert app.settings.read()['connections']['Local Qwen']['reasoning_effort'] == 'high'


def test_connection_cli_is_offline_and_never_stores_key_values(tmp_path, capsys, monkeypatch):
    path = tmp_path / 'config.json'
    prefix = ['--config', str(path)]
    monkeypatch.setenv('MY_SERVICE_KEY', 'private-key-value')
    assert main([*prefix, 'add', 'remote', '--model', 'model', '--base-url', 'https://service/v1',
                 '--api-key-env', 'MY_SERVICE_KEY'], tmp_path) == 0
    assert main([*prefix, 'default', 'remote'], tmp_path) == 0
    assert main([*prefix, 'list'], tmp_path) == 0
    assert 'private-key-value' not in capsys.readouterr().out + path.read_text()
    with pytest.raises(SystemExit):
        main([*prefix, 'remove', 'remote'], tmp_path)
    assert main([*prefix, 'default', '--flat'], tmp_path) == 0
    assert main([*prefix, 'remove', 'remote'], tmp_path) == 0
    assert Settings(path).read()['connections'] == {}


@pytest.mark.parametrize('profile', [
    {'model': 'm'}, {'model': 'm', 'base_url': 'https://user:password@host/v1'},
    {'model': 'm', 'base_url': 'https://host/v1', 'api_key': 'unsafe'},
    {'model': 'm', 'base_url': 'https://host/v1', 'context_window': -1},
])
def test_invalid_profiles_are_rejected_without_overwriting_settings(tmp_path, profile):
    settings = Settings(tmp_path / 'config.json')
    settings.update({'model': 'kept'})
    with pytest.raises(ValueError):
        settings.update({'connections': {'bad': profile}})
    assert settings.read() == {'model': 'kept'}


async def test_resume_uses_snapshot_unless_cli_explicitly_overrides(connected, monkeypatch):
    app = connected
    await app.commands.execute('/connection Remote')
    snapshot = app.agent.session.connection
    monkeypatch.setenv('REMOTE_KEY', 'rotated-credential')
    loaded = Config.load(app.args)
    restored = restore_session_config(loaded, app.agent.session, app.args)
    assert restored.base_url == snapshot['config']['base_url']
    assert restored.api_key == 'rotated-credential'
    assert restored.connection == 'Remote'
    app.args.connection = 'Local Qwen'
    explicit = restore_session_config(Config.load(app.args), app.agent.session, app.args)
    assert explicit.connection == 'Local Qwen'
    assert connection_snapshot(explicit)['config']['model'] == 'qwen'


async def test_context_mode_is_saved_per_session_and_explicit_cli_override_wins(connected):
    app = connected
    original = app.agent.session.id
    await app.commands.execute('/context-mode model')
    assert app.agent.session.context_mode == 'model'
    assert app.settings.read()['context_mode'] == 'model'
    await app.commands.execute('/new Manual work')
    await app.commands.execute('/context-mode manual')
    assert app.agent.session.context_mode == 'manual'
    await app.commands.execute('/resume ' + original)
    assert app.agent.config.context_mode == 'model'
    assert app.agent.session.context_mode == 'model'
    loaded = Config.load(app.args)
    app.args.context_mode = 'auto'
    assert restore_session_config(loaded, app.agent.session, app.args).context_mode == 'auto'


async def test_invalid_settings_release_target_lock_before_provider_switch(connected):
    agent = connected.agent
    original = agent.session
    target = Session(agent.config.state_dir, agent.config.workspace)
    connected.settings.path.write_text("{")
    with pytest.raises(ValueError):
        await connected.commands._switch(target)
    assert agent.session is original
    reopened = Session(agent.config.state_dir, agent.config.workspace, target.id)
    reopened.close()


async def test_failed_session_connection_restore_keeps_previous_session_open(connected):
    app = connected
    original, provider = app.agent.session, app.agent.provider
    target = Session(app.agent.config.state_dir, app.agent.config.workspace)
    broken = replace(app.agent.config, base_url='http://broken/v1')
    target.bind_config(connection_snapshot(broken), 'auto')
    target_id = target.id
    target.close()
    with pytest.raises(OSError):
        await app.commands.execute('/resume ' + target_id)
    assert app.agent.session is original and not original._file.closed
    assert app.agent.provider is provider and not provider.closed
    # A failed switch releases the target lock.
    reopened = Session(app.agent.config.state_dir, app.agent.config.workspace, target_id)
    reopened.close()


def test_cli_resume_routes_to_saved_endpoint_until_explicit_switch(tmp_path):
    import os
    import subprocess
    import sys

    from test_http_cli import endpoint

    path = tmp_path / 'profiles.json'
    state = tmp_path / 'state'
    with (endpoint([[({'content': 'A first'}, 'stop')], [({'content': 'A resumed'}, 'stop')]]) as (url_a, requests_a),
          endpoint([[({'content': 'B switched'}, 'stop')]]) as (url_b, requests_b)):
        Settings(path).update({'connections': {'A': {'model': 'model-a', 'base_url': url_a},
                                               'B': {'model': 'model-b', 'base_url': url_b}},
                               'active_connection': 'A'})

        def invoke(*args):
            return subprocess.run([sys.executable, '-m', 'logician', '--config', str(path),
                '--workspace', str(tmp_path), '--state-dir', str(state), '--jsonl', *args],
                cwd=tmp_path, env=dict(os.environ), capture_output=True, text=True, timeout=10, check=False)

        first = invoke('-p', 'First task')
        assert first.returncode == 0, first.stderr
        session_id = json.loads(first.stdout.splitlines()[0])['session_id']
        Settings(path).update({'active_connection': 'B', 'connections': {
            'A': {'model': 'edited-a', 'base_url': url_b}, 'B': {'model': 'model-b', 'base_url': url_b}}})
        resumed = invoke('--resume', session_id, '-p', 'Continue')
        assert resumed.returncode == 0, resumed.stderr
        assert len(requests_a) == 2 and not requests_b
        assert requests_a[-1]['model'] == 'model-a'
        switched = invoke('--resume', session_id, '--connection', 'B', '-p', 'Switch explicitly')
        assert switched.returncode == 0, switched.stderr
        assert len(requests_b) == 1 and requests_b[0]['model'] == 'model-b'


def test_legacy_snapshot_cannot_supply_implicit_openai_key(tmp_path, monkeypatch):
    monkeypatch.setenv('OPENAI_API_KEY', 'dummy')
    args = parser().parse_args(['--config', str(tmp_path / 'config.json'),
                                '--base-url', 'https://api.openai.com/v1'])
    config = Config.load(args)
    assert config.api_key == 'dummy'
    state = tmp_path / 'state'
    session = Session(state, tmp_path)
    snapshot = {'name': None, 'config': {'model': 'old', 'base_url': 'http://local/v1',
                                          'api_key_env': 'OPENAI_API_KEY'}}
    session._write({'type': 'metadata', 'connection': snapshot})
    session.close()
    reopened = Session(state, tmp_path, session.id)
    try:
        restored = restore_session_config(config, reopened)
        assert restored.base_url == 'http://local/v1'
        assert not restored.api_key
    finally:
        reopened.close()


def test_saving_new_endpoint_clears_previous_key_binding(tmp_path):
    path = tmp_path / 'settings.json'
    cmd = ['--config', str(path), 'save', 'test', '--model', 'm', '--base-url']
    main([*cmd, 'https://one/v1', '--api-key-env', 'FIRST_KEY'], tmp_path)
    main([*cmd, 'https://two/v1'], tmp_path)
    assert 'api_key_env' not in Settings(path).read()['connections']['test']
