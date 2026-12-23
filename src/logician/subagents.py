"""Task-scoped, read-only delegation. Child transcripts stay outside the session catalog."""

import asyncio
import os
import stat
from contextlib import ExitStack
from dataclasses import dataclass, field, replace
from pathlib import Path

from .provider import Provider
from .session import Session


def _tool(name, description, **properties):
    return {"type": "function", "function": {
        "name": name, "description": description,
        "parameters": {"type": "object", "properties": properties, "required": list(properties),
                       "additionalProperties": False},
    }}


STRING = {"type": "string"}
PARENT_TOOLS = [
    _tool("spawn_agent", "Start an independent read-only investigation. Give a self-contained task. "
          "Wait for its findings before finishing. No edits, commands or nested agents.",
          role={"type": "string", "enum": ["explorer", "reviewer"]}, task=STRING),
    _tool("wait_agent", "Collect one agent's findings by ID, or use all for every agent.", agent_id=STRING),
    _tool("stop_agent", "Cancel a running agent by ID, or use all.", agent_id=STRING),
]
CHILD_TOOLS = [
    _tool("list_files", "List one workspace directory. Start with .", path=STRING),
    _tool("read_file", "Read numbered lines starting at line 1 or later.", path=STRING,
          start_line={"type": "integer", "minimum": 1}),
    _tool("search_text", "Find literal text under a directory or in a file. Start with .", path=STRING,
          query=STRING),
]
ROLES = {
    "explorer": "Map relevant code, dependencies and behavior. Cite file paths and line numbers.",
    "reviewer": "Review for concrete bugs and missing tests. Give severity, file:line and reproduction evidence.",
}
SKIP = {".git", ".venv", "node_modules", "__pycache__", "venv", "target", "dist"}


class Workspace:
    """Open each component relative to a pinned directory, refusing symlinks and special files."""

    def __init__(self, config):
        self.root = config.workspace.resolve()
        self.excluded = {p.resolve() for p in (config.state_dir, config.config_path, config.mcp_config) if p}

    def allowed(self, path):
        return (not any(part.startswith(".") or part in SKIP for part in path.parts)
                and self.root / path not in self.excluded)

    def inspect(self, name, args):
        if not isinstance(args, dict) or not isinstance(args.get("path"), str):
            raise ValueError("Expected a relative workspace path")  # noqa: TRY004
        path = Path(args["path"])
        if path.is_absolute() or not self.allowed(path) or any(
                self.root / parent in self.excluded for parent in path.parents):
            raise ValueError("Path outside readable workspace")
        if name not in {"list_files", "read_file", "search_text"}:
            raise ValueError("Read-only agents can only list, read and search files")
        start = args.get("start_line", 1)
        query = args.get("query", "")
        if type(start) is not int or start < 1:
            raise ValueError("Invalid start_line")
        if name == "search_text" and (not isinstance(query, str) or not 1 <= len(query) <= 256):
            raise ValueError("Expected a nonempty literal query up to 256 characters")

        rows = []
        budget = 16 * 1024 * 1024
        remaining = 3000
        truncated = False

        def visit(fd, relative, depth):
            nonlocal budget, remaining, truncated
            if stat.S_ISDIR(os.fstat(fd).st_mode):
                if name == "read_file":
                    raise ValueError("Expected a file")
                with os.scandir(fd) as entries:
                    for entry in entries:
                        if remaining <= 0 or budget <= 0 or len(rows) >= 150:
                            truncated = True
                            break
                        remaining -= 1
                        child = relative / entry.name
                        if not self.allowed(child) or entry.is_symlink():
                            continue
                        directory = entry.is_dir(follow_symlinks=False)
                        if not directory and not entry.is_file(follow_symlinks=False):
                            continue
                        if name == "list_files":
                            rows.append(str(child) + ("/" if directory else ""))
                        elif depth < 24:
                            try:
                                child_fd = os.open(entry.name, flags, dir_fd=fd)
                                try:
                                    visit(child_fd, child, depth + 1)
                                finally:
                                    os.close(child_fd)
                            except OSError:
                                continue
                        else:
                            truncated = True
                return
            if name == "list_files" or not stat.S_ISREG(os.fstat(fd).st_mode):
                raise ValueError("Expected a directory or regular file")
            size = min(1024 * 1024, budget)
            raw = os.read(fd, size)
            budget -= len(raw)
            if os.fstat(fd).st_size > len(raw):
                truncated = True
            if b"\0" in raw:
                return
            for number, line in enumerate(raw.decode(errors="replace").splitlines(), 1):
                if name == "search_text":
                    if query not in line:
                        continue
                    prefix = f"{relative}:"
                elif number < start:
                    continue
                else:
                    prefix = ""
                rows.append(f"{prefix}{number}: {line[:600]}")
                if len(rows) >= 150:
                    truncated = True
                    break

        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
        with ExitStack() as stack:
            fd = os.open(self.root, flags | os.O_DIRECTORY)
            stack.callback(os.close, fd)
            for part in path.parts:
                fd = os.open(part, flags, dir_fd=fd)
                stack.callback(os.close, fd)
            visit(fd, path, 0)
        output = "\n".join(sorted(rows) if name == "list_files" else rows)
        return {"output": output[:8000], "truncated": truncated or len(output) > 8000}


@dataclass(slots=True)
class Worker:
    id: str
    role: str
    task: str
    state: str = "running"
    activity: list[str] = field(default_factory=list)
    output: str = ""
    job: asyncio.Task | None = None

    def result(self):
        return {"agent_id": self.id, "role": self.role, "state": self.state, "output": self.output}


class Team:
    def __init__(self, config, session, emit, *, provider=None):
        self.provider = provider
        self.config = config
        self.directory = session.path.parent / session.id / "agents"
        self.emit = emit
        self.workers: dict[str, Worker] = {}

    def select(self, key):
        if key == "all":
            return list(self.workers.values())
        if not isinstance(key, str) or key not in self.workers:
            raise ValueError("Unknown agent ID")
        return [self.workers[key]]

    def stop(self, key="all"):
        for worker in self.select(key):
            if not worker.job.done() and not worker.job.cancelling():
                worker.job.cancel()

    async def close(self):
        self.stop()
        if self.workers:
            await asyncio.wait([w.job for w in self.workers.values()])

    async def call(self, name, args):
        if not isinstance(args, dict):
            raise ValueError("Expected an object")  # noqa: TRY004
        if name == "spawn_agent":
            role, task = args.get("role"), args.get("task")
            if (not isinstance(role, str) or role not in ROLES
                    or not isinstance(task, str) or not 0 < len(task.strip()) <= 4000):
                raise ValueError("Supply an explorer or reviewer role and a task up to 4000 characters")
            if len(self.workers) >= 8:
                raise ValueError("Reached eight agents for this task")
            if sum(not w.job.done() for w in self.workers.values()) >= self.config.max_subagents:
                raise ValueError("Agent limit reached. Wait for an existing agent first.")
            worker = Worker(f"a{len(self.workers) + 1}", role, task.strip())
            self.workers[worker.id] = worker
            worker.job = asyncio.create_task(self.run(worker), name=f"logician-{worker.id}")
            worker.job.add_done_callback(lambda job: self.finished(worker, job))
            self.emit("agent_started", agent_id=worker.id, role=role, task=task)
            return worker.result()
        key = args.get("agent_id")
        workers = self.select(key)
        if name == "stop_agent":
            self.stop(key)
        if workers:
            await asyncio.wait([w.job for w in workers])
        return {"agents": [w.result() for w in workers]}

    def finished(self, worker, job):
        if job.cancelled():
            worker.state = "stopped"
        elif error := job.exception():
            worker.state = "failed"
            worker.output = ("Agent timed out after five minutes" if isinstance(error, TimeoutError)
                             else f"{type(error).__name__}: child investigation failed")
        else:
            worker.state = "completed"
            worker.output = job.result()
        self.emit("agent_finished", **worker.result(), task=worker.task, activity=worker.activity[-20:])

    async def run(self, worker):
        from .agent import Agent

        def observe(event, **data):
            if event == "tool_start":
                detail = f"{data['name']} {data['arguments'][:180]}"
                worker.activity.append(detail)
                self.emit("agent_activity", agent_id=worker.id, detail=detail)
            elif event == "usage":
                self.emit("agent_usage", agent_id=worker.id, usage=data)

        config = replace(self.config, state_dir=self.directory, checkpoints=False, subagents=False,
                         context_mode="manual", trace_requests=False, max_turns=min(15, self.config.max_turns))
        provider = Provider(config)
        try:
            async with asyncio.timeout(300):
                if isinstance(self.provider, Provider):
                    provider.inherit_capacity(self.provider)
                else:
                    await provider.initialize()
                session = Session(self.directory, config.workspace)
                try:
                    child = Agent(config, session, provider, None, observe, reader=Workspace(self.config),
                                  role=worker.role)
                    await child.run(worker.task)
                    answer = session.messages[-1]["content"]
                    return answer if len(answer) <= 4000 else answer[:3986] + "… [truncated]"
                finally:
                    session.close()
        finally:
            await provider.close()
