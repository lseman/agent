"""Observe actual command edits and expose their durable diffs in collapsed tool groups."""

import asyncio
import json
import shlex
import sys

import pytest
from prompt_toolkit.input import create_pipe_input
from rich.text import Text
from test_runtime import ScriptedProvider, tool_call
from test_terminal import ResizableOutput, rows, until

from logician.agent import Agent
from logician.composer import TerminalScreen
from logician.config import Config
from logician.review import Review
from logician.session import Session
from logician.shell import Shell
from logician.ui import COMMANDS, Display


def test_edit_deltas_include_add_delete_binary_and_newline_changes(tmp_path):
    workspace = tmp_path / "project"
    workspace.mkdir()
    review = Review(workspace, tmp_path / "state", "test")
    (workspace / "existing.py").write_text("user's dirty work\n")
    (workspace / "removed.txt").write_text("old\n")
    (workspace / "newline.txt").write_text("no newline")
    before = review.capture()
    (workspace / "existing.py").write_text("++replacement\n")
    (workspace / "removed.txt").unlink()
    (workspace / "newline.txt").write_text("no newline\n")
    (workspace / "new.py").write_text("new\nline\n")
    (workspace / "binary.dat").write_bytes(b"\0binary")
    changes = review.file_changes(before, review.capture(), tmp_path / "diffs")
    by_path = {item["path"]: item for item in changes}
    assert by_path["existing.py"]["added"] == by_path["existing.py"]["removed"] == 1
    assert by_path["new.py"]["kind"] == "added" and by_path["new.py"]["added"] == 2
    assert by_path["removed.txt"]["kind"] == "deleted" and by_path["removed.txt"]["removed"] == 1
    assert by_path["binary.dat"]["binary"] and "added" not in by_path["binary.dat"]
    from pathlib import Path
    diff = Path(by_path["existing.py"]["diff_path"]).read_text()
    assert "-user's dirty work" in diff and "+++replacement" in diff
    assert "No newline at end of file" in Path(by_path["newline.txt"]["diff_path"]).read_text()
    assert Path(by_path["new.py"]["diff_path"]).stat().st_mode & 0o777 == 0o600


@pytest.mark.parametrize("exit_code", [0, 7])
@pytest.mark.parametrize("line_count", [1, 4, 5])
async def test_real_bash_edits_render_and_expand_when_tools_are_collapsed(tmp_path, exit_code, line_count):
    workspace = tmp_path / "project"
    workspace.mkdir()
    (workspace / "parser.py").write_text("old = True\n" * line_count)
    (workspace / "untouched.py").write_text("user's existing change\n")
    config = Config("test", "http://local/v1", "local", workspace, tmp_path / "state")
    session = Session(config.state_dir, workspace)
    display = Display(interactive=True)
    script = f"from pathlib import Path; Path('parser.py').write_text('new = True\\n' * {line_count}); raise SystemExit({exit_code})"
    provider = ScriptedProvider(tool_call(shlex.join([sys.executable, "-c", script])),
                                {"role": "assistant", "content": "Done"})
    shell = Shell(workspace, display.emit)
    agent = Agent(config, session, provider, shell, display.emit)
    with create_pipe_input() as pipe:
        screen = TerminalScreen(config.state_dir, display.footer, COMMANDS, lambda text: None,
                                lambda: False, lambda: None, terminal_input=pipe, terminal_output=ResizableOutput())
        display.screen, display.console = screen, screen.console
        app = asyncio.create_task(screen.app.run_async())
        try:
            await until(lambda: screen.app.is_running)
            await agent.run("Edit the parser")
            result = json.loads(provider.requests[1][-1]["content"])
            assert result["exit_code"] == exit_code
            assert [item["path"] for item in result["file_changes"]] == ["parser.py"]
            assert "Edited parser.py" in Text.from_ansi(screen.visible_transcript).plain
            assert not screen.expanded_tools
            assert "+new = True" in Text.from_ansi(screen.visible_transcript).plain
            has_details = line_count * 2 > 8
            assert ("Show details" in Text.from_ansi(screen.visible_transcript).plain) == has_details
            await until(lambda: any("Edited parser.py" in line for line in rows(screen)))
            y, line = next((y, line) for y, line in enumerate(rows(screen)) if "Edited parser.py" in line)
            x = line.index("Edited parser.py") + 1
            pipe.send_text(f"\x1b[<0;{x};{y + 1}M\x1b[<0;{x};{y + 1}m")
            if has_details:
                await until(lambda: "Hide details" in Text.from_ansi(screen.visible_transcript).plain)
            else:
                await asyncio.sleep(0.05)
                assert "Hide details" not in Text.from_ansi(screen.visible_transcript).plain
            assert "-old = True" in Text.from_ansi(screen.visible_transcript).plain
            # Resumed tool results retain the edit badge and immutable saved diff.
            screen.clear()
            display.welcome(agent)
            assert "Edited parser.py" in Text.from_ansi(screen.visible_transcript).plain
        finally:
            display.close()
            screen.app.exit()
            await app
            await shell.close()
            session.close()


def test_numbered_preview_handles_hunks_and_clips_to_terminal_width():
    from logician.file_diff import diff_preview

    diff = ('--- before/example\n+++ after/example\n@@ -9,2 +9,2 @@\n'
            ' context\n-old\n+new\n@@ -30 +30 @@\n-last\n+replacement\n')
    preview = diff_preview(diff, 24, limit=None)
    lines = preview.plain.splitlines()
    assert lines[0].strip() == '9  context'
    assert lines[1].strip() == '10 -old'
    assert lines[2].strip() == '10 +new'
    assert lines[3].strip() == '…'
    assert lines[4].strip() == '30 -last'
    assert all(len(line) == 24 for line in lines)
    assert 'more lines' in diff_preview(diff, 24, limit=2).plain
    assert 'before/example' not in preview.plain
    assert any(span.style == '#b7e4c7 on #203c2b' for span in preview.spans)
    assert any(span.style == '#f2b8bd on #49272b' for span in preview.spans)


@pytest.mark.parametrize('marker,background,foreground', [
    ('+', '#203c2b', '#b7e4c7'),
    ('-', '#49272b', '#f2b8bd'),
])
def test_change_colors_survive_terminal_encoding(marker, background, foreground, monkeypatch):
    import io

    from prompt_toolkit.formatted_text import ANSI, to_formatted_text
    from rich.console import Console

    from logician.file_diff import diff_preview

    monkeypatch.delenv('NO_COLOR', raising=False)
    diff = f'--- before/file\n+++ after/file\n@@ -1 +1 @@\n{marker}content\n'
    stream = io.StringIO()
    console = Console(file=stream, width=40, force_terminal=True, color_system='truecolor')
    console.print(diff_preview(diff, 40), soft_wrap=True)
    fragments = to_formatted_text(ANSI(stream.getvalue()))
    changed = [(style, text) for style, text in fragments if text.strip()]
    assert ''.join(text for _, text in fragments).strip() == f'1 {marker}content'
    assert all(f'bg:{background}' in style for style, _ in changed)
    assert all(foreground in style for style, _ in changed)
    assert all('dim' not in style for style, _ in changed)


async def test_external_files_report_creation_edit_deletion_and_saved_diffs(tmp_path):
    from pathlib import Path

    workspace = tmp_path / 'project'
    workspace.mkdir()
    external = tmp_path / 'outside folder' / 'example.txt'
    external.parent.mkdir()
    config = Config('test', 'http://local/v1', 'local', workspace, tmp_path / 'state')
    session = Session(config.state_dir, workspace)
    shell = Shell(workspace, lambda *args, **kwargs: None)
    agent = Agent(config, session, ScriptedProvider(), shell, lambda *args, **kwargs: None)
    try:
        for operation, kind, added, removed in [
            (f'printf "first\\n" > {shlex.quote(str(external))}', 'added', 1, 0),
            (f'printf "second\\n" > {shlex.quote(str(external))}', 'edited', 1, 1),
            (f'rm {shlex.quote(str(external))}', 'deleted', 0, 1),
        ]:
            result = await agent._execute_bash({'command': operation})
            assert result['exit_code'] == 0
            assert len(result['file_changes']) == 1
            change = result['file_changes'][0]
            assert change['path'] == str(external)
            assert (change['kind'], change['added'], change['removed']) == (kind, added, removed)
            assert Path(change['diff_path']).read_text()
        assert str(external) not in agent.review.capture()['files']
    finally:
        await shell.close()
        session.close()


async def test_external_directory_tracks_relative_script_writes(tmp_path):
    workspace = tmp_path / 'project'
    workspace.mkdir()
    external = tmp_path / 'external'
    external.mkdir()
    config = Config('test', 'http://local/v1', 'local', workspace, tmp_path / 'state')
    session = Session(config.state_dir, workspace)
    shell = Shell(workspace, lambda *args, **kwargs: None)
    agent = Agent(config, session, ScriptedProvider(), shell, lambda *args, **kwargs: None)
    try:
        command = f'cd {shlex.quote(str(external))} && printf "new\\n" > new.txt'
        result = await agent._execute_bash({'command': command})
        assert [change['path'] for change in result['file_changes']] == [str(external / 'new.txt')]
        script = f'from pathlib import Path; Path({str(external / "new.txt")!r}).write_text("edited\\n")'
        result = await agent._execute_bash({'command': shlex.join([sys.executable, '-c', script])})
        assert result['file_changes'][0]['kind'] == 'edited'
    finally:
        await shell.close()
        session.close()


def test_compact_diff_prioritizes_changes_across_hunks_over_context():
    from logician.file_diff import diff_preview

    diff = ('--- before/file\n+++ after/file\n@@ -1,6 +1,6 @@\n'
            ' context one\n context two\n context three\n-before\n+after\n'
            ' context four\n context five\n@@ -20,2 +20,2 @@\n context six\n-last\n+final\n')
    compact = diff_preview(diff, 50).plain
    assert '-before' in compact and '+after' in compact
    assert '-last' in compact and '+final' in compact
    assert 'context one' not in compact
    assert '6 context lines hidden' in compact
    full = diff_preview(diff, 50, limit=None).plain
    assert 'context one' in full and 'context six' in full


@pytest.mark.parametrize('width', [1, 4, 12, 24])
def test_expanded_diff_wraps_wide_unicode_without_exceeding_terminal(width):
    from prompt_toolkit.utils import get_cwidth

    from logician.file_diff import diff_preview

    content = '漢字' * 10 + 'TAIL'
    diff = '@@ -0,0 +1 @@\n+' + content + '\n'
    full = diff_preview(diff, width, limit=None).plain
    assert all(get_cwidth(line) <= width for line in full.splitlines())
    if width >= 12:
        reconstructed = ''.join(line[5:].rstrip() for line in full.splitlines())
        assert reconstructed == content


@pytest.mark.parametrize('diff', ['', 'Binary change: image.png\n',
                                  '@@ -0,0 +1 @@\n+short\n'])
def test_complete_short_diff_does_not_offer_expansion(tmp_path, diff):
    from rich.text import Text

    path = tmp_path / 'saved.diff'
    path.write_text(diff)
    with create_pipe_input() as pipe:
        screen = TerminalScreen(tmp_path, list, COMMANDS, lambda text: None, lambda: False,
                                lambda: None, terminal_input=pipe, terminal_output=ResizableOutput())
        screen.begin_command(Text('edit'), 'edit')
        screen.finish_command({'exit_code': 0, 'file_changes': [
            {'path': 'example', 'kind': 'added', 'diff_path': str(path)}
        ]}, Text('done'), Text('done'))
        assert 'Show details' not in Text.from_ansi(screen.visible_transcript).plain
        edit_parts = list(screen._edit_parts(screen._blocks[-1]['commands'][0]))
        assert all(handler is None for _, handler in edit_parts)


def test_diff_render_cache_tracks_width_theme_and_expansion(tmp_path, monkeypatch):
    from logician import file_diff

    path = tmp_path / "saved.diff"
    path.write_text("@@ -0,0 +1,12 @@\n" + "".join(f"+new line {i}\n" for i in range(12)))
    change = {"kind": "added", "path": "file", "diff_path": str(path)}
    calls = []
    original = file_diff._render

    def render(diff, width, *, limit, theme):
        calls.append((width, limit, theme))
        return original(diff, width, limit=limit, theme=theme)

    monkeypatch.setattr(file_diff, "_render", render)
    output = ResizableOutput()
    with create_pipe_input() as pipe:
        screen = TerminalScreen(tmp_path, list, COMMANDS, print, lambda: False, lambda: None,
                                terminal_input=pipe, terminal_output=output, theme="dark")
        screen.begin_command(Text("edit"), "a")
        screen.finish_command({"file_changes": [change]}, Text("done"), Text("done"), "a")
        assert "Show details" in screen.transcript
        assert "new line 11" not in screen.transcript
        assert calls == [(80, 8, "dark")]
        item = screen._blocks[-1]["commands"][0]
        item["file_expanded"]["file"] = True
        assert "new line 11" in screen.transcript
        assert calls[-1] == (80, None, "dark")
        item["file_expanded"]["file"] = False
        assert "Show details" in screen.transcript
        assert len(calls) == 2
        output.size = type(output.size)(rows=20, columns=40)
        assert "Show details" in screen.transcript
        assert calls[-1] == (40, 8, "dark")
        screen.set_theme("light")
        assert "Show details" in screen.transcript
        assert calls[-1] == (40, 8, "light")


@pytest.mark.parametrize("width", [4, 12, 80])
@pytest.mark.parametrize("diff", [
    "@@ -1 +1 @@\n-short\n+longer text\n",
    "@@ -1 +1 @@\n context\n+extra\n",
    "@@ -1 +1 @@\n+界界界界界\n",
    "@@ -1 +1 @@\n+first\n@@ -5 +5 @@\n+second\n",
])
def test_disclosure_matches_rendered_difference(diff, width):
    from logician.file_diff import _render

    compact, details = _render(diff, width, limit=8, theme="dark")
    full, expanded_details = _render(diff, width, limit=None, theme="dark")
    assert details == expanded_details == (compact.plain != full.plain)


def test_diff_cache_evicts_oldest_render_and_clears_saved_source(tmp_path):
    from logician.file_diff import DiffPreviews

    path = tmp_path / "example.diff"
    path.write_text("@@ -0,0 +1 @@\n+short\n")
    change = {"kind": "added", "path": "file", "diff_path": str(path)}
    cache = DiffPreviews(limit=3)
    calls = []

    def encode(text):
        calls.append(text.plain)
        return "x"

    def render(width):
        cache.render(change, width, "dark", False, encode)

    render(80)
    render(80)
    assert len(calls) == 2
    render(40)
    render(80)
    assert len(calls) == 6
    cache.clear()
    path.unlink()
    render(80)
    assert "unavailable" in calls[-1]
