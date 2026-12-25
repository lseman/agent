"""Human-side lifecycle hooks, configured only in the user config.json and never in a repository.

Hooks let the person wire notifications, audit logs or policy checks without changing the model's tools or prompt:

    {"hooks": {
        "pre_bash":  [{"command": "~/.logician/hooks/check.sh", "timeout_s": 10}],
        "post_bash": ["~/.logician/hooks/log.sh"],
        "post_turn": ["~/.logician/hooks/notify.sh"]
    }}

Each hook receives one JSON event object on stdin and runs in the workspace. A non-zero exit from `pre_bash` blocks
the command and returns its stderr, or stdout when stderr is empty, to the model as the refusal reason. The other
events are observational: a failing, slow or missing hook never fails a turn. Logician waits for the hook command
itself; processes the hook starts in the background keep running after it exits.
"""

import json
import subprocess
import tempfile
from pathlib import Path

EVENTS = ("on_session_start", "pre_bash", "post_bash", "post_turn")
DEFAULT_TIMEOUT_S = 15.0
MAX_TIMEOUT_S = 120.0
MAX_REASON = 1000


def validate(data):
    """Check the hooks block of config.json and return it normalized; an absent block is empty."""
    hooks = data.get("hooks")
    if hooks is None:
        return {}
    if not isinstance(hooks, dict) or set(hooks) - set(EVENTS):
        raise ValueError("hooks must be an object keyed by on_session_start, pre_bash, post_bash, or post_turn")
    for event, entries in hooks.items():
        for item in entries if isinstance(entries, list) else [entries]:
            if isinstance(item, str):
                if not item.strip():
                    raise ValueError(f"{event} hooks need a nonempty command")
                continue
            if not isinstance(item, dict) or set(item) - {"command", "timeout_s"}:
                raise ValueError(f"{event} hooks accept command and timeout_s only")
            command = item.get("command")
            if not isinstance(command, str) or not command.strip():
                raise ValueError(f"{event} hooks need a nonempty command")
            timeout = item.get("timeout_s", DEFAULT_TIMEOUT_S)
            if (isinstance(timeout, bool) or not isinstance(timeout, (int, float))
                    or not 1 <= timeout <= MAX_TIMEOUT_S):
                raise ValueError(f"{event} timeout_s must be a number from 1 to {MAX_TIMEOUT_S:g}")
    return hooks


def configured(hooks, event):
    """Hook specs for *event*: [{"command": str, "timeout_s": float}, ...]."""
    entries = (hooks or {}).get(event)
    if isinstance(entries, (str, dict)):
        entries = [entries]
    if not isinstance(entries, list):
        return []
    specs = []
    for item in entries:
        if isinstance(item, str):
            command, timeout = item, DEFAULT_TIMEOUT_S
        elif isinstance(item, dict):
            command, timeout = item["command"], item.get("timeout_s", DEFAULT_TIMEOUT_S)
        else:
            continue
        try:
            timeout = max(1.0, min(float(timeout), MAX_TIMEOUT_S))
        except (TypeError, ValueError):
            timeout = DEFAULT_TIMEOUT_S
        if command.strip():
            specs.append({"command": command.strip(), "timeout_s": timeout})
    return specs


def _reason(stderr, stdout):
    """The refusal reason from a non-zero hook: stderr if it has anything, else stdout."""
    for stream in (stderr, stdout):
        try:
            stream.seek(0)
            text = stream.read(64 * 1024).decode("utf-8", "replace").strip()
        except OSError:
            text = ""
        if text:
            return text[:MAX_REASON]
    return ""


def _run(spec, body, cwd):
    # Files, not pipes: run() waits for EOF on captured pipes, which a background process the hook started keeps
    # open long after the hook itself exited, so the hook would otherwise be waited on until its timeout.
    with tempfile.TemporaryFile() as stdin, tempfile.TemporaryFile() as stdout, tempfile.TemporaryFile() as stderr:
        stdin.write(body)
        stdin.seek(0)
        done = subprocess.run(spec["command"], check=False, shell=True, stdin=stdin, stdout=stdout, stderr=stderr,
                              timeout=spec["timeout_s"],
                              cwd=str(cwd) if cwd is not None and Path(cwd).is_dir() else None)
        return done.returncode, _reason(stderr, stdout) if done.returncode else ""


async def run_event(event, payload, cwd=None, hooks=None, *, blocking=False):
    """Run every configured hook for *event*. When *blocking* is true, the first non-zero exit returns its reason."""
    import asyncio

    specs = configured(hooks, event)
    if not specs:
        return None
    body = (json.dumps({"event": event, **payload}, ensure_ascii=False) + "\n").encode("utf-8")
    for spec in specs:
        try:
            code, reason = await asyncio.to_thread(_run, spec, body, cwd)
        except subprocess.TimeoutExpired:
            if blocking:
                return f"hook timed out after {spec['timeout_s']:g}s"
            continue
        except OSError as error:
            if blocking:
                return f"hook could not run ({error.strerror or error})"
            continue
        if blocking and code:
            return reason or f"hook exited with status {code}"
    return None
