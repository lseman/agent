"""Session-owned background commands, supervised independently of the terminal."""

import argparse
import asyncio
import json
import os
import secrets
import signal
import socket
import subprocess
import sys
import tempfile
import time
from contextlib import suppress
from pathlib import Path

ACTIVE = {"starting", "running", "stopping", "unknown"}
_children = []  # Popen objects never kill a detached supervisor when the UI exits.


def signal_group(pid, sig):
    # The process group can exit between checking its status and sending the signal.
    with suppress(ProcessLookupError):
        os.killpg(pid, sig)


def save(path, data):
    temporary = path.with_suffix(".tmp")
    with temporary.open("w", encoding="utf-8") as stream:
        os.chmod(temporary, 0o600)
        json.dump(data, stream)
    temporary.replace(path)


def tail(path):
    try:
        with path.open("rb") as stream:
            size = stream.seek(0, 2)
            stream.seek(max(0, size - 16384))
            return size, stream.read(16384).decode(errors="replace")
    except FileNotFoundError:
        return 0, ""


def running(process):
    # Darwin exposes waitid from Python 3.13, but observing exits with
    # WNOWAIT can strand the supervisor. Keep using Popen.poll there.
    if sys.platform != "darwin" and hasattr(os, "waitid") and hasattr(os, "WNOWAIT"):
        # Keep the group leader unreaped until cleanup to prevent PID reuse.
        return os.waitid(os.P_PID, process.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is None
    return process.poll() is None


class BackgroundJobs:
    def __init__(self, directory):
        self.directory = Path(directory).resolve()

    def folder(self, job_id):
        if not isinstance(job_id, str) or len(job_id) != 16 or any(c not in "0123456789abcdef" for c in job_id):
            raise ValueError("Use a complete 16-character job ID from /jobs")
        folder = self.directory / job_id
        if not (folder / "status.json").is_file():
            raise ValueError("Background job not found in this session")
        return folder

    async def request(self, job_id, action):
        config = json.loads((self.folder(job_id) / "config.json").read_text())
        try:
            async with asyncio.timeout(2):
                reader, writer = await asyncio.open_unix_connection(config["socket"])
                try:
                    writer.write(json.dumps({"token": config["token"], "action": action}).encode() + b"\n")
                    await writer.drain()
                    return json.loads(await reader.readline())
                finally:
                    writer.close()
                    await writer.wait_closed()
        except (OSError, TimeoutError, ValueError) as error:
            raise ValueError("Job supervisor unavailable; process status is unverified. No PID was signaled.") from error

    async def status(self, job_id):
        folder = self.folder(job_id)
        info = json.loads((folder / "status.json").read_text())
        if info["state"] in ACTIVE:
            try:
                info = await self.request(job_id, "status")
            except ValueError:
                latest = json.loads((folder / "status.json").read_text())
                info = latest if latest["state"] not in ACTIVE else {**latest, "state": "unknown"}
        return info

    async def list(self):
        for process in list(_children):
            if process.poll() is not None:
                _children.remove(process)
        def snapshots():
            folders = sorted(self.directory.glob("*/status.json"), key=lambda path: path.stat().st_mtime, reverse=True)
            return [path.parent.name for index, path in enumerate(folders)
                    if index < 64 or json.loads(path.read_text())["state"] in ACTIVE]
        ids = await asyncio.to_thread(snapshots)
        semaphore = asyncio.Semaphore(8)
        async def inspect(job_id):
            async with semaphore:
                return await self.status(job_id)
        return await asyncio.gather(*(inspect(job_id) for job_id in ids))

    async def start(self, command, workspace, env, timeout=None):
        if sum(job["state"] in ACTIVE for job in await self.list()) >= 16:
            raise ValueError("This session already has 16 active background jobs; stop one first")
        self.directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        job_id = secrets.token_hex(8)
        folder = self.directory / job_id
        folder.mkdir(mode=0o700)
        token = secrets.token_hex(24)
        endpoint = str(Path(tempfile.gettempdir()) / f"logician-job-{os.getuid()}-{token[:24]}.sock")
        save(folder / "config.json", {"command": command, "workspace": str(workspace),
                                     "timeout": timeout, "token": token, "socket": endpoint})
        save(folder / "status.json", {"job_id": job_id, "state": "starting", "command": command[:4096],
                                     "workspace": str(workspace), "pid": None, "exit_code": None,
                                     "started_at": time.time(), "output_path": str(folder / "output.log")})

        async def launch():
            with (folder / "supervisor.log").open("ab") as log:
                os.chmod(log.name, 0o600)
                process = await asyncio.to_thread(subprocess.Popen,
                    [sys.executable, str(Path(__file__).resolve()), "--worker", str(folder)],
                    cwd=workspace, env=env, stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                    start_new_session=True)
            _children.append(process)
            for _ in range(100):
                info = json.loads((folder / "status.json").read_text())
                if info["state"] != "starting":
                    return info
                if process.poll() is not None:
                    raise ValueError(f"Background supervisor failed; inspect {folder / 'supervisor.log'}")
                await asyncio.sleep(0.05)
            raise ValueError(f"Background startup unconfirmed; inspect /jobs status {job_id}")

        task = asyncio.create_task(launch())
        try:
            return await asyncio.shield(task)
        except asyncio.CancelledError:
            try:
                await task
                await self.stop(job_id)
            except (ValueError, OSError):
                pass  # The persisted job remains discoverable if startup failed.
            raise

    async def logs(self, job_id):
        info = await self.status(job_id)
        path = Path(info["output_path"])
        size, output = await asyncio.to_thread(tail, path)
        return {**info, "output": output, "output_bytes": size, "truncated": size > 16384}

    async def stop(self, job_id):
        info = await self.status(job_id)
        if info["state"] not in ACTIVE:
            return info
        await self.request(job_id, "stop")
        for _ in range(140):
            info = json.loads((self.folder(job_id) / "status.json").read_text())
            if info["state"] not in ACTIVE:
                return info
            await asyncio.sleep(0.05)
        raise ValueError("Job is still stopping; check /jobs again")


def supervise(folder):
    config = json.loads((folder / "config.json").read_text())
    info = json.loads((folder / "status.json").read_text())
    process = None
    stop_at = None
    stopped = timed_out = False
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        server.bind(config["socket"])
        os.chmod(config["socket"], 0o600)
        server.listen(8)
        server.settimeout(0.2)
        with (folder / "output.log").open("ab", buffering=0) as log:
            os.chmod(log.name, 0o600)
            process = subprocess.Popen(["bash", "--noprofile", "--norc", "-c", config["command"]],
                cwd=config["workspace"], stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                start_new_session=True)
            info.update(state="running", pid=process.pid)
            save(folder / "status.json", info)
            deadline = time.monotonic() + config["timeout"] if config["timeout"] else None
            while running(process):
                now = time.monotonic()
                if stop_at is None and (stopped or (deadline is not None and now >= deadline)):
                    timed_out = not stopped
                    stop_at = now
                    info["state"] = "stopping"
                    save(folder / "status.json", info)
                    signal_group(process.pid, signal.SIGTERM)
                if stop_at is not None and now - stop_at >= 5:
                    signal_group(process.pid, signal.SIGKILL)
                try:
                    connection, _ = server.accept()
                except TimeoutError:
                    continue
                with connection:
                    connection.settimeout(0.5)
                    try:
                        with connection.makefile("rb") as incoming:
                            request = json.loads(incoming.readline(4096))
                        if request.get("token") != config["token"]:
                            continue
                        if request.get("action") == "stop":
                            stopped = True
                        connection.sendall(json.dumps(info).encode() + b"\n")
                    except (OSError, ValueError):
                        continue
            info.update(state="timed_out" if timed_out else "stopped" if stopped else "exited",
                        finished_at=time.time())
    except Exception as error:  # noqa: BLE001 -- supervisor persists failures for a later session.
        info.update(state="failed", error=str(error), finished_at=time.time())
    finally:
        if process is not None:
            if process.returncode is None:
                signal_group(process.pid, signal.SIGKILL)
            info["exit_code"] = process.wait()
        save(folder / "status.json", info)
        server.close()
        Path(config["socket"]).unlink(missing_ok=True)


def main(argv, default_dir):
    parser = argparse.ArgumentParser(prog="logician jobs", description="Inspect background jobs in a saved session")
    parser.add_argument("action", choices=("list", "status", "logs", "stop"), nargs="?", default="list")
    parser.add_argument("job_id", nargs="?")
    parser.add_argument("--session", required=True)
    parser.add_argument("--state-dir", type=Path, default=default_dir)
    args = parser.parse_args(argv)
    if len(args.session) != 32 or any(c not in "0123456789abcdef" for c in args.session):
        parser.error("Use the complete session ID")
    jobs = BackgroundJobs(args.state_dir.expanduser() / "sessions" / args.session / "outputs" / "jobs")
    if args.action != "list" and not args.job_id:
        parser.error("This action requires a job ID")
    try:
        result = asyncio.run(jobs.list() if args.action == "list" else getattr(jobs, args.action)(args.job_id))
        print(json.dumps(result, indent=2))
    except (ValueError, OSError) as error:
        parser.exit(1, str(error) + "\n")


if __name__ == "__main__":
    if len(sys.argv) != 3 or sys.argv[1] != "--worker":
        raise SystemExit("Internal job supervisor; use logician jobs instead")
    supervise(Path(sys.argv[2]))
