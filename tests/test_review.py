import subprocess

import pytest

from logician.review import Review


@pytest.fixture
def review(tmp_path):
    workspace = tmp_path / "project"
    workspace.mkdir()
    subprocess.run(["git", "init", "-q", str(workspace)], check=True)
    return Review(workspace, tmp_path / "state", "session")


def test_undo_preserves_existing_dirty_work_and_unrelated_new_edits(review):
    path = review.workspace / "file.txt"
    path.write_text("staged version\n")
    subprocess.run(["git", "-C", str(review.workspace), "add", "file.txt"], check=True)
    path.write_text("user's uncommitted work\n")
    checkpoint = review.start()
    path.write_text("agent change\n")
    (review.workspace / "new.txt").write_text("agent addition\n")
    review.finish(checkpoint)
    (review.workspace / "unrelated.txt").write_text("user added this later\n")
    assert "+agent change" in review.diff()
    assert set(review.undo()) == {"file.txt", "new.txt"}
    assert path.read_text() == "user's uncommitted work\n"
    assert not (review.workspace / "new.txt").exists()
    assert (review.workspace / "unrelated.txt").read_text() == "user added this later\n"
    staged = subprocess.run(["git", "-C", str(review.workspace), "show", ":file.txt"],
                            check=True, capture_output=True, text=True)
    assert staged.stdout == "staged version\n"


def test_undo_checks_all_conflicts_before_modifying_any_file(review):
    first, second = review.workspace / "first", review.workspace / "second"
    first.write_text("original")
    second.write_text("original")
    checkpoint = review.start()
    first.write_text("agent")
    second.write_text("agent")
    review.finish(checkpoint)
    second.write_text("user edited after the task")
    with pytest.raises(ValueError, match="Undo refused"):
        review.undo()
    assert first.read_text() == "agent"
    assert second.read_text() == "user edited after the task"


def test_missing_backup_blocks_all_undo(review):
    path = review.workspace / "file"
    path.write_text("original")
    checkpoint = review.start()
    path.write_text("agent")
    review.finish(checkpoint)
    digest = checkpoint["before"]["files"]["file"]["hash"]
    (review.objects / digest).unlink()
    with pytest.raises(ValueError, match="Undo refused"):
        review.undo()
    assert path.read_text() == "agent"


def test_symlink_targets_are_not_read_or_overwritten(review, tmp_path):
    outside = tmp_path / "outside"
    outside.write_text("outside content")
    link = review.workspace / "link"
    link.symlink_to(outside)
    checkpoint = review.start()
    link.unlink()
    link.write_text("agent replaced the link")
    review.finish(checkpoint)
    review.undo()
    assert link.is_symlink()
    assert link.readlink() == outside
    assert outside.read_text() == "outside content"


def test_large_files_and_ignored_files_are_excluded(review):
    (review.workspace / ".gitignore").write_text("ignored.txt\n")
    (review.workspace / "ignored.txt").write_text("ignored")
    large = review.workspace / "large.bin"
    large.write_bytes(b"x" * (2 * 1024 * 1024 + 1))
    checkpoint = review.start()
    assert "large.bin" in checkpoint["before"]["skipped"]
    assert "ignored.txt" not in checkpoint["before"]["files"]


def test_older_task_can_be_reviewed_and_undone_without_touching_later_unrelated_work(review):
    first = review.start("first task")
    (review.workspace / "first").write_text("first addition")
    review.finish(first)
    second = review.start("second task")
    (review.workspace / "second").write_text("second addition")
    review.finish(second)
    assert len(review.history()) == 2
    assert "first addition" in review.diff(first["id"][:10])
    review.undo(first["id"][:10])
    assert not (review.workspace / "first").exists()
    assert (review.workspace / "second").read_text() == "second addition"


def test_directory_replaced_by_file_is_refused_before_restoring_anything(review):
    directory = review.workspace / "directory"
    directory.mkdir()
    child = directory / "child"
    child.write_text("original")
    checkpoint = review.start()
    child.unlink()
    directory.rmdir()
    directory.write_text("replacement file")
    review.finish(checkpoint)
    with pytest.raises(ValueError, match="Undo refused"):
        review.undo()
    assert directory.read_text() == "replacement file"


async def test_agent_creates_durable_task_checkpoint(review, tmp_path):
    import json

    from logician.agent import Agent
    from logician.config import Config
    from logician.session import Session
    from logician.shell import Shell

    config = Config("test", "http://local/v1", "local", review.workspace, tmp_path / "state")
    session = Session(config.state_dir, config.workspace)
    shell = Shell(config.workspace, lambda *args, **kwargs: None)

    class Provider:
        calls = 0

        async def complete(self, messages, tools, emit):
            self.calls += 1
            if self.calls == 1:
                return {"role": "assistant", "content": None, "tool_calls": [{
                    "id": "write", "type": "function", "function": {"name": "bash", "arguments":
                    json.dumps({"command": "printf verified > result.txt"})},
                }]}
            return {"role": "assistant", "content": "Created result.txt"}

    try:
        agent = Agent(config, session, Provider(), shell, lambda *args, **kwargs: None)
        await agent.run("Create a result")
        assert "verified" in agent.review.diff()
        assert (config.workspace / "result.txt").read_text() == "verified"
        agent.review.undo()
        assert not (config.workspace / "result.txt").exists()
        assert session.messages[-1]["content"] == "Created result.txt"
    finally:
        await shell.close()
        session.close()


def test_plain_folder_undo_shares_history_and_honors_ignore_rules(tmp_path):
    workspace = tmp_path / "plain"
    workspace.mkdir()
    state = tmp_path / "state"
    (workspace / ".gitignore").write_text("ignored.txt\nnested/cache/\n")
    (workspace / "ignored.txt").write_text("keep ignored")
    (workspace / "nested").mkdir()
    (workspace / "nested" / "cache").mkdir()
    (workspace / "nested" / "cache" / "big").write_text("ignored nested")
    (workspace / "__pycache__").mkdir()
    (workspace / "__pycache__" / "cache.pyc").write_bytes(b"cache")
    path = workspace / "file.txt"
    path.write_text("original")
    first = Review(workspace, state, "session-one")
    checkpoint = first.start("first")
    assert "ignored.txt" not in checkpoint["before"]["files"]
    assert not any("cache" in name for name in checkpoint["before"]["files"])
    path.write_text("first change")
    first.finish(checkpoint)
    second = Review(workspace, state, "session-two")
    checkpoint = second.start("second")
    path.write_text("second change")
    second.finish(checkpoint)
    assert len(second.history()) == 2
    second.undo()
    assert path.read_text() == "first change"
    second.undo()
    assert path.read_text() == "original"
    assert not (workspace / ".git").exists()
    assert (workspace / "ignored.txt").read_text() == "keep ignored"


def test_home_directory_snapshots_are_disabled_and_workspaces_do_not_mix(tmp_path, monkeypatch):
    home, other = tmp_path / "home", tmp_path / "other"
    home.mkdir()
    other.mkdir()
    monkeypatch.setenv("HOME", str(home))
    assert Review(home, tmp_path / "state", "home").start() is None
    first = Review(other, tmp_path / "state", "first")
    checkpoint = first.start()
    (other / "new").write_text("new")
    first.finish(checkpoint)
    third = tmp_path / "third"
    third.mkdir()
    assert not Review(third, tmp_path / "state", "other").history()


def test_legacy_session_checkpoint_is_still_recoverable(review):
    import json
    import shutil

    path = review.workspace / "legacy"
    path.write_text("original")
    checkpoint = review.start()
    path.write_text("new")
    review.finish(checkpoint)
    review.legacy_directory.mkdir(parents=True)
    (review.legacy_directory / (checkpoint["id"] + ".json")).write_text(json.dumps(checkpoint))
    shutil.rmtree(review.directory)
    review.undo()
    assert path.read_text() == "original"


def test_custom_runtime_settings_and_lock_are_excluded(tmp_path):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    settings = workspace / "settings.json"
    settings.write_text("{}")
    settings.with_name("settings.json.lock").touch()
    review = Review(workspace, tmp_path / "state", "session", exclude=(settings,))
    checkpoint = review.start()
    assert "settings.json" not in checkpoint["before"]["files"]
    assert "settings.json.lock" not in checkpoint["before"]["files"]


@pytest.mark.parametrize("reverse", [True, False])
def test_overlapping_tasks_remain_reviewable_but_neither_can_undo(review, tmp_path, reverse):
    other = Review(review.workspace, tmp_path / "state", "second")
    first = review.start()
    second = other.start()
    (review.workspace / "user.txt").write_text("keep")
    tasks = [(review, first), (other, second)]
    for owner, task in reversed(tasks) if reverse else tasks:
        owner.finish(task)
    for _, task in tasks:
        assert "user.txt" in review.diff(task["id"])
        with pytest.raises(ValueError, match="overlapping"):
            review.undo(task["id"])
    assert (review.workspace / "user.txt").read_text() == "keep"
    later = review.start()
    (review.workspace / "later").write_text("new")
    review.finish(later)
    assert review.undo() == ["later"]


def test_undo_waits_for_live_tasks_but_recovers_from_abandoned_lease(review, tmp_path):
    first = review.start()
    (review.workspace / "a").write_text("a")
    review.finish(first)
    other = Review(review.workspace, tmp_path / "state", "second")
    task = other.start()
    with pytest.raises(ValueError, match="active"):
        review.undo(first["id"])
    other._leases.pop(task["id"]).close()  # Simulate a crashed process.
    assert review.undo(first["id"]) == ["a"]
