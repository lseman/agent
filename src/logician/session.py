"""Append-only history with a separately editable active context and session metadata."""

import copy
import fcntl
import hashlib
import json
import os
import re
import tempfile
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

from . import editable
from .config import CONTEXT_MODES, validate_connection


def _journal_rows(journal, *, repair=False):
    """A newline commits a record. Only the locked writer can discard a torn tail."""
    for line in journal:
        if not line.endswith(b"\n"):
            if repair:
                journal.truncate(journal.tell() - len(line))
            return
        yield json.loads(line)


def records(path, *, workspace=None):
    """Read committed JSONL records, skipping unrelated journals after the header."""
    with path.open("rb") as journal:
        rows = _journal_rows(journal)
        try:
            header = next(rows)
        except StopIteration:
            return []
        if workspace is not None and header.get("workspace") != str(workspace):
            return []
        return [header, *rows]


def _validate_snapshot(snapshot):
    if snapshot is None:
        return
    if not isinstance(snapshot, dict) or set(snapshot) != {"name", "config"}:
        raise ValueError("Invalid session connection snapshot")
    if snapshot["name"] is not None and not isinstance(snapshot["name"], str):
        raise ValueError("Invalid session connection name")
    validate_connection(snapshot["config"])


class Session:
    def __init__(self, state_dir: Path, workspace: Path, session_id: str | None = None, *, trash=False):
        self.state_dir, self.workspace = state_dir, workspace
        self.id = session_id or uuid4().hex
        if not re.fullmatch(r"[a-zA-Z0-9_-]{1,80}", self.id):
            raise ValueError("Invalid session ID")
        directory = state_dir / "sessions"
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.path = directory / f"{self.id}.jsonl"
        self.context_path = directory / f"{self.id}.context.json"
        self._context_hash = None
        self.pending_rollback = None
        self.pending_origin = None
        self.connection = self.context_mode = None
        self.retry_available = False
        if session_id and not self.path.exists():
            raise ValueError(f"Session not found: {session_id}")
        self._file = self.path.open("a+b")
        try:
            fcntl.flock(self._file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            self._file.close()
            raise ValueError(f"Session is already open: {self.id}") from None
        self.groups = []
        self._messages = None
        self.name, self._next_id = "", 1
        try:
            if self.path.with_suffix(".trash").exists() != trash:
                raise ValueError("Session has moved. Check /sessions and its Trash view.")
            self._file.seek(0)
            rows = _journal_rows(self._file, repair=True)
            try:
                header = next(rows)
            except StopIteration:
                self._write({"type": "session", "version": 1, "workspace": str(workspace)})
            else:
                if header.get("workspace") != str(workspace):
                    raise ValueError("Session belongs to another workspace")
                for record in rows:
                    self._apply(record)
            if self.context_path.exists() and self.context_path.stat().st_size <= editable.MAX_CONTEXT_BYTES:
                raw = self.context_path.read_bytes()
                try:
                    if json.loads(raw) == self.messages:
                        self._context_hash = hashlib.sha256(raw).hexdigest()
                except ValueError:
                    pass
            self.publish_context()
        except BaseException:
            self.close()
            raise

    @property
    def messages(self):
        # Flatten once on demand, even when replaying thousands of journal entries.
        if self._messages is None:
            self._messages = [message for group in self.groups for message in group["messages"]]
        return self._messages

    def _apply(self, record):
        kind = record["type"]
        if kind == "metadata":
            self.name = record.get("name", self.name)
            if 'connection' in record:
                value = record['connection']
                _validate_snapshot(value)
                self.connection = copy.deepcopy(value)
                # Old journals filled in OPENAI_API_KEY even for unauthenticated servers.
                if self.connection and not record.get("endpoint_credentials"):
                    saved = self.connection["config"]
                    if saved.get("api_key_env") == "OPENAI_API_KEY":
                        del saved["api_key_env"]
            if 'context_mode' in record:
                if record['context_mode'] not in CONTEXT_MODES:
                    raise ValueError('Invalid session context mode')
                self.context_mode = record['context_mode']
            if 'retry_available' in record:
                if type(record['retry_available']) is not bool:
                    raise ValueError('Invalid session retry state')
                self.retry_available = record['retry_available']
        elif kind == "context":
            self.groups = record["groups"]
            for group in self.groups:
                self._next_id = max(self._next_id, group["id"] + 1)
            self._messages = None
            self.pending_rollback = copy.deepcopy(record.get("rollback_groups"))
            self.pending_origin = record.get('origin') if self.pending_rollback is not None else None
        elif kind == "context_accepted":
            self.pending_rollback = None
            self.pending_origin = None
        elif kind in {"messages", "reset"}:
            group = {"id": record.get("group_id", self._next_id), "messages": record["messages"]}
            self._next_id = max(self._next_id, group["id"] + 1)
            self._messages = None
            if kind == "reset":
                self.groups = [group]
            else:
                self.groups.append(group)
                if self.pending_rollback is not None:
                    self.pending_rollback.append(copy.deepcopy(group))

    def _write(self, record):
        record = {**record, "at": datetime.now(UTC).isoformat()}
        self._file.write((json.dumps(record, ensure_ascii=False) + "\n").encode())
        self._file.flush()
        os.fsync(self._file.fileno())
        return record

    def append(self, messages):
        if not messages:
            return
        record = self._write({"type": "messages", "group_id": self._next_id, "messages": messages})
        self._apply(record)
        if not self.name:
            user = next((m for m in messages if m["role"] == "user"), None)
            if user:
                self.rename(" ".join(str(user.get("content") or "Image observation").rsplit("User request:\n", 1)[-1].split())[:80])
        self.publish_context()

    def set_context(self, groups, *, rollback_groups=None, introduced=(), origin='edit'):
        record = self._write({"type": "context", "groups": copy.deepcopy(groups),
                              "rollback_groups": rollback_groups, "introduced": list(introduced), 'origin': origin})
        self._apply(record)
        self.publish_context(force=True)

    def compact(self, summary, keep_ids=(), *, rollback=False):
        if not isinstance(summary, str) or not summary.strip():
            raise ValueError("A nonempty context summary is required")
        kept = [group for group in self.groups if group["id"] in keep_ids]
        summary_group = {"id": self._next_id, "messages": [
            {"role": "user", "content": "Previous conversation summary:\n" + summary},
        ]}
        self.set_context([summary_group, *kept], origin='summary',
                         rollback_groups=copy.deepcopy(self.groups) if rollback else None)

    def compact_message(self, message, keep_ids=()):
        """Commit a validated archive; retain rollback until a provider accepts it."""
        if self.pending_rollback is not None:
            raise ValueError("Validate the pending context edit before bitmap compaction")
        messages = editable.parse(json.dumps([message]).encode(), self.state_dir, self.workspace)
        kept = [group for group in self.groups if group["id"] in keep_ids]
        group = {"id": self._next_id, "messages": messages}
        self.set_context([group, *kept], rollback_groups=copy.deepcopy(self.groups), origin='bitmap')

    def bind_config(self, connection, mode):
        # Validate before journaling: an invalid caller must not persist a credential
        # or leave an unreadable metadata record behind.
        _validate_snapshot(connection)
        if mode not in CONTEXT_MODES:
            raise ValueError('Invalid session context mode')
        if connection != self.connection or mode != self.context_mode:
            self._apply(self._write({'type': 'metadata', 'connection': connection,
                                     'endpoint_credentials': True, 'context_mode': mode}))

    def set_retry_available(self, value):
        if type(value) is not bool:
            raise ValueError('Invalid session retry state')
        if value != self.retry_available:
            self._apply(self._write({'type': 'metadata', 'retry_available': value}))

    def rename(self, name):
        name = " ".join(name.split())
        if not name or len(name) > 160:
            raise ValueError("Session names must contain 1–160 characters")
        self._apply(self._write({"type": "metadata", "name": name}))

    def fork(self, name=None):
        branch = Session(self.state_dir, self.workspace)
        try:
            with self.path.open("rb") as journal:
                rows = _journal_rows(journal)
                next(rows)  # The branch already has its own session header.
                for record in rows:
                    branch._apply(branch._write(record))
            branch.rename(name or (self.name[:145] + " (fork)"))
            branch._write({"type": "metadata", "parent_session": self.id})
            branch.publish_context(force=True)
            return branch
        except BaseException:
            branch.close()
            raise

    def history(self):
        with self.path.open("rb") as journal:
            return [message for record in _journal_rows(journal)
                    for message in (record["messages"] if record["type"] == "messages"
                                    else record.get("introduced", []))]

    def context_dirty(self):
        try:
            if self.context_path.stat().st_size > editable.MAX_CONTEXT_BYTES:
                return True
            raw = self.context_path.read_bytes()
            return hashlib.sha256(raw).hexdigest() != self._context_hash
        except FileNotFoundError:
            return False

    def publish_context(self, *, force=False):
        if not force and self.context_path.exists() and self.context_dirty():
            return
        raw = (json.dumps(self.messages, ensure_ascii=False, indent=2) + "\n").encode()
        with tempfile.NamedTemporaryFile(dir=self.path.parent, delete=False) as output:
            output.write(raw)
            output.flush()
            os.fsync(output.fileno())
            temporary = output.name
        os.replace(temporary, self.context_path)
        self._context_hash = hashlib.sha256(raw).hexdigest()

    def _archive_context_edit(self):
        if self.context_path.exists():
            os.replace(self.context_path, self.context_path.with_suffix(".rejected.json"))

    def adopt_context(self, *, preserve=()):
        if not self.context_dirty():
            return {"changed": False}
        try:
            with self.context_path.open("rb") as stream:
                raw = stream.read(editable.MAX_CONTEXT_BYTES + 1)
            messages = editable.parse(raw, self.state_dir, self.workspace)
            if preserve and messages[-len(preserve):] != list(preserve):
                messages.extend(copy.deepcopy(preserve))
            # Validate the merged tail too; a file edit cannot break a current tool exchange.
            messages = editable.parse(json.dumps(messages).encode(), self.state_dir, self.workspace)
            if messages == self.messages:
                self.publish_context(force=True)
                return {"changed": False}
            previous = self.pending_rollback if self.pending_rollback is not None else self.groups
            groups = editable.group(messages, self.groups, self._next_id)
            existing_ids = {group["id"] for group in self.groups}
            introduced = [message for group in groups if group["id"] not in existing_ids
                          for message in group["messages"]]
            self.set_context(groups, rollback_groups=copy.deepcopy(previous), introduced=introduced)
            return {"changed": True, "images": [image for message in introduced
                                                   for image in message.get("images", [])]}
        except (ValueError, TypeError, KeyError, OSError, RecursionError) as error:
            self._archive_context_edit()
            self.publish_context(force=True)
            return {"changed": False, "error": str(error)}

    def accept_context(self):
        if self.pending_rollback is not None:
            self._apply(self._write({"type": "context_accepted"}))

    def rollback_context(self):
        if self.pending_rollback is None:
            return False
        groups = copy.deepcopy(self.pending_rollback)
        self._archive_context_edit()
        self.set_context(groups)
        return True

    def set_trashed(self, value):
        # The open journal holds the exclusive lock. Keep paths stable for forks.
        marker = self.path.with_suffix(".trash")
        if value:
            marker.touch(mode=0o600, exist_ok=False)
        else:
            marker.unlink()

    @staticmethod
    def catalog(state_dir, workspace, *, trash=False, searchable=False):
        for path in (state_dir / "sessions").glob("*.jsonl"):
            try:
                if path.with_suffix(".trash").exists() != trash:
                    continue
                saved = records(path, workspace=workspace)
                if not saved:
                    continue
                name = next((r["name"] for r in reversed(saved) if "name" in r), path.stem)
                activity = next((r["at"] for r in reversed(saved)
                                 if r["type"] in {"messages", "context", "reset"}), "")
                item = {"id": path.stem, "name": name, "updated": saved[-1].get("at", ""),
                        "activity": activity}
                if searchable:
                    item["search"] = path.stem.casefold() + " " + json.dumps(
                        saved, ensure_ascii=False).casefold()
                    for record in reversed(saved):
                        for msg in reversed(record.get("messages", record.get("introduced", []))):
                            role = msg["role"]
                            if role in {"user", "assistant"} and msg.get("content") and role not in item:
                                item[role] = " ".join(str(msg["content"])[:800].split())
                        if "user" in item and "assistant" in item:
                            break
                yield item
            except (OSError, ValueError, KeyError, TypeError, AttributeError):
                continue

    @staticmethod
    def latest(state_dir, workspace):
        latest = max(Session.catalog(state_dir, workspace), key=lambda item: item["activity"], default=None)
        if not latest or not latest["activity"]:
            raise ValueError("No previous conversation in this workspace. Start one with logician.")
        return latest["id"]

    @staticmethod
    def list(state_dir, workspace, query=""):
        items = Session.catalog(state_dir, workspace, searchable=bool(query))
        found = [{key: item[key] for key in ("id", "name", "updated")} for item in items
                 if not query or query.casefold() in item["search"]]
        return sorted(found, key=lambda item: item["updated"], reverse=True)

    def close(self):
        self._file.close()
