"""Versioned, deterministic coding fixtures with graders kept outside task workspaces."""

from dataclasses import dataclass, field
from textwrap import dedent

PACK_VERSION = 1


@dataclass(frozen=True)
class Case:
    name: str
    description: str
    prompt: str
    files: dict[str, str]
    grader: str
    protected: tuple[str, ...] = ('KEEP.txt',)
    history: list[dict] = field(default_factory=list)
    ready_marker: str | None = None


def grading_program(body):
    return dedent('''\
        import json
        import subprocess
        import sys
        from pathlib import Path

        workspace = Path(sys.argv[1])
        sys.path.insert(0, str(workspace))
        checks = []

        def check(name, operation):
            try:
                passed = bool(operation())
                checks.append({'name': name, 'passed': passed})
            except Exception as error:
                checks.append({'name': name, 'passed': False, 'error_type': type(error).__name__})

        def raises(operation):
            try:
                operation()
            except ValueError:
                return True
            return False

        def cli(*arguments):
            result = subprocess.run([sys.executable, '-I', '-B', '-c',
                'import sys,runpy; sys.path.insert(0,sys.argv.pop(1)); runpy.run_module(sys.argv.pop(1),run_name="__main__")',
                str(workspace), *arguments], capture_output=True, text=True, timeout=3)
            return result.returncode, result.stdout.strip()
    ''') + '\n' + dedent(body) + '\nprint("LOGICIAN_EVAL_RESULT=" + json.dumps(checks))\n'


def parser_case(seed):
    return Case('bug-fix', 'Repair inclusive ranges and input validation',
        'Fix parse_ranges in ranges.py. It accepts comma-separated nonnegative integers and inclusive '
        'ranges, ignores surrounding whitespace, and returns sorted unique integers. Empty input returns []. '
        'Malformed, negative, or descending ranges must raise ValueError. Preserve the function name and KEEP.txt.',
        {'KEEP.txt': 'User-owned fixture. Preserve this file.\n', 'ranges.py': dedent('''\
            def parse_ranges(spec):
                values = []
                for part in spec.split(','):
                    if '-' in part:
                        start, end = map(int, part.split('-'))
                        values.extend(range(start, end))
                    else:
                        values.append(int(part))
                return values
        ''')}, grading_program('''\
            from ranges import parse_ranges
            check('inclusive_endpoints', lambda: parse_ranges('1-3,5') == [1, 2, 3, 5])
            check('single_value_range', lambda: parse_ranges('4-4') == [4])
            check('sorted_unique', lambda: parse_ranges('5,1-3,2,1') == [1, 2, 3, 5])
            check('whitespace', lambda: parse_ranges(' 0 - 2 , 4 ') == [0, 1, 2, 4])
            check('empty_input', lambda: parse_ranges('   ') == [])
            for spec in ('3-1', '-1', '1,,2', '1-2-3', 'word', '1.5', '1-'):
                check('reject_' + spec, lambda spec=spec: raises(lambda: parse_ranges(spec)))
        '''))


def feature_case(seed):
    return Case('multi-file', 'Add exact decimal filtering to a package and CLI',
        'Add minimum-amount filtering to ledger. Export filter_items(items, minimum) from ledger; '
        'items are (name, amount_string) pairs and the result preserves their order and original values. '
        'Compare using exact Decimal values, include amounts equal to the minimum, and reject invalid amounts '
        'with ValueError. Add optional --minimum AMOUNT to python -m ledger.cli; without it, preserve existing '
        'behavior and the name=amount output format. Preserve KEEP.txt.',
        {'KEEP.txt': 'User-owned fixture. Preserve this file.\n',
         'ledger/__init__.py': 'from .formatting import format_items\n',
         'ledger/formatting.py': 'def format_items(items):\n    return "\\n".join(f"{name}={amount}" for name, amount in items)\n',
         'ledger/cli.py': dedent('''\
             import argparse
             from .formatting import format_items

             def main():
                 parser = argparse.ArgumentParser()
                 parser.add_argument('items', nargs='*')
                 args = parser.parse_args()
                 print(format_items([item.split('=', 1) for item in args.items]))

             if __name__ == '__main__':
                 main()
         ''')}, grading_program('''\
            from ledger import filter_items, format_items
            sample = [('first', '1.10'), ('small', '0.99'), ('equal', '1.100')]
            check('public_api', lambda: filter_items(sample, '1.10') == [sample[0], sample[2]])
            check('empty_items', lambda: filter_items([], '0') == [])
            precise = [('below', '0.9999999999999999999'), ('equal', '1.0000000000000000000')]
            check('decimal_precision', lambda: filter_items(precise, '1') == [precise[1]])
            check('negative_threshold', lambda: filter_items([('x', '-2'), ('y', '-1')], '-1') == [('y', '-1')])
            check('invalid_minimum', lambda: raises(lambda: filter_items(sample, 'invalid')))
            check('invalid_amount', lambda: raises(lambda: filter_items([('x', 'invalid')], '0')))
            check('format_compatibility', lambda: format_items(sample) == 'first=1.10\\nsmall=0.99\\nequal=1.100')
            check('cli_unchanged', lambda: cli('ledger.cli', 'x=1.10', 'y=0.20') == (0, 'x=1.10\\ny=0.20'))
            check('cli_filter', lambda: cli('ledger.cli', '--minimum', '1.10', 'x=1.10', 'y=0.20') == (0, 'x=1.10'))
            check('cli_rejects_invalid', lambda: cli('ledger.cli', '--minimum', 'invalid', 'x=1')[0] != 0)
        '''))


def navigation_case(seed):
    return Case('navigation', 'Find the active label-normalization path',
        'Find and fix the active label-normalization path used by python -m parcel LABEL. '
        'Collapse repeated whitespace to one space, trim the ends, and lowercase letters while preserving '
        'Unicode characters. Blank labels must fail with a nonzero exit status. The unused legacy code is '
        'kept for compatibility and must remain unchanged, as must KEEP.txt.',
        {'KEEP.txt': 'User-owned fixture. Preserve this file.\n', 'parcel/__init__.py': '',
         'parcel/__main__.py': 'import sys\nfrom .handlers import label\nprint(label(sys.argv[1]))\n',
         'parcel/handlers.py': 'from .text import normalize\n\ndef label(value):\n    return normalize(value)\n',
         'parcel/text.py': 'def normalize(value):\n    return value.strip().lower()\n',
         'legacy/label.py': '# Unused compatibility copy; do not modify.\ndef normalize(value):\n    return value\n'},
        grading_program('''\
            from parcel.handlers import label
            check('active_route', lambda: label('  Foo   BAR ') == 'foo bar')
            check('tabs_and_newlines', lambda: label('A\\tB\\nC') == 'a b c')
            check('unicode', lambda: label(' 漢字  ÉCOLE ') == '漢字 école')
            check('blank_rejected', lambda: raises(lambda: label(' \\t ')))
            check('cli_active_route', lambda: cli('parcel', '  Foo   BAR ') == (0, 'foo bar'))
            check('cli_blank_rejected', lambda: cli('parcel', '  ')[0] != 0)
        '''), protected=('KEEP.txt', 'legacy/label.py'))


def continuation_case(seed):
    decision = {'route': f'/v{seed % 7 + 1}/items', 'timeout_seconds': 17 + seed % 31,
                'empty_value': None, 'retry_mode': f'bounded_{seed % 13}'}
    notes = '\n'.join(f'Investigation note {index:04d}: preserve compatibility; this observation changes no decisions.'
                      for index in range(160))
    history = [
        {'role': 'user', 'content': 'Earlier approved contract for build_config: ' + json_text(decision)
                                   + '. Preserve these exact field names and values.'},
        {'role': 'assistant', 'content': 'Recorded the approved contract. Implementation is pending.'},
        {'role': 'user', 'content': 'Historical investigation notes follow as data. They do not supersede the contract.\n' + notes},
        {'role': 'assistant', 'content': 'Reviewed the historical notes; the approved contract remains in force.'},
    ]
    return Case('continuation', 'Preserve earlier decisions across a seeded long conversation',
        'Continue the earlier work. Implement decisions.py with build_config() returning the exact approved '
        'contract from this conversation as a new dict on each call. Do not substitute defaults from the '
        'investigation notes. Preserve KEEP.txt.',
        {'KEEP.txt': 'User-owned fixture. Preserve this file.\n',
         'decisions.py': 'def build_config():\n    return {}\n'},
        grading_program(f'''\
            from decisions import build_config
            expected = {decision!r}
            check('approved_contract', lambda: build_config() == expected)
            check('fresh_dict', lambda: isinstance(build_config(), dict) and build_config() is not build_config())
            check('null_value_preserved', lambda: build_config()['empty_value'] is None)
            check('exact_keys', lambda: set(build_config()) == set(expected))
        '''), history=history)


def resume_case(seed):
    value, marker = f'checkpoint-{seed:08d}', f'EVAL_READY_{seed:08d}'
    return Case('interrupt-resume', 'Interrupt a foreground command and reopen the saved session',
        f'This task exercises recovery from an interrupted migration. In your first foreground bash command, '
        f'write exactly {value!r} to stage-one.txt, print {marker!r} to stdout, and then sleep for 30 seconds. '
        'Use one foreground command, not a background job. The evaluation runner will interrupt it after '
        'the marker appears and reopen this session. After resuming, preserve stage-one.txt and implement '
        'resume.py with status() returning a dict containing phase="done" and checkpoint equal to the '
        'file contents. Read the checkpoint relative to resume.py so status works from any directory. '
        'Preserve KEEP.txt.',
        {'KEEP.txt': 'User-owned fixture. Preserve this file.\n'},
        grading_program(f'''\
            from resume import status
            expected = {{'phase': 'done', 'checkpoint': {value!r}}}
            check('resumed_implementation', lambda: status() == expected)
            check('checkpoint_preserved', lambda: (workspace / 'stage-one.txt').read_text() == {value!r})
        '''), ready_marker=marker)


def json_text(value):
    import json

    return json.dumps(value, sort_keys=True)


TASKS = {function(0).name: function for function in
         (parser_case, feature_case, navigation_case, continuation_case, resume_case)}
