"""Offline evaluation tests use scripted responses and real shell/grader processes."""

import asyncio
import json
import shlex
import sys
from dataclasses import replace
from textwrap import dedent

import pytest
from test_runtime import tool_call

from logician.eval_tasks import TASKS
from logician.evaluate import Options, compare, environment, grade, main, run_suite

SOLUTIONS = {
    'bug-fix': {'ranges.py': dedent('''\
        import re
        def parse_ranges(spec):
            if not spec.strip():
                return []
            result = set()
            for part in spec.split(','):
                part = part.strip()
                if not re.fullmatch(r'[0-9]+(?:\\s*-\\s*[0-9]+)?', part):
                    raise ValueError('bad range')
                bounds = [int(value) for value in part.split('-')]
                start, end = (bounds[0], bounds[-1])
                if start > end:
                    raise ValueError('descending range')
                result.update(range(start, end + 1))
            return sorted(result)
    ''')},
    'multi-file': {
        'ledger/__init__.py': 'from .formatting import format_items\nfrom .filters import filter_items\n',
        'ledger/filters.py': dedent('''\
            from decimal import Decimal, InvalidOperation
            def filter_items(items, minimum):
                try:
                    minimum = Decimal(str(minimum))
                    return [item for item in items if Decimal(item[1]) >= minimum]
                except InvalidOperation as error:
                    raise ValueError('invalid amount') from error
        '''),
        'ledger/cli.py': dedent('''\
            import argparse
            from . import filter_items, format_items
            def main():
                parser = argparse.ArgumentParser()
                parser.add_argument('--minimum')
                parser.add_argument('items', nargs='*')
                args = parser.parse_args()
                items = [tuple(item.split('=', 1)) for item in args.items]
                if args.minimum is not None:
                    items = filter_items(items, args.minimum)
                print(format_items(items))
            if __name__ == '__main__':
                main()
        ''')},
    'navigation': {'parcel/text.py': dedent('''\
        def normalize(value):
            normalized = ' '.join(value.split()).lower()
            if not normalized:
                raise ValueError('blank label')
            return normalized
    ''')},
    'continuation': {'decisions.py': "def build_config():\n    return {'route':'/v1/items', 'timeout_seconds':17, 'empty_value':None, 'retry_mode':'bounded_0'}\n"},
    'interrupt-resume': {'resume.py': dedent('''\
        from pathlib import Path
        def status():
            return {'phase': 'done', 'checkpoint': Path(__file__).with_name('stage-one.txt').read_text()}
    ''')},
}


def write_command(files):
    code = 'from pathlib import Path; ' + '; '.join(
        f'Path({name!r}).write_text({content!r})' for name, content in files.items())
    return shlex.join([sys.executable, '-c', code])


class Solver:
    """No network access: scripted fixes exercise the actual agent/shell/session lifecycle."""
    def __init__(self, config):
        self.config = config
        self.context_limit = 65536
        self.metrics = {}
        name = config.workspace.parent.parent.name
        if name == 'interrupt-resume' and not (config.workspace / 'stage-one.txt').exists():
            command = 'printf checkpoint-00000000 > stage-one.txt; printf EVAL_READY_00000000; sleep 30'
        else:
            command = write_command(SOLUTIONS[name])
        self.responses = iter([tool_call(command), {'role': 'assistant', 'content': 'Done'}])

    async def initialize(self):
        pass

    async def complete(self, messages, tools, emit):
        emit('connection', state='connecting', attempt=1)
        emit('usage', prompt_tokens=20, completion_tokens=5)
        return next(self.responses)

    async def close(self):
        pass


async def prepare_grade(tmp_path, name, files=None):
    case = TASKS[name](0)
    folder = tmp_path / name
    folder.mkdir()
    workspace = folder / 'workspace'
    workspace.mkdir()
    for path, content in {**case.files, **(files or {})}.items():
        target = workspace / path
        target.parent.mkdir(exist_ok=True, parents=True)
        target.write_text(content)
    if name == 'interrupt-resume':
        (workspace / 'stage-one.txt').write_text('checkpoint-00000000')
    env = environment(folder / 'home', folder / 'state')
    return await grade(case, workspace, folder, env)


@pytest.mark.parametrize('name', list(TASKS))
async def test_graders_reject_broken_fixtures_and_accept_actual_solutions(tmp_path, name):
    broken = tmp_path / 'broken'
    broken.mkdir()
    checks, _ = await prepare_grade(broken, name)
    assert not all(item['passed'] for item in checks)
    fixed = tmp_path / 'fixed'
    fixed.mkdir()
    checks, _ = await prepare_grade(fixed, name, SOLUTIONS[name])
    assert all(item['passed'] for item in checks), checks


async def test_grading_catches_float_rounding_and_unrelated_file_changes(tmp_path):
    files = {**SOLUTIONS['multi-file'], 'ledger/filters.py':
             'def filter_items(items, minimum):\n    return [item for item in items if float(item[1]) >= float(minimum)]\n',
             'KEEP.txt': 'modified'}
    checks, _ = await prepare_grade(tmp_path, 'multi-file', files)
    by_name = {item['name']: item['passed'] for item in checks}
    assert not by_name['decimal_precision'] and not by_name['preserve:KEEP.txt']


async def test_all_tasks_use_the_real_loop_and_resume_without_a_real_model(tmp_path, monkeypatch):
    monkeypatch.setenv('OPENAI_API_KEY', 'private-evaluation-key')
    output = tmp_path / 'run'
    result = await run_suite(Options('scripted', 'http://not-contacted/v1', trials=1, checkpoints=False),
                             output, provider_factory=Solver)
    assert result['passed'] == result['planned_trials'] == 5
    resumed = json.loads((output / 'interrupt-resume/trial-001/result.json').read_text())
    assert resumed['requests'] == 3
    assert len(resumed['session_ids']) == 1
    assert resumed['usage']['input_tokens'] == 60 and resumed['usage']['cost_usd'] is None
    for path in output.rglob('*.json'):
        assert 'private-evaluation-key' not in path.read_text()
    assert (output / 'manifest.json').stat().st_mode & 0o777 == 0o600
    assert (output / 'continuation/trial-001/state/sessions').is_dir()


async def test_exit_without_editing_is_not_a_pass_and_unknown_usage_is_not_zero(tmp_path):
    class NoWork(Solver):
        async def complete(self, messages, tools, emit):
            emit('connection', state='connecting', attempt=1)
            return {'role': 'assistant', 'content': 'Everything is fixed.'}

    result = await run_suite(Options('scripted', 'http://not-contacted/v1', trials=2, checkpoints=False),
                             tmp_path / 'run', ['bug-fix'], provider_factory=NoWork)
    assert result['completed_trials'] == 2 and result['passed'] == 0
    for path in (tmp_path / 'run').glob('*/trial-*/result.json'):
        report = json.loads(path.read_text())
        assert report['status'] == 'completed' and not report['passed']
        assert report['usage']['input_tokens'] is None and report['usage']['output_tokens'] is None


async def test_timeouts_save_failure_and_do_not_stop_other_trials(tmp_path):
    class Stalled(Solver):
        async def complete(self, *args):
            await asyncio.Event().wait()

    result = await run_suite(Options('scripted', 'http://not-contacted/v1', trials=2, checkpoints=False,
                                    timeout_s=0.03), tmp_path / 'run', ['bug-fix'], provider_factory=Stalled)
    assert result['completed_trials'] == 2 and result['passed'] == 0
    assert all(json.loads(path.read_text())['status'] == 'timeout'
               for path in (tmp_path / 'run').glob('*/trial-*/result.json'))


async def test_cancellation_saves_partial_trial_and_summary(tmp_path):
    started = asyncio.Event()

    class Stalled(Solver):
        async def complete(self, *args):
            started.set()
            await asyncio.Event().wait()

    task = asyncio.create_task(run_suite(Options('scripted', 'http://not-contacted/v1', trials=2, checkpoints=False),
                                         tmp_path / 'run', ['bug-fix'], provider_factory=Stalled))
    await asyncio.wait_for(started.wait(), 2)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    summary = json.loads((tmp_path / 'run/summary.json').read_text())
    assert summary['completed_trials'] == 1 and summary['passed'] == 0
    assert json.loads((tmp_path / 'run/bug-fix/trial-001/result.json').read_text())['status'] == 'interrupted'
    assert not (tmp_path / 'run/bug-fix/trial-002').exists()


async def test_trials_are_fresh_and_ambient_settings_and_keys_do_not_enter_shell(tmp_path, monkeypatch):
    personal = tmp_path / 'personal'
    personal.mkdir()
    (personal / 'config.json').write_text('{"model":"wrong","mcp_servers":{"private":{}}}')
    monkeypatch.setenv('LOGICIAN_CONFIG', str(personal / 'config.json'))
    monkeypatch.setenv('OPENAI_API_KEY', 'private-evaluation-key')
    observed = []

    class Inspect(Solver):
        def __init__(self, config):
            observed.append(config)
            assert not (config.workspace / 'stale.txt').exists()
            super().__init__(config)
            self.responses = iter([tool_call('printf touched > stale.txt; env > environment.txt'),
                                   {'role': 'assistant', 'content': 'Done'}])

    await run_suite(Options('chosen', 'http://not-contacted/v1', trials=2, checkpoints=False),
                    tmp_path / 'run', ['bug-fix'], provider_factory=Inspect)
    assert len({config.workspace for config in observed}) == 2
    assert all(config.model == 'chosen' and config.skills_dir is None and config.mcp_config is None for config in observed)
    for path in (tmp_path / 'run').glob('*/trial-*/workspace/environment.txt'):
        assert 'private-evaluation-key' not in path.read_text()
        assert str(personal) not in path.read_text()
    with pytest.raises(FileExistsError):
        await run_suite(Options('chosen', 'http://not-contacted/v1'), tmp_path / 'run', provider_factory=Inspect)


async def test_comparison_pairs_inputs_and_reports_setting_differences(tmp_path):
    options = Options('scripted', 'http://not-contacted/v1', trials=1, checkpoints=False)
    await run_suite(options, tmp_path / 'a', ['bug-fix'], provider_factory=Solver)
    await run_suite(replace(options, reasoning_effort='low'), tmp_path / 'b', ['bug-fix'], provider_factory=Solver)
    result = compare(tmp_path / 'a', tmp_path / 'b')
    assert result['pass_delta'] == 0 and not result['settings_match']
    assert result['settings_differences']['reasoning_effort'] == {'baseline': 'default', 'candidate': 'low'}
    path = tmp_path / 'b/bug-fix/trial-001/task.json'
    record = json.loads(path.read_text())
    record['input_sha256'] = 'changed'
    path.write_text(json.dumps(record))
    with pytest.raises(ValueError, match='not directly comparable'):
        compare(tmp_path / 'a', tmp_path / 'b')


def test_listing_and_invalid_options_never_construct_a_provider(capsys, tmp_path):
    assert main(['list']) == 0
    assert 'interrupt-resume' in capsys.readouterr().out
    for options in (Options('m', 'http://local/v1', trials=0), Options('m', 'http://local/v1', timeout_s=float('nan')),
                    Options('m', 'http://user:password@local/v1')):
        with pytest.raises(ValueError):
            options.validate()


async def test_comparison_refuses_partial_runs_and_flags_served_window_changes(tmp_path):
    options = Options('scripted', 'http://not-contacted/v1', trials=1, checkpoints=False)
    await run_suite(options, tmp_path / 'a', ['bug-fix'], provider_factory=Solver)
    await run_suite(options, tmp_path / 'b', ['bug-fix'], provider_factory=Solver)
    report = tmp_path / 'b/bug-fix/trial-001/result.json'
    value = json.loads(report.read_text())
    value['served_context_windows'] = [8192]
    report.write_text(json.dumps(value))
    assert not compare(tmp_path / 'a', tmp_path / 'b')['conditions_match']
    value['status'] = 'interrupted'
    report.write_text(json.dumps(value))
    with pytest.raises(ValueError, match='complete runs'):
        compare(tmp_path / 'a', tmp_path / 'b')
    summary = tmp_path / 'b/summary.json'
    value = json.loads(summary.read_text())
    value['planned_trials'] += 1
    summary.write_text(json.dumps(value))
    with pytest.raises(ValueError, match='complete runs'):
        compare(tmp_path / 'a', tmp_path / 'b')


def test_eval_cli_uses_local_sse_but_grades_success_independently(tmp_path, monkeypatch):
    import os
    import subprocess

    from test_http_cli import endpoint

    monkeypatch.setenv('LOGICIAN_CONFIG', str(tmp_path / 'does-not-exist.json'))
    output = tmp_path / 'cli-results'
    with endpoint([[({'content': 'Fixed everything.'}, 'stop')]]) as (url, requests):
        result = subprocess.run([sys.executable, '-m', 'logician', 'eval', 'run',
            '--model', 'scripted-model', '--base-url', url, '--output', str(output),
            '--task', 'bug-fix', '--trials', '1', '--no-checkpoints'],
            cwd=tmp_path, env=dict(os.environ), capture_output=True, text=True, timeout=10, check=False)
    assert result.returncode == 1, result.stderr
    assert len(requests) == 1
    summary = json.loads(result.stdout)
    assert summary['completed_trials'] == 1 and summary['passed'] == 0
    manifest = json.loads((output / 'manifest.json').read_text())
    assert manifest['settings']['model'] == 'scripted-model'
    assert manifest['effective_settings']['request_max_retries'] == 2
    assert manifest['ambient_configuration']['personal_config'] is False


async def test_model_errors_are_saved_and_next_trial_still_runs(tmp_path):
    class Broken(Solver):
        async def complete(self, *args):
            raise RuntimeError('scripted model error')

    factories = iter([Broken, Solver])
    result = await run_suite(Options('scripted', 'http://not-contacted/v1', trials=2, checkpoints=False),
                             tmp_path / 'run', ['bug-fix'], provider_factory=lambda config: next(factories)(config))
    assert result['passed'] == 1 and result['completed_trials'] == 2
    assert result['statuses'] == {'completed': 1, 'error': 1}


async def test_background_jobs_started_by_a_trial_are_stopped(tmp_path):
    class Detached(Solver):
        def __init__(self, config):
            super().__init__(config)
            start = tool_call('sleep 30')
            start['tool_calls'][0]['function']['arguments'] = json.dumps({'command': 'sleep 30', 'background': True})
            self.responses = iter([start, {'role': 'assistant', 'content': 'Done'}])

    output = tmp_path / 'run'
    await run_suite(Options('scripted', 'http://not-contacted/v1', trials=1, checkpoints=False),
                    output, ['bug-fix'], provider_factory=Detached)
    states = list(output.glob('bug-fix/trial-001/state/sessions/*/outputs/jobs/*/status.json'))
    assert len(states) == 1
    assert json.loads(states[0].read_text())['state'] == 'stopped'
    report = json.loads((output / 'bug-fix/trial-001/result.json').read_text())
    assert report['cleanup_errors'] == []


async def test_trial_timeout_is_not_mistaken_for_expected_tool_interruption():
    from types import SimpleNamespace

    from logician.evaluate import run_interrupted

    class SlowCancellation:
        async def run(self, prompt):
            try:
                await asyncio.Event().wait()
            finally:
                await asyncio.sleep(0.1)

    ready = asyncio.Event()
    ready.set()
    with pytest.raises(TimeoutError):
        async with asyncio.timeout(0.02):
            await run_interrupted(SlowCancellation(), 'work', SimpleNamespace(ready=ready))


async def test_cancellation_during_grading_still_saves_interrupted_result(tmp_path, monkeypatch):
    started = asyncio.Event()

    async def stalled_grader(*args):
        started.set()
        await asyncio.Event().wait()

    monkeypatch.setattr('logician.evaluate.grade', stalled_grader)
    task = asyncio.create_task(run_suite(Options('scripted', 'http://not-contacted/v1', trials=1, checkpoints=False),
                                         tmp_path / 'run', ['bug-fix'], provider_factory=Solver))
    await asyncio.wait_for(started.wait(), 2)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    report = json.loads((tmp_path / 'run/bug-fix/trial-001/result.json').read_text())
    assert report['status'] == 'interrupted' and not report['passed']
    assert json.loads((tmp_path / 'run/summary.json').read_text())['completed_trials'] == 1


async def test_deadline_during_cleanup_waits_for_owned_resources(tmp_path):
    closed = asyncio.Event()

    class SlowClose(Solver):
        async def complete(self, *args):
            return {'role': 'assistant', 'content': 'Done'}

        async def close(self):
            await asyncio.sleep(0.08)
            closed.set()

    result = await run_suite(Options('scripted', 'http://not-contacted/v1', trials=1, checkpoints=False,
                                    timeout_s=0.03), tmp_path / 'run', ['bug-fix'], provider_factory=SlowClose)
    assert closed.is_set()
    assert result['passed'] == 0 and result['statuses'] == {'timeout': 1}
