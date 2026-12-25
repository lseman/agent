"""Explicit, age-based cleanup of full shell logs and undo snapshots across workspaces."""

import argparse
import fcntl
import json
import re
import time
from pathlib import Path

from .review import store_lock


def prune(directory, cutoff, apply):
    count = total = 0
    if directory.is_symlink():
        return count, total
    for path in directory.glob("bash-*.log"):
        try:
            if path.is_symlink() or not path.is_file():
                continue
            info = path.stat()
            if info.st_mtime >= cutoff:
                continue
            if apply:
                path.unlink()
            else:
                print(f"{info.st_size:>10} B  {path}")
            count += 1
            total += info.st_size
        except FileNotFoundError:
            continue
    return count, total


def _task_active(directory):
    # Versions without the store lock still hold one lease file per live task.
    for path in directory.glob("*.active"):
        with path.open("rb") as lease:
            try:
                fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return True
    return False


def prune_checkpoints(root, cutoff, apply):
    """Remove old checkpoints, then stored files that no remaining checkpoint uses."""
    checkpoints = files = total = 0
    if root.is_symlink() or not root.is_dir():
        return checkpoints, files, total
    with store_lock(root, exclusive=True):
        workspaces, objects = root / "workspaces", root / "objects"
        directories = [path for parent in (root, workspaces) if parent.is_dir() and not parent.is_symlink()
                       for path in parent.iterdir()
                       if path.is_dir() and not path.is_symlink() and path not in (workspaces, objects)]
        if any(_task_active(directory) for directory in directories):
            raise BlockingIOError
        expired, used = [], set()
        # Read everything before deleting anything: an unreadable checkpoint may still name files.
        for directory in directories:
            for path in directory.glob("*.json"):
                if path.stat().st_mtime < cutoff:
                    expired.append(path)
                    continue
                try:
                    saved = json.loads(path.read_text())
                    used.update(entry["hash"] for side in ("before", "after") if saved[side]
                                for entry in saved[side]["files"].values() if entry["kind"] == "file")
                except (ValueError, KeyError, TypeError, AttributeError) as error:
                    raise ValueError(f"Unreadable checkpoint {path}; no undo snapshots were removed") from error
        for path in expired:
            checkpoints += path.name != "current.json"  # A copy of the latest checkpoint.
            total += path.stat().st_size
            if apply:
                path.unlink()
        if objects.is_dir() and not objects.is_symlink():
            for path in objects.iterdir():
                if path.name in used or not re.fullmatch(r"[0-9a-f]{64}", path.name) or path.is_symlink():
                    continue
                files += 1
                total += path.stat().st_size
                if apply:
                    path.unlink()
    return checkpoints, files, total


def main(argv, default_dir):
    parser = argparse.ArgumentParser(prog="logician gc",
        description="Clean old full shell logs and undo snapshots across all workspaces. Preview by default.")
    parser.add_argument("--state-dir", type=Path, default=default_dir)
    parser.add_argument("--days", type=int, default=30, help="Minimum age in days (default 30)")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", help="Show what is eligible without deleting")
    mode.add_argument("--apply", action="store_true", help="Permanently delete eligible logs and snapshots")
    args = parser.parse_args(argv)
    if args.days < 1:
        parser.error("--days must be positive")
    root = args.state_dir.expanduser()
    cutoff = time.time() - args.days * 86400
    skipped = 0
    try:
        count, total = prune(root / "outputs", cutoff, args.apply)
        sessions = root / "sessions"
        if not sessions.is_symlink():
            for journal in sessions.glob("*.jsonl"):
                folder = journal.with_suffix("")
                if journal.is_symlink() or folder.is_symlink() or not journal.is_file():
                    continue
                with journal.open("rb") as stream:
                    try:
                        fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    except BlockingIOError:
                        skipped += 1
                        continue
                    files, size = prune(folder / "outputs", cutoff, args.apply)
                    count += files
                    total += size
        try:
            snapshots = prune_checkpoints(root / "checkpoints", cutoff, args.apply)
        except BlockingIOError:
            snapshots = None
    except (OSError, ValueError) as error:
        parser.error(str(error))
    action = "Removed" if args.apply else "Would remove"
    print(f"{action} {count} logs ({total:,} bytes). Skipped {skipped} open sessions.")
    if snapshots is None:
        print("Skipped undo snapshots: a task is active. Try again when it finishes.")
    else:
        checkpoints, files, size = snapshots
        print(f"{action} {checkpoints} undo checkpoints and {files} unused snapshot files ({size:,} bytes).")
    if not args.apply and (count or snapshots and any(snapshots)):
        print("Run again with --apply to delete these.")
