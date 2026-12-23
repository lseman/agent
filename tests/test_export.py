"""Session export: the journal becomes one self-contained HTML file."""

import base64
import json

from logician.export import MAX_OUTPUT_LINES, render, timeline, write_html
from logician.session import Session
from logician.ui import COMMANDS

IMAGE_ID = "a" * 64 + ".png"


def session_with(tmp_path, *records):
    session = Session(tmp_path / "state", tmp_path)
    for record in records:
        session.append(record if isinstance(record, list) else [record])
    return session


def test_timeline_reads_the_journal_in_order(tmp_path):
    session = session_with(tmp_path, {"role": "user", "content": "Hello"},
                           {"role": "assistant", "content": "Hi"})
    session.set_context(session.groups[:1], origin='manual')
    entries = timeline(session)
    # The first message names the session, so its metadata record follows that group.
    assert [entry["kind"] for entry in entries] == ["header", "group", "metadata", "group", "note"]
    assert entries[2]["name"] == "Hello"
    assert entries[-1]["text"].startswith("Active context edited")
    session.close()


def test_render_shows_messages_calls_and_collapsed_results(tmp_path):
    session = session_with(tmp_path,
                           {"role": "user", "content": "User request:\nFix the tests"},
                           {"role": "assistant", "content": None, "tool_calls": [{
                               "id": "c1", "type": "function",
                               "function": {"name": "bash", "arguments": json.dumps({"command": "pytest"})}}]},
                           {"role": "tool", "tool_call_id": "c1",
                            "content": json.dumps({"exit_code": 0, "output": "all passed"})})
    page = render(session)
    assert "Fix the tests" in page and "User request:" not in page
    assert "<div class='name'>bash</div>" in page and "pytest" in page
    assert "<summary>tool result · exit 0</summary>" in page and "all passed" in page
    session.close()


def test_long_tool_output_is_bounded_and_markdown_is_escaped(tmp_path):
    session = session_with(tmp_path,
                           {"role": "user", "content": "<script>alert(1)</script>"},
                           {"role": "tool", "tool_call_id": "c1", "content": json.dumps(
                               {"exit_code": 1, "output": "\n".join(f"line {n}" for n in range(MAX_OUTPUT_LINES + 50))})})
    page = render(session)
    assert "<script>" not in page and "&lt;script&gt;" in page
    assert "… 50 earlier line(s) omitted …" in page
    assert "line 0\n" not in page and f"line {MAX_OUTPUT_LINES + 49}" in page
    session.close()


def test_attached_images_are_inlined_and_missing_ones_skipped(tmp_path):
    session = session_with(tmp_path, {"role": "user", "content": "Look", "images": [
        {"id": IMAGE_ID, "name": "shot", "mime_type": "image/png"},
        {"id": "b" * 64 + ".png", "name": "gone", "mime_type": "image/png"}]})
    directory = session.state_dir / "attachments"
    directory.mkdir(parents=True, exist_ok=True)
    (directory / IMAGE_ID).write_bytes(b"\x89PNG fake")
    page = render(session)
    assert "data:image/png;base64," + base64.b64encode(b"\x89PNG fake").decode() in page
    assert "alt='shot'" in page and "gone" not in page
    session.close()


def test_write_html_replaces_an_earlier_file_and_creates_parents(tmp_path):
    session = session_with(tmp_path, {"role": "user", "content": "Keep me"})
    target = tmp_path / "nested" / "deep" / "export.html"
    written = write_html(session, target)
    assert written == target and written.read_text().startswith("<!doctype html>")
    assert "Keep me" in written.read_text()
    write_html(session, target)
    assert written.read_text().count("<!doctype html>") == 1
    session.close()


def test_a_torn_last_journal_line_is_ignored(tmp_path):
    session = session_with(tmp_path, {"role": "user", "content": "Saved"})
    session.close()
    with (tmp_path / "state" / "sessions" / f"{session.id}.jsonl").open("a") as stream:
        stream.write('{"type": "messages", "group_id": 99, "mes')
    reopened = Session(tmp_path / "state", tmp_path, session.id)
    assert "Saved" in render(reopened)
    reopened.close()


def test_export_is_offered_in_the_menu_and_waits_during_a_task():
    from logician.commands import QUEUED
    assert "/export" in COMMANDS and "/export" in QUEUED
