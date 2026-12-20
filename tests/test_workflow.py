import asyncio
import os
import subprocess
import sys

import pytest
from prompt_toolkit.application import create_app_session
from prompt_toolkit.input import create_pipe_input
from prompt_toolkit.output import DummyOutput

from logician.cleanup import main as cleanup
from logician.picker import session_picker
from logician.session import Session


def saved(root, goal):
    session = Session(root, root)
    session.append([{"role": "user", "content": goal},
                    {"role": "assistant", "content": "Ready to help"}])
    session.close()
    return session


def test_continue_uses_conversation_activity(tmp_path):
    old = saved(tmp_path, "older")
    recent = saved(tmp_path, "latest")
    other = Session(tmp_path, tmp_path / "elsewhere")
    other.append([{"role": "user", "content": "ignore"}])
    other.close()
    Session(tmp_path, tmp_path).close()
    renamed = Session(tmp_path, tmp_path, old.id)
    renamed.rename("new title")
    renamed.close()
    assert Session.latest(tmp_path, tmp_path) == recent.id
    with pytest.raises(ValueError, match="No previous"):
        Session.latest(tmp_path, tmp_path / "unseen")


async def test_picker_search_rename_trash_restore_and_resume(tmp_path):
    old = saved(tmp_path, "parser bug")
    current = Session(tmp_path, tmp_path)
    try:
        with create_pipe_input() as pipe, create_app_session(input=pipe, output=DummyOutput()):
            async def pick(keys):
                app = session_picker(current, "auto")
                pipe.send_text(keys)
                return await asyncio.wait_for(app.run_async(), 3)

            assert await pick("\x1b[B\r") == old.id
            assert await pick("parser\x12\x01\x0bRepaired\r\r") == old.id
            assert Session.list(tmp_path, tmp_path, "parser")[0]["name"] == "Repaired"
            assert await pick("parser\x04\x03") is None
            assert not Session.list(tmp_path, tmp_path, "parser")
            with pytest.raises(ValueError, match="Trash"):
                Session(tmp_path, tmp_path, old.id)
            with pytest.raises(ValueError, match="No previous"):
                Session.latest(tmp_path, tmp_path)
            assert await pick("\t\r\tparser\r") == old.id
            assert await pick(current.id + "\x04\r") == current.id
            assert not current.path.with_suffix(".trash").exists()
    finally:
        current.close()


def test_cleanup_preserves_recent_open_and_unrelated_files(tmp_path, capsys):
    old = saved(tmp_path, "closed")
    opened = Session(tmp_path, tmp_path)
    try:
        for session in (opened, old):
            folder = session.path.with_suffix("") / "outputs"
            folder.mkdir(parents=True)
            log = folder / "bash-example.log"
            log.write_text("hello")
            os.utime(log, (1, 1))
        (folder / "bash-new.log").touch()
        (folder / "bash-link.log").symlink_to(log)
        (folder / "other.log").touch()
        os.utime(folder / "other.log", (1, 1))
        cleanup(["--dry-run"], tmp_path)
        assert "Would remove 1 logs (5 bytes)" in capsys.readouterr().out
        assert log.exists()
        cleanup(["--apply"], tmp_path)
        assert not log.exists()
        assert (opened.path.with_suffix("") / "outputs/bash-example.log").exists()
        assert old.path.exists() and old.context_path.exists()
        assert len(list(folder.iterdir())) == 3
    finally:
        opened.close()


@pytest.mark.parametrize("args", [["-p", "-"], ["-c", "--resume", "test"], ["-p", "a", "b"]])
def test_invalid_input_fails_before_startup(args, tmp_path):
    result = subprocess.run([sys.executable, "-m", "logician", *args], check=False, input="  \n",
                            text=True, capture_output=True, cwd=tmp_path, timeout=5)
    assert result.returncode == 2
    assert "error:" in result.stderr
    assert not list(tmp_path.rglob("*.jsonl"))
