"""Slash commands that are messages: discovery, expansion, and the menu the composer shows."""

import io
import subprocess
from pathlib import Path

import pytest
from rich.console import Console

from logician import usercommands
from logician.skills import Skill
from logician.ui import COMMANDS, Display


def skill(name, description="A skill", root=Path("/skills")):
    return Skill(name=name, key=name, description=description, path=root / name / "SKILL.md")


def write(directory: Path, name: str, body: str):
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / f"{name}.md"
    path.write_text(body)
    return path


def test_front_matter_description_and_first_line_fallback(tmp_path):
    directory = tmp_path / "commands"
    write(directory, "described", "---\ndescription: Deploy the site\n---\nDeploy it.\n")
    write(directory, "plain", "# Ship it\n\nShip the thing.\n")
    found = {item["name"]: item for item in usercommands.available(tmp_path, tmp_path / "config.json")}
    assert found["described"]["description"] == "Deploy the site"
    assert found["plain"]["description"] == "Ship it"
    assert found["described"]["kind"] == "file"


def test_later_directories_replace_earlier_ones_and_taken_names_are_kept(tmp_path):
    workspace = tmp_path / "work"
    config = tmp_path / "config" / "config.json"
    write(tmp_path / "config" / "commands", "deploy", "User deploy.\n")
    write(workspace / ".logician" / "commands", "deploy", "Project deploy.\n")
    found = {item["name"]: item for item in
             usercommands.available(workspace, config, skills=[skill("deploy", "Skill deploy")],
                                    taken=("/model", "/deploy"))}
    assert "deploy" not in found  # Logician keeps its own meaning for a taken name.
    write(workspace / ".logician" / "commands", "model", "Shadow.\n")
    found = {item["name"]: item for item in usercommands.available(workspace, config)}
    assert found["deploy"]["path"] == str(workspace / ".logician" / "commands" / "deploy.md")
    assert found["model"]["description"] == "Shadow."


def test_project_commands_are_found_from_a_subdirectory(tmp_path):
    repository = tmp_path / "repo"
    (repository / "src").mkdir(parents=True)
    subprocess.run(["git", "-C", str(repository), "init", "-q"], check=True)
    write(repository / ".logician" / "commands", "ship", "Ship from the root.\n")
    found = {item["name"] for item in usercommands.available(repository / "src", None)}
    assert "ship" in found


def test_expansion_substitutes_arguments_and_appends_them_when_absent(tmp_path):
    directory = tmp_path / "commands"
    write(directory, "deploy", "---\ndescription: Deploy\n---\nDeploy the $ARGUMENTS environment now.\n")
    write(directory, "notes", "Summarise the log.\n")
    workspace = tmp_path / "work"
    assert usercommands.expand("/deploy staging", workspace, tmp_path / "config.json") == \
        "Deploy the staging environment now."
    assert usercommands.expand("/notes extra words", workspace, tmp_path / "config.json") == \
        "Summarise the log.\n\nextra words"
    assert usercommands.expand("/deploy", workspace, tmp_path / "config.json") == "Deploy the  environment now."


def test_expansion_covers_builtins_skills_and_unknown_names(tmp_path):
    workspace = tmp_path / "work"
    text = usercommands.expand("/init focus on tests", workspace, None)
    assert text.startswith("Look through this repository") and text.endswith("focus on tests")
    review = usercommands.expand("/review", workspace, None)
    assert review.startswith("Review my uncommitted changes")
    found = usercommands.expand("/reviewer", workspace, None, [skill("reviewer")])
    assert found is not None and found.startswith("Use the `reviewer` skill")
    assert usercommands.expand("/nope", workspace, None) is None
    assert usercommands.expand("plain text", workspace, None) is None
    assert usercommands.expand("/", workspace, None) is None


def test_menu_lists_commands_with_descriptions_and_never_shadows_builtins(tmp_path):
    workspace = tmp_path / "work"
    write(tmp_path / "commands", "deploy", "---\ndescription: Deploy the site\n---\nDeploy.\n")
    menu = usercommands.menu(workspace, tmp_path / "config.json", [skill("audit")], taken=COMMANDS)
    assert menu["/deploy"] == "Deploy the site"
    assert menu["/audit"] == "A skill"
    assert menu["/init"] == "Write an AGENTS.md for this repository"
    assert not {"/model", "/help"} & set(menu)


def test_help_lists_user_commands_alongside_the_builtins(tmp_path):
    display = Display(interactive=False)
    display.console = Console(file=io.StringIO(), width=120, force_terminal=False)
    display.command_menu = {**COMMANDS, "/deploy": "Deploy the site"}
    display.help()
    text = display.console.file.getvalue()
    assert "/deploy" in text and "Deploy the site" in text and "/sessions" in text


def test_a_command_file_that_disappears_is_skipped(tmp_path):
    directory = tmp_path / "commands"
    path = write(directory, "ghost", "Body.\n")
    assert len(usercommands.available(tmp_path, tmp_path / "config.json")) == 3  # builtins plus the file
    path.unlink()
    assert len(usercommands.available(tmp_path, tmp_path / "config.json")) == 2
    assert usercommands.expand("/ghost", tmp_path, tmp_path / "config.json") is None


@pytest.mark.parametrize("name", ["-leading", "with space", "x" * 41, ".hidden", "a.b"])
def test_invalid_names_are_not_commands(tmp_path, name):
    directory = tmp_path / "commands"
    directory.mkdir()
    (directory / f"{name}.md").write_text("Body.\n")
    files = [item for item in usercommands.available(tmp_path, tmp_path / "config.json")
             if item["kind"] == "file"]
    assert files == []


def test_headless_run_expands_a_project_command_before_sending(tmp_path):
    import os
    import subprocess
    import sys

    from test_http_cli import endpoint

    workspace = tmp_path / "work"
    write(workspace / ".logician" / "commands", "ship",
          "---\ndescription: Ship the build\n---\nShip the $ARGUMENTS build now.\n")
    with endpoint([[({"content": "Shipped."}, "stop")]]) as (url, requests):
        result = subprocess.run([
            sys.executable, "-m", "logician", "--model", "test-model", "--base-url", url,
            "--workspace", str(workspace), "--state-dir", str(tmp_path / "state"),
            "--jsonl", "-p", "/ship staging",
        ], cwd=workspace, env={**os.environ, "OPENAI_API_KEY": "test-key"},
            capture_output=True, text=True, timeout=20, check=False)
    assert result.returncode == 0, result.stderr + result.stdout
    assert requests[0]["messages"][-1] == {"role": "user", "content": "Ship the staging build now."}


def test_headless_run_leaves_an_unknown_command_to_the_model(tmp_path):
    import os
    import subprocess
    import sys

    from test_http_cli import endpoint

    workspace = tmp_path / "work"
    workspace.mkdir()
    with endpoint([[({"content": "Ok."}, "stop")]]) as (url, requests):
        result = subprocess.run([
            sys.executable, "-m", "logician", "--model", "test-model", "--base-url", url,
            "--workspace", str(workspace), "--state-dir", str(tmp_path / "state"),
            "--jsonl", "-p", "/not-a-command",
        ], cwd=workspace, env={**os.environ, "OPENAI_API_KEY": "test-key"},
            capture_output=True, text=True, timeout=20, check=False)
    assert result.returncode == 0, result.stderr + result.stdout
    assert requests[0]["messages"][-1] == {"role": "user", "content": "/not-a-command"}
