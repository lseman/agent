"""A session's whole history from its journal, as one self-contained HTML file.

The journal keeps everything that happened, including what the model later cut from its own context, so the export
shows the conversation as it was lived rather than as the active context now is. Attached images are inlined as data
URIs from the session's attachment store; a tool result is collapsed and bounded like the transcript's.
"""

import base64
import html
import json
from pathlib import Path

from .session import records

MAX_OUTPUT_LINES = 400
MAX_IMAGE_BYTES = 8 * 1024 * 1024

STYLE = """
:root { color-scheme: light dark; --bg: #ffffff; --fg: #16181d; --muted: #6b7280;
        --line: #e5e7eb; --user: #f3f4f6; --tool: #fbfbfc; --accent: #2563eb; }
@media (prefers-color-scheme: dark) { :root { --bg: #14161a; --fg: #e6e6e6; --muted: #9aa0a6;
        --line: #2a2d33; --user: #1d2026; --tool: #191c21; --accent: #7aa2f7; } }
* { box-sizing: border-box; }
body { margin: 0 auto; padding: 2rem 1.25rem 4rem; max-width: 60rem; background: var(--bg); color: var(--fg);
       font: 15px/1.55 ui-sans-serif, system-ui, sans-serif; }
h1 { font-size: 1.15rem; margin: 0 0 .25rem; }
.meta { color: var(--muted); font-size: .85rem; margin-bottom: 2rem; }
.meta code { color: var(--fg); }
.entry { margin: 0 0 1rem; }
.who { font-size: .75rem; letter-spacing: .04em; text-transform: uppercase; color: var(--muted); margin-bottom: .25rem; }
.body { white-space: pre-wrap; overflow-wrap: anywhere; padding: .6rem .8rem; border: 1px solid var(--line);
        border-radius: .5rem; background: var(--tool); }
.user .body { background: var(--user); }
.note { color: var(--muted); font-size: .85rem; border-left: 2px solid var(--line); padding-left: .75rem; }
details { border: 1px solid var(--line); border-radius: .5rem; padding: .4rem .7rem; background: var(--tool); }
summary { cursor: pointer; color: var(--muted); font-size: .85rem; }
pre { white-space: pre-wrap; overflow-wrap: anywhere; margin: .5rem 0 0; font: 13px/1.5 ui-monospace, monospace; }
.call { border-left: 2px solid var(--accent); padding-left: .75rem; margin-top: .5rem; }
.call .name { color: var(--accent); font: 13px ui-monospace, monospace; }
img { max-width: 100%; border-radius: .5rem; border: 1px solid var(--line); margin-top: .5rem; display: block; }
"""


def timeline(session):
    """Journal entries in order: a header, context notes, and one entry per message group."""
    entries = []
    for record in records(session.path):
        kind = record.get("type")
        if kind == "session":
            entries.append({"kind": "header", "workspace": record.get("workspace"), "at": record.get("at")})
        elif kind == "metadata":
            entries.append({"kind": "metadata", "name": record.get("name"),
                            "connection": record.get("connection"), "context_mode": record.get("context_mode")})
        elif kind in {"messages", "reset"}:
            entries.append({"kind": "group", "group_id": record.get("group_id"),
                            "messages": record.get("messages", []), "reset": kind == "reset"})
        elif kind == "context":
            kept = len(record.get("groups") or [])
            entries.append({"kind": "note", "text": f"Active context edited ({record.get('origin') or 'manual'}); "
                                                    f"{kept} group(s) kept for the next request."})
    return entries


def _image(session, reference):
    """One attached image as a data URI, or None when the stored file is gone or too large."""
    identifier = reference.get("id") if isinstance(reference, dict) else None
    if not isinstance(identifier, str):
        return None
    path = Path(session.state_dir) / "attachments" / identifier
    try:
        raw = path.read_bytes()
    except OSError:
        return None
    if not raw or len(raw) > MAX_IMAGE_BYTES:
        return None
    mime = reference.get("mime_type") or "image/png"
    return f"data:{mime};base64,{base64.b64encode(raw).decode()}"


def _text(value):
    return html.escape(str(value or "")).replace("\n", "<br>")


def _result(message):
    """A tool result as a bounded, collapsed block."""
    try:
        data = json.loads(message.get("content") or "{}")
    except ValueError:
        data = {"output": message.get("content")}
    if not isinstance(data, dict):
        data = {"output": data}
    summary = "tool result"
    if "exit_code" in data:
        summary += f" · exit {data['exit_code']}"
    if data.get("error"):
        summary += " · failed"
    output = str(data.get("output") or data.get("error") or "")
    lines = output.splitlines()
    if len(lines) > MAX_OUTPUT_LINES:
        omitted = len(lines) - MAX_OUTPUT_LINES
        output = "\n".join(lines[-MAX_OUTPUT_LINES:]) + f"\n… {omitted} earlier line(s) omitted …"
    body = _text(output) if output else "<span class='note'>no output</span>"
    return (f"<details><summary>{html.escape(summary)}</summary><pre>{body}</pre></details>")


def render(session, *, title=None):
    """The complete HTML document for a session."""
    entries = timeline(session)
    header = next((entry for entry in entries if entry["kind"] == "header"), None)
    metadata = next((entry for entry in entries if entry["kind"] == "metadata"), None)
    name = (metadata or {}).get("name") or title or "Logician session"
    connection = (metadata or {}).get("connection") or {}
    model = (connection.get("config") or {}).get("model") or "unknown model"
    started = (header or {}).get("at") or ""
    parts = [f"<h1>{html.escape(str(name))}</h1>",
             "<div class='meta'>Session <code>" + html.escape(session.id) + "</code> · " + html.escape(model) +
             " · workspace <code>" + html.escape(str((header or {}).get("workspace") or session.workspace)) + "</code>"
             + (" · started " + html.escape(str(started)) if started else "") + "</div>"]
    for entry in entries:
        kind = entry["kind"]
        if kind == "note":
            parts.append(f"<div class='entry note'>{html.escape(entry['text'])}</div>")
        elif kind in {"header", "metadata"}:
            continue
        else:
            for message in entry["messages"]:
                role = message.get("role")
                body = [f"<div class='entry {html.escape(str(role))}'>", f"<div class='who'>{html.escape(str(role))}</div>"]
                content = str(message.get("content") or "")
                if role == "user":
                    content = content.removeprefix("User request:\n")
                if role == "tool":
                    body.append(_result(message))
                else:
                    if content:
                        body.append(f"<div class='body'>{_text(content)}</div>")
                    for call in message.get("tool_calls") or []:
                        function = call.get("function", {})
                        body.append("<div class='call'><div class='name'>" + html.escape(str(function.get("name"))) +
                                    "</div><pre>" + _text(function.get("arguments")) + "</pre></div>")
                for reference in message.get("images") or []:
                    source = _image(session, reference)
                    if source:
                        body.append("<img alt='" + html.escape(str(reference.get("name") or "image"), quote=True) +
                                    f"' src='{source}'>")
                if len(body) > 2:
                    parts.append("".join(body) + "</div>")
    return ("<!doctype html><html lang='en'><head><meta charset='utf-8'>"
            "<meta name='viewport' content='width=device-width, initial-scale=1'>"
            f"<title>{html.escape(str(name))}</title><style>{STYLE}</style></head><body>"
            + "".join(parts) + "</body></html>")


def write_html(session, path):
    """Write the export and return its path; the file replaces any earlier export."""
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    target.write_text(render(session), encoding="utf-8")
    return target
