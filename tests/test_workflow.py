import os
import subprocess
import sys

import pytest

from logician.cleanup import main as cleanup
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
