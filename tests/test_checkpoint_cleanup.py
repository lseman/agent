import os
import threading
import time

import pytest

from logician.cleanup import main as cleanup
from logician.review import Review, store_lock


def task(review, name, content):
    checkpoint = review.start(name)
    (review.workspace / name).write_text(content)
    review.finish(checkpoint)
    return review.directory / (checkpoint["id"] + ".json")


@pytest.fixture
def store(tmp_path):
    workspace, state = tmp_path / "work", tmp_path / "state"
    workspace.mkdir()
    return Review(workspace, state, "session"), state


def age(path):
    os.utime(path, (1, 1))


def names(review):
    return {path.name for path in review.objects.iterdir()}


def test_gc_removes_old_checkpoints_and_keeps_recent_undo(store, capsys):
    review, state = store
    old = task(review, "a.txt", "one")
    (review.workspace / "a.txt").write_text("two")
    recent = task(review, "a.txt", "three")
    age(old)
    before = names(review)
    cleanup(["--dry-run"], state)
    assert "Would remove 1 undo checkpoints and 1 unused snapshot files" in capsys.readouterr().out
    assert old.exists() and names(review) == before
    cleanup(["--apply"], state)
    assert not old.exists() and recent.exists()
    assert len(names(review)) == len(before) - 1
    assert review.undo() == ["a.txt"]
    assert (review.workspace / "a.txt").read_text() == "two"


def test_gc_keeps_files_used_by_another_workspace(store, tmp_path):
    review, state = store
    old = task(review, "a.txt", "shared")
    age(old)
    age(review.directory / "current.json")
    (tmp_path / "other").mkdir()
    other = Review(tmp_path / "other", state, "second")
    task(other, "b.txt", "shared")
    cleanup(["--apply"], state)
    assert not old.exists() and len(names(review)) == 1


@pytest.mark.parametrize("legacy", [False, True])
def test_gc_skips_snapshots_while_a_task_is_active(store, capsys, legacy):
    review, state = store
    age(task(review, "a.txt", "one"))
    active = review.start("running")
    if legacy:  # A task from a version that only holds its own lease.
        review._stores[active["id"]].close()
    before = names(review)
    cleanup(["--apply"], state)
    assert "Skipped undo snapshots" in capsys.readouterr().out
    assert names(review) == before
    review.finish(active)
    assert not review._stores and not review._leases
    cleanup(["--apply"], state)
    assert "Skipped undo snapshots" not in capsys.readouterr().out


def test_task_waits_for_cleanup_to_finish(store):
    review, _state = store
    started = []
    with store_lock(review.root, exclusive=True):
        worker = threading.Thread(target=lambda: started.append(review.start("later")))
        worker.start()
        time.sleep(0.1)
        assert not started
    worker.join(5)
    review.finish(started[0])


def test_gc_removes_nothing_when_a_checkpoint_is_unreadable(store, capsys):
    review, state = store
    old = task(review, "a.txt", "one")
    age(old)
    (review.directory / "broken.json").write_text("{")
    before = names(review)
    with pytest.raises(SystemExit):
        cleanup(["--apply"], state)
    assert "Unreadable checkpoint" in capsys.readouterr().err
    assert old.exists() and names(review) == before


def test_failed_start_releases_the_store(store, monkeypatch):
    review, _state = store
    monkeypatch.setattr(review, "capture", lambda: (_ for _ in ()).throw(OSError("full")))
    with pytest.raises(OSError, match="full"):
        review.start("fails")
    with store_lock(review.root, exclusive=True):
        pass
