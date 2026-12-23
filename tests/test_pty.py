"""Smoke tests for the installed CLI under a real Unix pseudo-terminal."""

import os
import select
import signal
import subprocess
import sys
import termios
import time
from contextlib import contextmanager

import pytest


def terminal_settings(fd):
    attrs = termios.tcgetattr(fd)
    if sys.platform == "darwin":
        # Restoring canonical mode can set PENDIN, a kernel input-queue state.
        attrs[3] &= ~termios.PENDIN
    return attrs


@contextmanager
def terminal(root):
    master, slave = os.openpty()
    termios.tcsetwinsize(slave, (28, 100))
    original = terminal_settings(slave)
    output = bytearray()

    def wait_for(condition):
        deadline = time.monotonic() + 8
        while not condition():
            if time.monotonic() >= deadline:
                pytest.fail(f"Terminal timed out: {output[-500:]!r}")
            if select.select([master], [], [], 0.05)[0]:
                output.extend(os.read(master, 65536))

    with subprocess.Popen(
        [sys.executable, "-m", "logician", "--config", str(root / "settings.json"),
         "--state-dir", str(root / "state"), "--context-window", "4096",
         "--base-url", "http://127.0.0.1:1/v1", "--model", "test", "--no-skills", "--no-checkpoints"],
        cwd=root, env={**os.environ, "TERM": "xterm-256color", "PROMPT_TOOLKIT_NO_CPR": "1"},
        stdin=slave, stdout=slave, stderr=slave, start_new_session=True,
    ) as proc:
        try:
            wait_for(lambda: b"Send" in output)
            yield master, proc, output, wait_for
            os.write(master, b"\x04")
            wait_for(lambda: proc.poll() is not None)
            assert proc.returncode == 0, output[-500:]
            assert terminal_settings(slave) == original
            assert output.rfind(b"\x1b[?25h") > output.rfind(b"\x1b[?25l") >= 0
        finally:
            if proc.poll() is None:
                proc.kill()
            os.close(master)
            os.close(slave)


def test_resize_redraws_and_restores_terminal(tmp_path):
    with terminal(tmp_path) as (master, proc, output, wait_for):
        output.clear()
        termios.tcsetwinsize(master, (22, 64))
        proc.send_signal(signal.SIGWINCH)
        wait_for(lambda: b"Send" in output)


def test_interrupt_reaps_running_command_and_restores_terminal(tmp_path):
    with terminal(tmp_path) as (master, _, output, wait_for):
        pidfile = tmp_path / "child.pid"
        os.write(master, b"!echo $$ > child.pid && exec sleep 30\r")
        wait_for(lambda: pidfile.exists() and pidfile.stat().st_size)
        pid = int(pidfile.read_text())
        os.kill(pid, 0)
        os.write(master, b"\x03")
        wait_for(lambda: b"Interrupted" in output)
        with pytest.raises(ProcessLookupError):
            os.kill(pid, 0)
