"""Real detached processes: persistence, logs, deadlines, and explicit cleanup."""

import asyncio
import json
import os
import shlex
import subprocess
import sys
import time
from pathlib import Path

import httpx2
import pytest

from logician.background import ACTIVE, BackgroundJobs, save
from logician.shell import Shell


@pytest.fixture
async def shell(tmp_path):
    instance = Shell(tmp_path, lambda *args, **kwargs: None, timeout_s=1, output_dir=tmp_path / "outputs")
    yield instance
    await instance.close()
    for job in await instance.background_jobs.list():
        if job["state"] in ACTIVE:
            await instance.background_jobs.stop(job["job_id"])


async def finished(jobs, job_id):
    async with asyncio.timeout(8):
        while True:
            result = await jobs.status(job_id)
            if result["state"] not in ACTIVE:
                return result
            await asyncio.sleep(0.05)


async def test_background_survives_foreground_cleanup_and_reopens_in_same_session(shell):
    result = await shell.execute({"command": "echo server-output; sleep 60", "background": True})
    assert result["background"] and result["running"] and result["job_id"]
    foreground = await shell.execute({"command": "echo foreground"})
    assert foreground["exit_code"] == 0 and foreground["output"] == "foreground\n"
    await shell.close()
    await asyncio.sleep(1.1)  # Background jobs ignore the configured one-second foreground timeout.
    resumed = Shell(shell.workspace, shell.emit, output_dir=shell.output_dir)
    assert (await resumed.execute({"action": "status", "job_id": result["job_id"]}))["running"]
    logs = await resumed.execute({"action": "logs", "job_id": result["job_id"]})
    assert "server-output" in logs["output"]
    assert Path(logs["output_path"]).stat().st_mode & 0o777 == 0o600
    stopped = await resumed.execute({"action": "stop", "job_id": result["job_id"]})
    assert stopped["state"] == "stopped" and not stopped["running"]
    assert (await resumed.execute({"action": "stop", "job_id": result["job_id"]}))["state"] == "stopped"


async def test_interrupting_foreground_leaves_background_running(shell):
    started = await shell.execute({"command": "sleep 60", "background": True})
    entered = asyncio.Event()
    shell.emit = lambda *args, **data: entered.set() if "foreground-ready" in data.get("text", "") else None
    task = asyncio.create_task(shell.execute({"command": "echo foreground-ready; sleep 60"}))
    await asyncio.wait_for(entered.wait(), 2)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    await shell.close()
    assert (await shell.background_jobs.status(started["job_id"]))["state"] == "running"


async def test_stop_escalates_when_command_ignores_term(shell):
    started = await shell.execute({"command": "trap '' TERM; echo ignoring-term; while :; do sleep 1; done",
                                  "background": True})
    async with asyncio.timeout(2):
        while "ignoring-term" not in (await shell.background_jobs.logs(started["job_id"]))["output"]:
            await asyncio.sleep(0.02)
    stopped = await asyncio.wait_for(shell.background_jobs.stop(started["job_id"]), 8)
    assert stopped["state"] == "stopped" and stopped["exit_code"] == -9


async def test_real_webserver_is_checked_separately_from_launch(shell, tmp_path):
    script = (
        # HTTPServer.server_bind performs a reverse DNS lookup before serving.
        "from http.server import SimpleHTTPRequestHandler; "
        "from socketserver import TCPServer; "
        "from pathlib import Path; "
        "server=TCPServer(('127.0.0.1',0),SimpleHTTPRequestHandler); "
        "Path('port.tmp').write_text(str(server.server_address[1])); "
        "Path('port.tmp').rename('port'); server.serve_forever()"
    )
    result = await shell.execute({"command": f"{shlex.quote(sys.executable)} -u -c {shlex.quote(script)}",
                                  "background": True})
    assert "not a readiness check" in result["output"]
    async with asyncio.timeout(4):
        while not (tmp_path / "port").exists():
            await asyncio.sleep(0.02)
    port = int((tmp_path / "port").read_text())
    async with httpx2.AsyncClient() as client:
        response = await client.get(f"http://127.0.0.1:{port}/", timeout=2)
    assert response.status_code == 200
    await shell.execute({"action": "stop", "job_id": result["job_id"]})
    async with httpx2.AsyncClient() as client:
        with pytest.raises(httpx2.ConnectError):
            await client.get(f"http://127.0.0.1:{port}/", timeout=1)


@pytest.mark.parametrize("code", [0, 7])
async def test_exit_code_and_logs_are_durable(shell, code):
    started = await shell.execute({"command": f"echo completed; exit {code}", "background": True})
    info = await finished(shell.background_jobs, started["job_id"])
    assert info["state"] == "exited" and info["exit_code"] == code
    assert (await shell.background_jobs.logs(info["job_id"]))["output"] == "completed\n"
    assert not Path(json.loads((shell.background_jobs.folder(info["job_id"]) / "config.json").read_text())["socket"]).exists()


async def test_explicit_background_deadline_is_enforced(shell):
    started = await shell.execute({"command": "sleep 60", "background": True, "timeout_s": 1})
    info = await finished(shell.background_jobs, started["job_id"])
    assert info["state"] == "timed_out" and info["exit_code"] != 0


async def test_logs_are_bounded_and_keep_full_file(shell):
    script = "print('x'*40000)"
    started = await shell.execute({"command": f"{shlex.quote(sys.executable)} -c {shlex.quote(script)}",
                                  "background": True})
    await finished(shell.background_jobs, started["job_id"])
    result = await shell.execute({"action": "logs", "job_id": started["job_id"]})
    assert result["truncated"] and result["output_bytes"] == 40001
    assert len(result["output"].encode()) <= 16384
    assert Path(result["output_path"]).stat().st_size == 40001


async def test_job_id_is_session_scoped_and_validated(shell, tmp_path):
    started = await shell.execute({"command": "sleep 60", "background": True})
    other_session = BackgroundJobs(tmp_path / "other-session" / "jobs")
    with pytest.raises(ValueError, match="not found in this session"):
        await other_session.stop(started["job_id"])
    with pytest.raises(ValueError, match="complete 16-character"):
        await shell.background_jobs.logs("../../etc/passwd")
    assert (await shell.background_jobs.status(started["job_id"]))["state"] == "running"


async def test_missing_supervisor_is_unknown_and_never_signals_saved_pid(tmp_path, monkeypatch):
    folder = tmp_path / "0123456789abcdef"
    folder.mkdir()
    save(folder / "status.json", {"job_id": folder.name, "state": "running", "pid": os.getpid()})
    save(folder / "config.json", {"socket": str(tmp_path / "missing.sock"), "token": "test"})
    signals = []
    monkeypatch.setattr(os, "killpg", lambda *args: signals.append(args))
    jobs = BackgroundJobs(tmp_path)
    assert (await jobs.status(folder.name))["state"] == "unknown"
    with pytest.raises(ValueError, match="No PID was signaled"):
        await jobs.stop(folder.name)
    assert not signals


async def test_background_survives_launcher_exit_and_can_be_stopped_by_cli(tmp_path):
    session_id = "a" * 32
    output_dir = tmp_path / "sessions" / session_id / "outputs"
    code = """
import asyncio,json,sys
from pathlib import Path
from logician.shell import Shell
async def main():
    shell=Shell(Path(sys.argv[1]),lambda *a,**kw:None,output_dir=Path(sys.argv[2]))
    print(json.dumps(await shell.execute({'command':'echo persisted; sleep 60','background':True})))
    await shell.close()
asyncio.run(main())
"""
    result = await asyncio.to_thread(subprocess.run, [sys.executable, "-c", code, str(tmp_path), str(output_dir)],
                                    capture_output=True, text=True, timeout=6)
    assert result.returncode == 0, result.stderr
    job_id = json.loads(result.stdout)["job_id"]
    jobs = BackgroundJobs(output_dir / "jobs")
    try:
        assert (await jobs.status(job_id))["state"] == "running"
        command = [sys.executable, "-m", "logician", "jobs", "--session", session_id,
                   "--state-dir", str(tmp_path)]
        listed = await asyncio.to_thread(subprocess.run, [*command, "list"], capture_output=True, text=True, timeout=6)
        assert listed.returncode == 0, listed.stderr
        assert json.loads(listed.stdout)[0]["job_id"] == job_id
        stopped = await asyncio.to_thread(subprocess.run, [*command, "stop", job_id],
                                         capture_output=True, text=True, timeout=8)
        assert stopped.returncode == 0, stopped.stderr
        assert json.loads(stopped.stdout)["state"] == "stopped"
    finally:
        await jobs.stop(job_id)


async def test_stop_cleans_up_child_process_group(shell, tmp_path):
    started = await shell.execute({"command": "sleep 60 & echo $! > child.pid; wait", "background": True})
    async with asyncio.timeout(3):
        while not (tmp_path / "child.pid").exists():
            await asyncio.sleep(0.02)
    child = int((tmp_path / "child.pid").read_text())
    await shell.background_jobs.stop(started["job_id"])
    # Linux may retain a dead orphan as a zombie briefly; it is no longer executing.
    stat = Path(f"/proc/{child}/stat")
    assert not stat.exists() or stat.read_text().split(") ", 1)[1].startswith("Z ")


@pytest.mark.parametrize("arguments", [
    {"command": "echo no", "background": "true"},
    {"action": "stop", "job_id": "../bad"},
    {"action": "list", "command": "echo no"},
    {"job_id": "a" * 16, "command": "echo no"},
])
async def test_invalid_background_arguments_are_rejected(shell, arguments):
    with pytest.raises(ValueError):
        await shell.execute(arguments)


def test_darwin_supervisor_reaps_exit_without_waitid(monkeypatch):
    from logician.background import running

    def unexpected(*args):
        pytest.fail("Darwin should monitor jobs with Popen.poll")

    with subprocess.Popen([sys.executable, "-c", "raise SystemExit(7)"]) as process:
        monkeypatch.setattr(sys, "platform", "darwin")
        monkeypatch.setattr(os, "waitid", unexpected, raising=False)
        monkeypatch.setattr(os, "WNOWAIT", 1, raising=False)
        deadline = time.monotonic() + 3
        while running(process):
            assert time.monotonic() < deadline
            time.sleep(0.01)
        assert process.returncode == 7
