"""Explicit, age-based cleanup of full shell logs across workspaces."""

import argparse
import fcntl
import time
from pathlib import Path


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


def main(argv, default_dir):
    parser = argparse.ArgumentParser(prog="logician gc",
        description="Clean old full shell logs across all workspaces. Preview by default.")
    parser.add_argument("--state-dir", type=Path, default=default_dir)
    parser.add_argument("--days", type=int, default=30, help="Minimum age in days (default 30)")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", help="List eligible logs without deleting")
    mode.add_argument("--apply", action="store_true", help="Permanently delete eligible logs")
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
    except OSError as error:
        parser.error(str(error))
    action = "Removed" if args.apply else "Would remove"
    print(f"{action} {count} logs ({total:,} bytes). Skipped {skipped} open sessions.")
    if not args.apply and count:
        print("Run again with --apply to delete these logs.")
