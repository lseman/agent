"""One bash command at a time, with streaming output and a bounded runtime."""

import asyncio
import codecs
import copy
import json
import os
import signal
import tempfile
import time
from pathlib import Path

from . import hooks
from .background import ACTIVE, BackgroundJobs, signal_group

OUTPUT_LIMIT = 16 * 1024

TOOL = {
    "type": "function",
    "function": {
        "name": "bash",
        "description": (
            "Run a bash command in the workspace and return its output and exit code. "
            "timeout_s overrides the configured timeout (120 seconds by default). "
            "Returns a bounded preview and output_path containing the complete raw output."
            " Set background=true for servers, watchers, or long builds: returns job_id immediately; "
            "no timeout applies unless timeout_s is explicit. Launched does not mean ready; check the port/health. "
            "Use action=list, or action=status/logs/stop with job_id, to manage this session's background jobs. "
            "Background jobs survive interrupts and exit; stop them explicitly."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "command": {"type": "string"},
                "timeout_s": {"type": "integer", "minimum": 1, "maximum": 86400},
                "background": {"type": "boolean"},
                "action": {"type": "string", "enum": ["list", "status", "logs", "stop"]},
                "job_id": {"type": "string"},
            },
            "required": [],
            "additionalProperties": False,
        },
    },
}


def tool_schema(*, interactive=False):
    if not interactive:
        return TOOL
    tool = copy.deepcopy(TOOL)
    tool["function"]["parameters"]["properties"]["description"] = {
        "type": "string", "maxLength": 200,
        "description": "Optional brief title describing the command's purpose in the user's language, "
                       "such as 'Run parser tests'. This title is only for display.",
    }
    return tool


def command_description(arguments):
    value = arguments.get("description") if isinstance(arguments, dict) else None
    if not isinstance(value, str):
        return None
    return " ".join("".join(c for c in value if c.isprintable() or c.isspace()).split())[:200] or None


class Shell:
    def __init__(self, workspace: Path, emit, *, env=None, timeout_s=120, output_dir=None, hooks_config=None):
        self.workspace, self.emit, self.env = workspace, emit, env
        self.hooks = hooks_config or {}
        self.session_id = None
        self.timeout_s = timeout_s
        environment = env if env is not None else os.environ
        state = environment.get("LOGICIAN_STATE_DIR") or str(
            Path(os.getenv("XDG_DATA_HOME") or Path.home() / ".local/share") / "logician-python")
        self.output_dir = Path(output_dir) if output_dir is not None else Path(state) / "outputs"
        self.process = None
        self._stop_task = None

    @property
    def background_jobs(self):
        return BackgroundJobs(self.output_dir / "jobs")

    def _event(self, command, *, background):
        return {"session": self.session_id, "cwd": str(self.workspace), "command": command,
                "background": background}

    async def _terminate(self, process):
        signal_group(process.pid, signal.SIGTERM)
        try:
            # Let shell clients close their transports and child servers first.
            await asyncio.wait_for(process.wait(), 5)
        except TimeoutError:
            pass
        finally:
            signal_group(process.pid, signal.SIGKILL)
            await process.wait()

    async def _stop(self, process):
        if self._stop_task is None:
            self._stop_task = asyncio.create_task(self._terminate(process))
        await asyncio.shield(self._stop_task)

    async def execute(self, arguments):
        if not isinstance(arguments, dict):
            raise ValueError("bash arguments must be an object")  # noqa: TRY004
        if "description" in arguments:
            title = arguments["description"]
            if not isinstance(title, str) or not title.strip() or len(title) > 200:
                raise ValueError("description must be nonempty text of at most 200 characters")
        if set(arguments) - {"command", "description", "timeout_s", "background", "action", "job_id"}:
            raise ValueError("Unsupported bash argument")
        if "action" in arguments:
            if set(arguments) - {"action", "job_id", "description"}:
                raise ValueError("Job actions cannot include a command or execution options")
            action = arguments["action"]
            if action not in ("list", "status", "logs", "stop"):
                raise ValueError("Job action must be list, status, logs, or stop")
            if action == "list":
                if "job_id" in arguments:
                    raise ValueError("list does not accept a job_id")
                jobs = await self.background_jobs.list()
                return {"background": True, "jobs": jobs, "output": json.dumps(jobs)}
            result = await getattr(self.background_jobs, action)(arguments.get("job_id"))
            return {**result, "background": True,
                    "running": None if result["state"] == "unknown" else result["state"] in ACTIVE,
                    "output": result.get("output", f"Job {result['job_id']}: {result['state']}")}
        if "job_id" in arguments:
            raise ValueError("job_id requires a job action")
        command = arguments.get("command")
        timeout = arguments.get("timeout_s", self.timeout_s)
        if not isinstance(command, str) or not command.strip():
            raise ValueError("Provide a nonempty command")
        if isinstance(timeout, bool) or not isinstance(timeout, int) or not 1 <= timeout <= 86400:
            raise ValueError("timeout_s must be an integer between 1 and 86400")
        background = arguments.get("background", False)
        if type(background) is not bool:
            raise ValueError("background must be a boolean")
        blocked = await hooks.run_event("pre_bash", self._event(command, background=background),
                                        self.workspace, self.hooks, blocking=True)
        if blocked:
            raise ValueError(f"Blocked by the pre_bash hook: {blocked}")
        if background:
            result = await self.background_jobs.start(command, self.workspace, self.env, arguments.get("timeout_s"))
            await hooks.run_event("post_bash", {**self._event(command, background=True),
                                                "job_id": result["job_id"]}, self.workspace, self.hooks)
            return {**result, "background": True,
                    "running": None if result["state"] == "unknown" else result["state"] in ACTIVE,
                    "output": f"Background job {result['job_id']}: {result['state']}. "
                              "Launch is not a readiness check. Inspect logs and verify its port/health endpoint."}
        if self.process is not None:
            raise ValueError("A bash command is already running")
        self.output_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        with tempfile.NamedTemporaryFile(prefix="bash-", suffix=".log", dir=self.output_dir, delete=False) as log:
            started = time.monotonic()
            result = await self._execute(command, timeout, log)
            await hooks.run_event("post_bash", {**self._event(command, background=False),
                                                "exit_code": result["exit_code"],
                                                "duration_s": round(time.monotonic() - started, 3)},
                                  self.workspace, self.hooks)
            return result

    async def _execute(self, command, timeout, log):
        process = await asyncio.create_subprocess_exec(
            "bash", "--noprofile", "--norc", "-c", command,
            cwd=self.workspace, env=self.env, stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT,
            start_new_session=True,
        )
        self.process = process
        self._stop_task = None
        output, head, total = bytearray(), bytearray(), 0
        truncated = timed_out = False
        decoder = codecs.getincrementaldecoder("utf-8")("replace")

        def record(data):
            nonlocal truncated, total
            log.write(data)
            log.flush()
            total += len(data)
            if len(head) < 4096:
                head.extend(data[:4096 - len(head)])
            output.extend(data)
            if len(output) > OUTPUT_LIMIT:
                del output[:-OUTPUT_LIMIT]
                truncated = True
            text = decoder.decode(data)
            if text:
                self.emit("shell_output", text=text)

        async def read():
            while data := await process.stdout.read(4096):
                record(data)
            final = decoder.decode(b"", final=True)
            if final:
                self.emit("shell_output", text=final)
            await process.wait()

        reader = asyncio.create_task(read())
        try:
            try:
                await asyncio.wait_for(asyncio.shield(reader), timeout)
            except TimeoutError:
                timed_out = True
            finally:
                await self._stop(process)
                await reader
            preview = output.decode(errors="replace")
            if truncated:
                tail = output[-12288:]
                omitted = total - len(head) - len(tail)
                preview = (head.decode(errors="replace") +
                           f"\n… {omitted} bytes omitted; full output: {log.name} …\n" +
                           tail.decode(errors="replace"))
            return {"exit_code": process.returncode, "output": preview,
                    "output_path": str(Path(log.name).resolve()), "output_bytes": total,
                    "truncated": truncated, "timed_out": timed_out}
        finally:
            if not reader.done():
                reader.cancel()
                await asyncio.gather(reader, return_exceptions=True)
            self.process = None

    async def close(self):
        if self.process:
            await self._stop(self.process)
