"""Validated settings: CLI overrides environment, config.json, then defaults."""

import fcntl
import json
import math
import os
import tempfile
from dataclasses import dataclass
from pathlib import Path

DEFAULTS = {
    "model": "unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M",
    "base_url": "http://100.102.123.74:8080/v1",
    "theme": "auto", "max_turns": 100, "checkpoints": True,
    "trace_requests": False, "trace_max_bytes": 32 * 1024 * 1024,
    "bash_timeout_s": 120, "show_thinking": True, "auto_compact": True,
    "compaction_strategy": "summary",
    "snapcompact_shape": "auto", "snapcompact_frame_size": 1568,
    "request_max_retries": 2, "retry_budget_s": 30, "stream_idle_timeout_s": 120,
}
EFFORTS = ("default", "none", "low", "medium", "high", "xhigh", "max")


def validate(data):
    allowed = {*DEFAULTS, "api_key_env", "skills_dir", "no_skills", "context_window",
               "reasoning_effort", "mcp_servers"}
    if not isinstance(data, dict) or set(data) - allowed:
        raise ValueError("config.json must be an object containing supported settings only")
    for key in ("model", "base_url", "api_key_env", "skills_dir"):
        if key in data and (not isinstance(data[key], str) or not data[key].strip()):
            raise ValueError(f"{key} must be a nonempty string")
    if "base_url" in data and not data["base_url"].startswith(("http://", "https://")):
        raise ValueError("base_url must use http or https")
    for key in ("max_turns", "bash_timeout_s", "context_window"):
        value = data.get(key)
        if key in data and not (value is None and key == "context_window") and (type(value) is not int or value < 1):
            raise ValueError(f"{key} must be positive (an integer)")
    if data.get("bash_timeout_s", 120) > 86400:
        raise ValueError("bash_timeout_s must not exceed 86400")
    retries = data.get("request_max_retries", 2)
    if type(retries) is not int or not 0 <= retries <= 20:
        raise ValueError("request_max_retries must be an integer from 0 to 20")
    for key, minimum in (("retry_budget_s", 0), ("stream_idle_timeout_s", 0.01)):
        value = data.get(key, DEFAULTS[key])
        if type(value) not in (int, float) or not math.isfinite(value) or not minimum <= value <= 86400:
            raise ValueError(f"{key} must be a finite number from {minimum} to 86400")
    for key in ("checkpoints", "show_thinking", "auto_compact", "no_skills", "trace_requests"):
        if key in data and not isinstance(data[key], bool):
            raise ValueError(f"{key} must be a boolean")
    trace_limit = data.get("trace_max_bytes", DEFAULTS["trace_max_bytes"])
    if type(trace_limit) is not int or not 65536 <= trace_limit <= 1024 * 1024 * 1024:
        raise ValueError("trace_max_bytes must be an integer from 65536 to 1073741824")
    if data.get("theme", "auto") not in ("auto", "dark", "light"):
        raise ValueError("theme must be auto, dark or light")
    if data.get("reasoning_effort") not in (None, *EFFORTS):
        raise ValueError("Unsupported reasoning_effort")
    if data.get("compaction_strategy", "summary") not in ("summary", "snapcompact"):
        raise ValueError("compaction_strategy must be summary or snapcompact")
    if data.get("snapcompact_shape", "auto") not in ("auto", "8on22-bw", "8on16-bw", "11on16-bw", "cjk16-bw"):
        raise ValueError("Unsupported snapcompact_shape")
    size = data.get("snapcompact_frame_size", 1568)
    if type(size) is not int or not 64 <= size <= 2576:
        raise ValueError("snapcompact_frame_size must be an integer from 64 to 2576")
    if "mcp_servers" in data and not isinstance(data["mcp_servers"], dict):
        raise ValueError("mcp_servers must be an object")
    return data


class Settings:
    def __init__(self, path, *, validator=validate):
        self.path = Path(path)
        self.validator = validator

    def read(self):
        try:
            data = json.loads(self.path.read_text())
        except FileNotFoundError:
            return {}
        except json.JSONDecodeError as error:
            raise ValueError(f"{self.path}:{error.lineno}:{error.colno}: {error.msg}") from error
        try:
            return self.validator(data)
        except ValueError as error:
            raise ValueError(f"{self.path}: {error}") from error

    def update(self, changes, *, initialize=False):
        """Merge under a lock, preserving settings written by another session."""
        self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        lock_path = self.path.with_name(self.path.name + ".lock")
        descriptor = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
        with os.fdopen(descriptor, "a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            data = self.read()
            if initialize and self.path.exists():
                return data
            updates = changes(dict(data)) if callable(changes) else changes
            data = self.validator({**data, **updates})
            temporary = None
            try:
                with tempfile.NamedTemporaryFile(mode="w", dir=self.path.parent, delete=False) as output:
                    temporary = output.name
                    json.dump(data, output, indent=2, ensure_ascii=False)
                    output.write("\n")
                    output.flush()
                    os.fsync(output.fileno())
                os.replace(temporary, self.path)
            finally:
                if temporary and os.path.exists(temporary):
                    os.unlink(temporary)
            return data


def default_config_path():
    return Path(os.getenv("XDG_CONFIG_HOME") or Path.home() / ".config") / "logician" / "config.json"


def settings_path(selected=None, *, state_dir=None):
    explicit = selected or os.getenv("LOGICIAN_CONFIG")
    path = Path(explicit or default_config_path()).expanduser().resolve()
    if not explicit and not path.exists() and state_dir is not None:
        legacy = Path(state_dir) / "config.json"
        if legacy.is_file() and legacy.resolve() != path:
            # Keep the old file as a backup; only the new path is used afterward.
            Settings(path).update(Settings(legacy).read(), initialize=True)
    return path


@dataclass(frozen=True)
class Config:
    model: str
    base_url: str
    api_key: str
    workspace: Path
    state_dir: Path
    max_turns: int = 100
    mcp_config: Path | None = None
    skills_dir: Path | None = None
    context_window: int | None = None
    checkpoints: bool = True
    config_path: Path | None = None
    theme: str = "auto"
    bash_timeout_s: int = 120
    reasoning_effort: str | None = None
    show_thinking: bool = True
    auto_compact: bool = True
    compaction_strategy: str = "summary"
    snapcompact_shape: str = "auto"
    snapcompact_frame_size: int = 1568
    request_max_retries: int = 2
    retry_budget_s: float = 30
    stream_idle_timeout_s: float = 120
    trace_requests: bool = False
    trace_max_bytes: int = 32 * 1024 * 1024

    @classmethod
    def load(cls, args):
        workspace = Path(args.workspace).expanduser().resolve()
        if not workspace.is_dir():
            raise ValueError(f"Workspace is not a directory: {workspace}")
        state_dir = Path(args.state_dir).expanduser().resolve()
        config_path = settings_path(getattr(args, "config", None), state_dir=state_dir)
        settings = Settings(config_path)
        data = settings.read()
        if not config_path.exists():
            data = settings.update(DEFAULTS, initialize=True)
        model = args.model or os.getenv("LOGICIAN_MODEL") or data.get("model", DEFAULTS["model"])
        base_url = args.base_url or os.getenv("OPENAI_BASE_URL") or data.get("base_url", DEFAULTS["base_url"])
        max_turns = args.max_turns if args.max_turns is not None else data.get("max_turns", 100)
        context_window = args.context_window if args.context_window is not None else data.get("context_window")
        theme = getattr(args, "theme", None) or data.get("theme", "auto")
        effort = getattr(args, "effort", None) or data.get("reasoning_effort")
        timeout = getattr(args, "bash_timeout", None)
        timeout = timeout if timeout is not None else data.get("bash_timeout_s", 120)
        validate({"model": model, "base_url": base_url, "max_turns": max_turns,
                  "context_window": context_window, "theme": theme,
                  "reasoning_effort": effort, "bash_timeout_s": timeout})
        mcp_config = Path(args.mcp_config).expanduser().resolve() if args.mcp_config else None
        if mcp_config is not None and not mcp_config.is_file():
            raise ValueError(f"MCP configuration not found: {mcp_config}")
        if mcp_config is None:
            if "mcp_servers" in data:
                mcp_config = config_path
            elif (state_dir / "mcp.json").is_file():
                mcp_config = state_dir / "mcp.json"
        no_skills = args.no_skills if args.no_skills is not None else data.get("no_skills", False)
        if args.skills_dir and args.no_skills is None:
            no_skills = False
        skills_dir = args.skills_dir or data.get("skills_dir") or str(Path.home() / ".agents/skills")
        checkpoints = (not args.no_checkpoints) if args.no_checkpoints is not None else data.get("checkpoints", True)
        return cls(model, base_url, os.getenv(data.get("api_key_env", "OPENAI_API_KEY"), "local"),
                   workspace, state_dir, max_turns, mcp_config,
                   None if no_skills else Path(skills_dir).expanduser().resolve(), context_window,
                   checkpoints, config_path, theme, timeout, effort, data.get("show_thinking", True),
                   auto_compact=data.get("auto_compact", True),
                   compaction_strategy=data.get("compaction_strategy", "summary"),
                   snapcompact_shape=data.get("snapcompact_shape", "auto"),
                   snapcompact_frame_size=data.get("snapcompact_frame_size", 1568),
                   request_max_retries=data.get("request_max_retries", 2),
                   retry_budget_s=data.get("retry_budget_s", 30),
                   stream_idle_timeout_s=data.get("stream_idle_timeout_s", 120),
                   trace_requests=data.get("trace_requests", False),
                   trace_max_bytes=data.get("trace_max_bytes", DEFAULTS["trace_max_bytes"]))
