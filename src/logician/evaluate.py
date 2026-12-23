"""Explicit, sequential coding evaluations using the normal agent and independent graders."""

import argparse
import asyncio
import hashlib
import json
import math
import os
import platform
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
from dataclasses import asdict, dataclass
from datetime import UTC, datetime
from importlib.metadata import PackageNotFoundError, version
from pathlib import Path

from .agent import Agent
from .background import ACTIVE
from .config import CONTEXT_MODES, EFFORTS, Config, credential, validate
from .eval_tasks import PACK_VERSION, TASKS
from .provider import Provider
from .session import Session
from .shell import Shell
from .trace import Trace, endpoint_url

SCHEMA = 1


@dataclass(frozen=True)
class Options:
    model: str
    base_url: str
    trials: int = 3
    seed: int = 0
    reasoning_effort: str = 'default'
    max_turns: int = 20
    timeout_s: float = 300
    bash_timeout_s: int = 30
    context_window: int | None = None
    auto_compact: bool = True
    context_mode: str | None = None
    compaction_strategy: str = 'summary'
    checkpoints: bool = True
    trace_requests: bool = False
    api_key_env: str | None = None

    def validate(self):
        validate({key: value for key, value in asdict(self).items()
                  if key not in {'trials', 'seed', 'timeout_s'} and not (key == 'api_key_env' and value is None)})
        for key, minimum, maximum in (('trials', 1, 100), ('seed', 0, 2 ** 31 - 101)):
            value = getattr(self, key)
            if type(value) is not int or not minimum <= value <= maximum:
                raise ValueError(f'{key} must be an integer from {minimum} to {maximum}')
        if type(self.timeout_s) not in (int, float) or not math.isfinite(self.timeout_s) or not 0 < self.timeout_s <= 86400:
            raise ValueError('timeout_s must be a finite number from 0 (exclusive) to 86400')
        from urllib.parse import urlsplit

        url = urlsplit(self.base_url)
        if not url.hostname or url.username or url.password or url.query or url.fragment:
            raise ValueError('base_url must name an endpoint without embedded credentials, query, or fragment')


def save(path, value):
    """Private atomic artifacts, including partial results after interruption."""
    path = Path(path)
    with tempfile.NamedTemporaryFile(mode='w', dir=path.parent, delete=False) as stream:
        temporary = Path(stream.name)
        try:
            json.dump(value, stream, ensure_ascii=False, indent=2, allow_nan=False)
            stream.write('\n')
            stream.flush()
            os.fsync(stream.fileno())
        except BaseException:
            temporary.unlink(missing_ok=True)
            raise
    try:
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def runtime_identity():
    package = Path(__file__).parent
    files = [*package.glob('*.py'), *package.glob('*.json')]
    native = package / '_snapcompact_native'
    files.extend(native.glob('Cargo.*'))
    files.extend(native.glob('*.json'))
    for folder in ('src', 'data'):
        files.extend((native / folder).glob('*'))
    files = sorted(path for path in files if path.is_file())
    hasher = hashlib.sha256()
    for path in files:
        hasher.update(str(path.relative_to(package)).encode() + b'\0' + path.read_bytes() + b'\0')
    root = package.parent.parent
    revision, dirty, lock = None, None, None
    if (root / '.git').exists():
        try:
            revision = subprocess.check_output(['git', '-C', str(root), 'rev-parse', 'HEAD'], text=True).strip()
            dirty = bool(subprocess.check_output(['git', '-C', str(root), 'status', '--porcelain'], text=True).strip())
        except (OSError, subprocess.SubprocessError):
            pass
    if (root / 'uv.lock').is_file():
        lock = hashlib.sha256((root / 'uv.lock').read_bytes()).hexdigest()
    try:
        installed_version = version('logician')
    except PackageNotFoundError:
        installed_version = 'uninstalled'
    dependencies = {}
    for name in ('httpx2', 'prompt-toolkit', 'rich', 'markdown-it-py', 'pillow', 'regex'):
        try:
            dependencies[name] = version(name)
        except PackageNotFoundError:
            dependencies[name] = None
    return {'version': installed_version, 'revision': revision, 'dirty': dirty,
            'source_sha256': hasher.hexdigest(), 'lock_sha256': lock,
            'python': platform.python_version(), 'platform': platform.platform(), 'dependencies': dependencies}


class Measurements:
    def __init__(self, events, marker=None):
        self.events = events
        self.marker = marker
        self.ready = asyncio.Event()
        self.tail = ''
        self.requests = self.turns = self.tools = self.tool_failures = 0
        self.usage = []
        self.started = time.monotonic()
        self.first_response = None

    def emit(self, event, **data):
        self.events.record('event', event=event, data=data)
        if event == 'connection' and data.get('state') == 'connecting':
            self.requests += 1
        elif event == 'meter':
            self.turns += 1
        elif event == 'tool_start':
            self.tools += 1
        elif event == 'tool_result':
            result = data['result']
            self.tool_failures += bool(result.get('error') or result.get('timed_out') or
                                       result.get('exit_code', 0) not in (0, None))
        elif event == 'usage':
            self.usage.append(data)
        if event in {'text', 'reasoning', 'tool_start'} and self.first_response is None:
            self.first_response = time.monotonic() - self.started
        if event == 'shell_output' and self.marker:
            self.tail = (self.tail + data['text'])[-max(4096, len(self.marker) * 2):]
            if self.marker in self.tail:
                self.ready.set()

    def totals(self):
        def total(field, nested=None):
            values = [item.get(nested, {}).get(field) if isinstance(item.get(nested), dict) else None
                      for item in self.usage] if nested else [item.get(field) for item in self.usage]
            return sum(values) if values and all(type(value) is int and value >= 0 for value in values) else None

        return {'input_tokens': total('prompt_tokens'), 'output_tokens': total('completion_tokens'),
                'cached_tokens': total('cached_tokens', 'prompt_tokens_details'),
                'reports': len(self.usage), 'cost_usd': None}


def environment(home, state):
    home.mkdir(mode=0o700)
    return {'PATH': str(Path(sys.executable).parent) + os.pathsep + os.getenv('PATH', ''),
            'HOME': str(home), 'LANG': 'C.UTF-8', 'LC_ALL': 'C.UTF-8',
            'XDG_CONFIG_HOME': str(home / '.config'), 'XDG_DATA_HOME': str(home / '.local/share'),
            'LOGICIAN_STATE_DIR': str(state), 'LOGICIAN_CONFIG': str(state / 'config.json')}


async def stop_jobs(shell):
    errors = []
    try:
        for job in await shell.background_jobs.list():
            if job['state'] in ACTIVE:
                try:
                    await shell.background_jobs.stop(job['job_id'])
                except (OSError, ValueError) as error:
                    errors.append(type(error).__name__)
    except (OSError, ValueError) as error:
        errors.append(type(error).__name__)
    return errors


async def cleanup_phase(shell, provider, session, errors):
    async def close():
        try:
            await shell.close()
            errors.extend(await stop_jobs(shell))
        finally:
            try:
                await provider.close()
            finally:
                if session is not None:
                    session.close()

    # Deadlines may expire during cleanup too. Shield ownership cleanup so a trial
    # cannot leave a detached job or a locked session behind for the next trial.
    task = asyncio.create_task(close())
    interrupted = False
    while not task.done():
        try:
            await asyncio.shield(task)
        except asyncio.CancelledError:
            interrupted = True
        except Exception:  # noqa: BLE001 -- task.result below records the cleanup failure.
            break
    try:
        task.result()
    except Exception as failure:  # noqa: BLE001 -- failed cleanup is reported and disqualifies the trial.
        errors.append(type(failure).__name__)
    if interrupted:
        raise asyncio.CancelledError


async def run_interrupted(agent, prompt, measurements):
    task = asyncio.create_task(agent.run(prompt))
    marker = asyncio.create_task(measurements.ready.wait())
    try:
        done, _ = await asyncio.wait((task, marker), return_when=asyncio.FIRST_COMPLETED)
        if task in done:
            await task
            return False
        task.cancel()
        try:
            await asyncio.shield(task)
        except asyncio.CancelledError:
            if asyncio.current_task().cancelling():
                raise
            return True
        return False
    finally:
        marker.cancel()
        if not task.done():
            task.cancel()
        await asyncio.gather(task, marker, return_exceptions=True)


async def grade(case, workspace, folder, env):
    grading = folder / 'grading'
    grading.mkdir(mode=0o700)
    shell = Shell(grading, lambda *a, **k: None, env=env, timeout_s=10, output_dir=grading)
    try:
        result = await shell.execute({'command': shlex.join([
            sys.executable, '-I', '-B', '-c', case.grader, str(workspace)])})
    finally:
        await shell.close()
    checks = []
    for line in reversed(result['output'].splitlines()):
        if line.startswith('LOGICIAN_EVAL_RESULT='):
            try:
                checks = json.loads(line.partition('=')[2])
            except ValueError:
                pass
            break
    if (result['exit_code'] != 0 or result.get('timed_out') or not isinstance(checks, list)
            or not checks or any(not isinstance(item, dict) or type(item.get('passed')) is not bool
                                 or not isinstance(item.get('name'), str) for item in checks)):
        checks = [{'name': 'grader_completed', 'passed': False}]
    for name in case.protected:
        path = workspace / name
        try:
            preserved = not path.is_symlink() and path.read_text() == case.files[name]
        except (OSError, UnicodeError):
            preserved = False
        checks.append({'name': 'preserve:' + name, 'passed': preserved})
    return checks, {key: result[key] for key in ('exit_code', 'timed_out', 'output_path')}


def make_config(options, workspace, state, key='local'):
    return Config(options.model, options.base_url, key, workspace, state,
                  max_turns=options.max_turns, reasoning_effort=options.reasoning_effort,
                  context_window=options.context_window, checkpoints=options.checkpoints,
                  bash_timeout_s=options.bash_timeout_s, auto_compact=options.auto_compact,
                  compaction_strategy=options.compaction_strategy, trace_requests=options.trace_requests,
                  context_mode=options.context_mode, api_key_env=options.api_key_env)


async def run_trial(options, case, seed, folder, *, provider_factory=Provider):
    prepared_at = time.monotonic()
    folder.mkdir(parents=True, mode=0o700)
    workspace, state = folder / 'workspace', folder / 'state'
    workspace.mkdir(mode=0o700)
    state.mkdir(mode=0o700)
    env = environment(folder / 'home', state)
    for name, text in case.files.items():
        path = workspace / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
    if shutil.which('git'):
        await asyncio.to_thread(subprocess.run, ['git', 'init', '--quiet', str(workspace)],
                                env=env, capture_output=True, check=True)
    settings = {key: value for key, value in asdict(options).items()
                if key not in {'trials', 'seed', 'timeout_s', 'api_key_env'}}
    settings.update(no_skills=True)
    save(state / 'mcp.json', {'mcpServers': {}})
    save(state / 'config.json', settings)
    save(folder / 'task.json', {'schema_version': SCHEMA, 'task': case.name, 'seed': seed,
                              'prompt': case.prompt, 'input_sha256': digest([case.files, case.prompt, case.history]),
                              'grader_sha256': digest([case.grader, case.protected])})
    key = credential(options.base_url, options.api_key_env)
    events = Trace(folder / 'events.jsonl', secrets=(key,))
    stats = Measurements(events, case.ready_marker)
    config = make_config(options, workspace, state, key)
    fixture_seconds = time.monotonic() - prepared_at
    status, error, interrupted, resume_preserved = 'completed', None, False, False
    cleanup_errors = []
    sessions = []
    started = time.monotonic()
    cancelled = False
    served_windows = []
    try:
        async with asyncio.timeout(options.timeout_s):
            for phase in range(2 if case.ready_marker else 1):
                provider = provider_factory(config)
                shell = Shell(workspace, stats.emit, env=env, timeout_s=options.bash_timeout_s)
                session = None
                try:
                    await provider.initialize()
                    served_windows.append(provider.context_limit)
                    session = Session(state, workspace, sessions[0] if phase else None)
                    if not phase and case.history:
                        session.append(case.history)
                    agent = Agent(config, session, provider, shell, stats.emit)
                    if not phase:
                        sessions.append(session.id)
                    if case.ready_marker and phase == 0:
                        interrupted = await run_interrupted(agent, case.prompt, stats)
                        if not interrupted:
                            break
                        checkpoint = workspace / 'stage-one.txt'
                        saved_checkpoint = checkpoint.read_bytes() if checkpoint.is_file() and not checkpoint.is_symlink() else None
                    else:
                        await agent.run(case.prompt if not phase else
                                        'Continue after the interruption. Preserve the completed checkpoint and finish the task.')
                        if phase:
                            checkpoint = workspace / 'stage-one.txt'
                            resume_preserved = (saved_checkpoint is not None and not checkpoint.is_symlink()
                                                and checkpoint.read_bytes() == saved_checkpoint)
                finally:
                    await cleanup_phase(shell, provider, session, cleanup_errors)
    except asyncio.CancelledError:
        status, cancelled = 'interrupted', True
    except TimeoutError:
        status = 'timeout'
    except Exception as failure:  # noqa: BLE001 -- preserve failed trials and continue independent trials.
        status, error = 'error', type(failure).__name__
        events.record('failure', error_type=error, message=str(failure))
    elapsed = time.monotonic() - started
    grading_started = time.monotonic()
    checks, grader = [], None
    if not cancelled:
        try:
            checks, grader = await grade(case, workspace, folder, env)
        except asyncio.CancelledError:
            status, cancelled = 'interrupted', True
        except Exception as failure:  # noqa: BLE001 -- a grader failure is an explicit failed trial, not a lost result.
            status, error = 'error', type(failure).__name__
            checks = [{'name': 'grader_completed', 'passed': False}]
            events.record('failure', phase='grader', error_type=error, message=str(failure))
    if case.ready_marker:
        checks.extend([{'name': 'actually_interrupted', 'passed': interrupted},
                       {'name': 'checkpoint_unchanged_after_resume', 'passed': resume_preserved}])
    report = {'schema_version': SCHEMA, 'task': case.name, 'seed': seed, 'status': status,
              'passed': status == 'completed' and bool(checks) and all(item['passed'] for item in checks)
                        and not cleanup_errors,
              'error_type': error, 'elapsed_seconds': elapsed, 'fixture_seconds': fixture_seconds,
              'grader_seconds': time.monotonic() - grading_started,
              'requests': stats.requests, 'completed_turns': stats.turns,
              'tool_calls': stats.tools, 'tool_failures': stats.tool_failures,
              'first_response_seconds': stats.first_response, 'usage': stats.totals(),
              'served_context_windows': served_windows, 'checks': checks, 'grader': grader,
              'session_ids': sessions, 'cleanup_errors': cleanup_errors,
              'events_truncated': events.disabled}
    save(folder / 'result.json', report)
    if cancelled:
        raise asyncio.CancelledError
    return report


def summarize(results, planned):
    groups = {}
    for result in results:
        groups.setdefault(result['task'], []).append(result)

    def totals(reports):
        passed = sum(item['passed'] for item in reports)
        successful = [item for item in reports if item['passed']]
        usage = {}
        for field in ('input_tokens', 'output_tokens', 'cached_tokens'):
            values = [item['usage'][field] for item in reports]
            usage[field] = sum(values) if values and all(value is not None for value in values) else None
        return {'trials': len(reports), 'passed': passed,
                'success_rate': passed / len(reports) if reports else None,
                'mean_elapsed_seconds': sum(item['elapsed_seconds'] for item in reports) / len(reports) if reports else None,
                'mean_success_elapsed_seconds': sum(item['elapsed_seconds'] for item in successful) / len(successful)
                                               if successful else None,
                'requests': sum(item['requests'] for item in reports),
                'usage_reports': sum(item['usage']['reports'] for item in reports), 'reported_usage': usage,
                'statuses': {status: sum(item['status'] == status for item in reports)
                             for status in sorted({item['status'] for item in reports})}}

    return {'schema_version': SCHEMA, 'planned_trials': planned, 'completed_trials': len(results),
            **totals(results), 'tasks': {name: totals(group) for name, group in groups.items()}}


async def run_suite(options, output, names=None, *, provider_factory=Provider):
    options.validate()
    names = list(TASKS) if names is None else list(names)
    if not names or len(set(names)) != len(names) or any(name not in TASKS for name in names):
        raise ValueError('Select one or more distinct built-in task names')
    output = Path(output).expanduser().resolve()
    output.mkdir(parents=True, mode=0o700, exist_ok=False)
    manifest = {'schema_version': SCHEMA, 'task_pack_version': PACK_VERSION,
                'started_at': datetime.now(UTC).isoformat(), 'settings': asdict(options),
                'tasks': names, 'runtime': await asyncio.to_thread(runtime_identity)}
    effective = asdict(make_config(options, Path('.'), Path('.')))
    for field in ('api_key', 'workspace', 'state_dir', 'config_path', 'mcp_config', 'skills_dir'):
        effective.pop(field)
    manifest['effective_settings'] = effective
    manifest['ambient_configuration'] = {'personal_config': False, 'skills': False, 'mcp_servers': False,
                                         'credentials_forwarded_to_shell': False}
    manifest['settings']['base_url'] = endpoint_url(options.base_url)
    save(output / 'manifest.json', manifest)
    results = []
    planned = len(names) * options.trials
    try:
        for name in names:
            for trial in range(options.trials):
                seed = options.seed + trial
                folder = output / name / f'trial-{trial + 1:03d}'
                try:
                    result = await run_trial(options, TASKS[name](seed), seed, folder,
                                             provider_factory=provider_factory)
                except asyncio.CancelledError:
                    if (folder / 'result.json').is_file():
                        results.append(json.loads((folder / 'result.json').read_text()))
                    raise
                results.append(result)
                save(output / 'summary.json', summarize(results, planned))
    finally:
        save(output / 'summary.json', summarize(results, planned))
    return summarize(results, planned)


def compare(baseline, candidate):
    def load(root):
        root = Path(root)
        manifest = json.loads((root / 'manifest.json').read_text())
        summary = json.loads((root / 'summary.json').read_text())
        if (not isinstance(manifest, dict) or not isinstance(summary, dict)
                or manifest.get('schema_version') != SCHEMA or summary.get('schema_version') != SCHEMA
                or summary.get('completed_trials') != summary.get('planned_trials')):
            raise ValueError('Comparison requires complete runs with a supported schema')
        trials = {str(path.relative_to(root)): (json.loads(path.read_text()),
                  json.loads((path.parent / 'task.json').read_text())) for path in root.glob('*/trial-*/result.json')}
        if len(trials) != summary['planned_trials']:
            raise ValueError('Comparison requires all planned trial artifacts')
        for result, task in trials.values():
            if isinstance(result, dict) and result.get('status') == 'interrupted':
                raise ValueError('Comparison requires complete runs without externally interrupted trials')
            if (not isinstance(result, dict) or not isinstance(task, dict)
                    or result.get('schema_version') != SCHEMA or task.get('schema_version') != SCHEMA
                    or not {'seed', 'input_sha256', 'grader_sha256'} <= task.keys()
                    or result.get('task') != task.get('task') or result.get('seed') != task['seed']):
                raise ValueError('Trial metadata is invalid or does not match its task')
        return manifest, trials

    left, before = load(baseline)
    right, after = load(candidate)
    if not before or before.keys() != after.keys():
        raise ValueError('Comparison requires the same completed task/trial set')
    for name in before:
        a, b = before[name][1], after[name][1]
        if any(a[key] != b[key] for key in ('seed', 'input_sha256', 'grader_sha256')):
            raise ValueError('Task inputs, seeds, or graders differ; results are not directly comparable')
    left_settings = {**left['settings'], **left['effective_settings']}
    right_settings = {**right['settings'], **right['effective_settings']}
    differences = {key: {'baseline': left_settings.get(key), 'candidate': right_settings.get(key)}
                   for key in left_settings.keys() | right_settings.keys()
                   if left_settings.get(key) != right_settings.get(key)}
    observed = {name: {'baseline': before[name][0]['served_context_windows'],
                       'candidate': after[name][0]['served_context_windows']}
                for name in before if before[name][0]['served_context_windows'] != after[name][0]['served_context_windows']}
    environmental = {key: {'baseline': left['runtime'].get(key), 'candidate': right['runtime'].get(key)}
                     for key in ('python', 'platform', 'dependencies')
                     if left['runtime'].get(key) != right['runtime'].get(key)}
    results = {}
    for label, values in (('baseline', before), ('candidate', after)):
        reports = [item[0] for item in values.values()]
        results[label] = summarize(reports, len(reports))
    return {'schema_version': SCHEMA, 'settings_match': not differences and not observed,
            'settings_differences': differences, 'served_window_differences': observed,
            'environment_differences': environmental,
            'conditions_match': not differences and not observed and not environmental, **results,
            'pass_delta': results['candidate']['passed'] - results['baseline']['passed']}


def main(argv=None):
    parser = argparse.ArgumentParser(prog='logician eval', description=__doc__)
    commands = parser.add_subparsers(dest='action', required=True)
    commands.add_parser('list', help='List built-in tasks without calling a model')
    run = commands.add_parser('run', help='Explicitly run model evaluations in fresh workspaces')
    run.add_argument('--model', required=True)
    run.add_argument('--base-url', required=True)
    run.add_argument('--output', type=Path, required=True, help='New output directory; existing directories are refused')
    run.add_argument('--task', choices=list(TASKS), action='append')
    run.add_argument('--trials', type=int, default=3)
    run.add_argument('--seed', type=int, default=0)
    run.add_argument('--effort', choices=EFFORTS, default='default', dest='reasoning_effort')
    run.add_argument('--max-turns', type=int, default=20)
    run.add_argument('--timeout', type=float, default=300, dest='timeout_s')
    run.add_argument('--bash-timeout', type=int, default=30, dest='bash_timeout_s')
    run.add_argument('--context-window', type=int)
    run.add_argument('--no-auto-compact', action='store_false', dest='auto_compact')
    run.add_argument('--context-mode', choices=CONTEXT_MODES)
    run.add_argument('--compaction-strategy', choices=('summary', 'snapcompact'), default='summary')
    run.add_argument('--no-checkpoints', action='store_false', dest='checkpoints')
    run.add_argument('--trace-requests', action='store_true')
    run.add_argument('--api-key-env')
    diff = commands.add_parser('compare', help='Compare runs with identical task inputs and graders')
    diff.add_argument('baseline', type=Path)
    diff.add_argument('candidate', type=Path)
    args = parser.parse_args(argv)
    try:
        if args.action == 'list':
            for name, factory in TASKS.items():
                print(f'{name}: {factory(0).description}')
            return 0
        if args.action == 'compare':
            print(json.dumps(compare(args.baseline, args.candidate), indent=2))
            return 0
        fields = vars(args).copy()
        for key in ('action', 'output', 'task'):
            fields.pop(key)
        result = asyncio.run(run_suite(Options(**fields), args.output, args.task))
        print(json.dumps(result, indent=2))
        return 0 if result['passed'] == result['planned_trials'] else 1
    except KeyboardInterrupt:
        print('Evaluation interrupted; completed and partial results are saved.', file=sys.stderr)
        return 130
    except (OSError, ValueError) as error:
        parser.error(str(error))
