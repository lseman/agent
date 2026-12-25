"""Validated settings: CLI overrides environment, config.json, then defaults."""

import fcntl
import json
import math
import os
import tempfile
from dataclasses import dataclass, replace
from pathlib import Path
from urllib.parse import urlsplit

from .hooks import validate as validate_hooks
from .themes import NAMES as THEME_NAMES

DEFAULTS = {
    "model": "unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M",
    "base_url": "http://100.102.123.74:8080/v1",
    "theme": "auto", "max_turns": 100, "checkpoints": True,
    "trace_requests": False, "trace_max_bytes": 32 * 1024 * 1024,
    "legroom": False, "legroom_path": None, "subagent_scheduling": "auto",
    "bash_timeout_s": 120, "show_thinking": True, "auto_compact": True,
    "auto_recap": True, "progress_updates": True,
    "compaction_strategy": "summary",
    "snapcompact_shape": "auto", "snapcompact_frame_size": 1568,
    "request_max_retries": 2, "retry_budget_s": 30, "stream_idle_timeout_s": 120,
}
CONTEXT_MODES = ("auto", "model", "manual")
CONNECTION_FIELDS = {"model", "base_url", "api_key_env", "reasoning_effort", "context_window"}


EFFORTS = ("default", "none", "low", "medium", "high", "xhigh", "max")


def validate(data):
    allowed = {*DEFAULTS, "api_key_env", "skills_dir", "no_skills", "context_window",
               "reasoning_effort", "mcp_servers", "subagents", "max_subagents", "connections", "active_connection",
               "context_mode", "hooks"}
    if not isinstance(data, dict) or set(data) - allowed:
        raise ValueError("config.json must be an object containing supported settings only")
    if data.get("context_mode") not in (None, *CONTEXT_MODES):
        raise ValueError("context_mode must be auto, model, or manual")
    connections = data.get("connections", {})
    if not isinstance(connections, dict):
        raise ValueError("connections must be an object of named connections")  # noqa: TRY004 -- settings errors use ValueError.
    for name, profile in connections.items():
        if (not isinstance(name, str) or not name.strip() or name != name.strip()
                or not name.isprintable() or len(name) > 80):
            raise ValueError("Connection names must contain 1–80 printable characters")
        validate_connection(profile)
    selected = data.get("active_connection")
    if selected is not None and (not isinstance(selected, str) or selected not in connections):
        raise ValueError("active_connection must name a saved connection")
    for key in ("model", "base_url", "api_key_env", "skills_dir"):
        if key in data and (not isinstance(data[key], str) or not data[key].strip()):
            raise ValueError(f"{key} must be a nonempty string")
    path = data.get("legroom_path")
    if path is not None and (not isinstance(path, str) or not path.strip() or "\0" in path):
        raise ValueError("legroom_path must be null or a nonempty path string")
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
    if data.get("subagent_scheduling", "auto") not in ("auto", "fixed"):
        raise ValueError("subagent_scheduling must be auto or fixed")
    limit = data.get("max_subagents", 2)
    if type(limit) is not int or not 1 <= limit <= 4:
        raise ValueError("max_subagents must be an integer from 1 to 4")
    for key in ("subagents", "checkpoints", "show_thinking", "auto_compact", "auto_recap", "progress_updates",
                "no_skills", "trace_requests", "legroom"):
        if key in data and not isinstance(data[key], bool):
            raise ValueError(f"{key} must be a boolean")
    trace_limit = data.get("trace_max_bytes", DEFAULTS["trace_max_bytes"])
    if type(trace_limit) is not int or not 65536 <= trace_limit <= 1024 * 1024 * 1024:
        raise ValueError("trace_max_bytes must be an integer from 65536 to 1073741824")
    if data.get("theme", "auto") not in ("auto", *THEME_NAMES):
        raise ValueError(f"theme must be auto or one of: {', '.join(THEME_NAMES)}")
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
    validate_hooks(data)
    return data


def validate_connection(profile):
    if not isinstance(profile, dict) or set(profile) - CONNECTION_FIELDS:
        raise ValueError("Connections accept model, base_url, api_key_env, reasoning_effort, and context_window")
    if not {'model', 'base_url'} <= profile.keys():
        raise ValueError("Each connection needs a model and base_url")
    validate(profile)
    url = urlsplit(profile['base_url'])
    if not url.hostname or url.username or url.password or url.query or url.fragment:
        raise ValueError("Connection endpoints must not embed credentials, a query, or a fragment; use api_key_env")
    return profile


def credential_env(base_url, explicit=None):
    if explicit:
        return explicit
    if base_url.rstrip("/") == "https://api.openai.com/v1":
        return "OPENAI_API_KEY"
    return None


def credential(base_url, explicit=None):
    name = credential_env(base_url, explicit)
    return os.getenv(name, "").strip() if name else ""


def connection_data(data, name):
    if name is None:
        return dict(data)
    try:
        profile = data.get('connections', {})[name]
    except KeyError as error:
        raise ValueError(f"Unknown connection: {name}") from error
    base = {key: value for key, value in data.items() if key not in CONNECTION_FIELDS}
    return {**base, 'api_key_env': None, 'context_window': None,
            'reasoning_effort': None, **profile}


def context_mode(config):
    return getattr(config, 'context_mode', None) or ('auto' if getattr(config, 'auto_compact', True) else 'manual')


def connection_snapshot(config):
    if not isinstance(config, Config):
        return None
    values = {key: getattr(config, key) for key in CONNECTION_FIELDS}
    if values["api_key_env"] is None:
        del values["api_key_env"]
    try:
        validate_connection(values)
    except ValueError:
        if config.connection:
            raise
        return None  # Preserve legacy flat endpoints that cannot safely be saved in a snapshot.
    return {'name': config.connection, 'config': values}


def restore_session_config(config, session, args=None):
    snapshot = getattr(session, 'connection', None)
    updates = {}
    if snapshot and not getattr(args, 'connection', None):
        saved = snapshot['config']
        updates.update(saved)
        updates['connection'] = snapshot['name']
        url = getattr(args, 'base_url', None) or saved['base_url']
        env = saved.get('api_key_env') if url.rstrip('/') == saved['base_url'].rstrip('/') else None
        updates.update(api_key_env=env, api_key=credential(url, env))
        for field, flag in (('model', 'model'), ('base_url', 'base_url'),
                            ('reasoning_effort', 'effort'), ('context_window', 'context_window')):
            value = getattr(args, flag, None)
            if value is not None:
                updates[field] = value
    saved_mode = getattr(session, 'context_mode', None)
    mode = getattr(args, 'context_mode', None) or saved_mode
    if mode is not None:
        updates['context_mode'] = mode
    return replace(config, **updates) if updates else config


def new_session_config(config):
    if not isinstance(config, Config):
        return config
    path = config.config_path or settings_path(state_dir=config.state_dir)
    data = Settings(path).read()
    if not data:
        return config
    name = data.get('active_connection')
    values = connection_data(data, name)
    fallback = ({'model': DEFAULTS['model'], 'base_url': DEFAULTS['base_url'],
                 'api_key_env': None, 'reasoning_effort': None, 'context_window': None}
                if config.connection else {field: getattr(config, field) for field in CONNECTION_FIELDS})
    fields = {field: values.get(field, fallback[field]) for field in CONNECTION_FIELDS}
    # A resumed flat session may point somewhere other than the settings file.
    configured_url = values.get('base_url', DEFAULTS['base_url'])
    fields['api_key_env'] = (values.get('api_key_env')
                             if fields['base_url'].rstrip('/') == configured_url.rstrip('/') else None)
    return replace(config, **fields, connection=name,
                   api_key=credential(fields['base_url'], fields['api_key_env']),
                   context_mode=data.get('context_mode'), auto_compact=data.get('auto_compact', config.auto_compact))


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

    def update(self, changes, *, initialize=False, remove=()):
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
            for key in remove:
                data.pop(key, None)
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


def validate_mcp(data):
    from .mcp import parse_servers

    parse_servers(data)
    return data


def mcp_settings_path(config_path, state_dir, selected=None):
    """Resolve one server catalog for the agent, its shell and the standalone CLI."""
    selected = selected or os.getenv("LOGICIAN_MCP_CONFIG")
    if selected:
        path = Path(selected).expanduser().resolve()
        if not path.is_file():
            raise ValueError(f"MCP configuration not found: {path}")
        return path

    path = config_path.with_name("mcp.json")
    if path == config_path:
        raise ValueError("Choose different files for --config and --mcp-config")
    if path.is_file():
        return path

    store = Settings(path, validator=validate_mcp)
    settings = Settings(config_path)
    if "mcp_servers" in settings.read():
        def migrate(current):
            # Re-read under the config lock. Another process may have finished first.
            if "mcp_servers" in current:
                catalog = {"mcpServers": current["mcp_servers"]}
                if store.update(catalog, initialize=True) != catalog:
                    raise ValueError(f"{path} changed during migration. Original settings preserved.")
            return {}

        settings.update(migrate, remove=("mcp_servers",))
    else:
        legacy = state_dir / "mcp.json"
        catalog = Settings(legacy, validator=validate_mcp).read() if legacy.is_file() else {}
        store.update({"mcpServers": catalog.get("mcpServers", catalog.get("mcp_servers", {}))},
                     initialize=True)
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
    auto_recap: bool = True
    progress_updates: bool = True
    compaction_strategy: str = "summary"
    snapcompact_shape: str = "auto"
    snapcompact_frame_size: int = 1568
    request_max_retries: int = 2
    retry_budget_s: float = 30
    stream_idle_timeout_s: float = 120
    trace_requests: bool = False
    legroom: bool = False
    legroom_path: Path | None = None
    trace_max_bytes: int = 32 * 1024 * 1024
    connection: str | None = None
    api_key_env: str | None = None
    context_mode: str | None = None
    subagents: bool = False
    max_subagents: int = 2
    subagent_scheduling: str = "auto"
    hooks: dict | None = None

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
        connection = getattr(args, 'connection', None) or data.get('active_connection')
        data = connection_data(data, connection)
        options = {key: data.get(key, default) for key, default in DEFAULTS.items()}
        options.update(context_window=data.get("context_window"), context_mode=data.get("context_mode"))
        enabled = getattr(args, "subagents", None)
        if enabled is None:
            enabled = data.get("subagents", getattr(args, "interactive", False))
        options.update(subagents=enabled, max_subagents=data.get("max_subagents", 2))
        configured_url = options["base_url"]
        if not connection:
            options["model"] = os.getenv("LOGICIAN_MODEL") or options["model"]
            options["base_url"] = os.getenv("OPENAI_BASE_URL") or configured_url

        # None means omitted. Keep explicit zero values for validation.
        for key in ("model", "base_url", "max_turns", "theme", "context_window", "context_mode", "legroom"):
            override = getattr(args, key, None)
            if override is not None and override != "":
                options[key] = override
        options["reasoning_effort"] = getattr(args, "effort", None) or data.get("reasoning_effort")
        if (timeout := getattr(args, "bash_timeout", None)) is not None:
            options["bash_timeout_s"] = timeout
        if (disabled := getattr(args, "no_checkpoints", None)) is not None:
            options["checkpoints"] = not disabled
        validate(options)

        if options["legroom_path"] is not None:
            path = Path(options["legroom_path"]).expanduser()
            options["legroom_path"] = (config_path.parent / path).resolve()

        mcp_config = mcp_settings_path(config_path, state_dir, getattr(args, "mcp_config", None))
        skills_path = getattr(args, "skills_dir", None)
        no_skills = getattr(args, "no_skills", None)
        if no_skills is None:
            no_skills = not skills_path and data.get("no_skills", False)
        skills_path = skills_path or data.get("skills_dir") or Path.home() / ".agents/skills"

        url = options["base_url"]
        env = data.get("api_key_env") if url.rstrip("/") == configured_url.rstrip("/") else None
        return cls(
            **options,
            workspace=workspace,
            state_dir=state_dir,
            config_path=config_path,
            mcp_config=mcp_config,
            skills_dir=None if no_skills else Path(skills_path).expanduser().resolve(),
            connection=connection,
            api_key_env=env,
            api_key=credential(url, env),
            hooks=data.get("hooks") or {},
        )
