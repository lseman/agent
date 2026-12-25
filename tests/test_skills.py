import json
from types import SimpleNamespace

import pytest

from logician.agent import Agent
from logician.cli import parser
from logician.config import Config
from logician.session import Session
from logician.shell import Shell
from logician.skills import catalog, discover, front_matter, inline_names, prepare_prompt, resolve


def make_skill(root, directory, name="example", description="An example skill", extra="", body="BODY_ONLY"):
    path = root / directory / "SKILL.md"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(f"---\nname: {name}\ndescription: {description}\n{extra}---\n\n{body}\n")
    return path


def test_nested_discovery_and_metadata_only_catalog(tmp_path):
    make_skill(tmp_path, "python/testing", "testing", ">\n  Test Python code\n\n  with real fixtures")
    make_skill(tmp_path, "manual", "manual", extra="disable-model-invocation: true\n")
    make_skill(tmp_path, ".git/ignored", "ignored")
    skills = discover(tmp_path)
    assert [skill.name for skill in skills] == ["manual", "testing"]
    skill = resolve(skills, "testing")
    assert skill.key == "python/testing"
    assert skill.description == "Test Python code with real fixtures"
    listing = catalog(skills)
    assert str(skill.path.parent) in listing
    assert "Test Python code with real fixtures" in listing
    assert "BODY_ONLY" not in listing
    assert "manual" not in listing


def test_symlinks_are_discovered_once_and_cycles_do_not_recurse(tmp_path):
    original = make_skill(tmp_path, "original")
    (tmp_path / "alias").symlink_to(original.parent, target_is_directory=True)
    (tmp_path / "cycle").symlink_to(tmp_path, target_is_directory=True)
    skills = discover(tmp_path)
    assert len(skills) == 1
    assert skills[0].path == original.resolve()


def test_duplicate_names_require_qualified_paths(tmp_path):
    make_skill(tmp_path, "one/example")
    second = make_skill(tmp_path, "two/example")
    skills = discover(tmp_path)
    with pytest.raises(ValueError, match="Ambiguous skill"):
        resolve(skills, "example")
    assert resolve(skills, "two/example").path == second


@pytest.mark.parametrize("description,expected", [
    ('"A quoted: description"', "A quoted: description"),
    ("'It''s a skill'", "It's a skill"),
    ("|-\n  First line\n  second line", "First line second line"),
    ("Plain description # comment", "Plain description"),
])
def test_frontmatter_scalars_and_block_descriptions(description, expected):
    metadata = front_matter(f"---\nname: example\ndescription: {description}\n---\nbody")
    assert " ".join(metadata["description"].split()) == expected


def test_missing_directory_and_missing_metadata_are_supported(tmp_path):
    assert discover(tmp_path / "missing") == []
    path = tmp_path / "fallback" / "SKILL.md"
    path.parent.mkdir()
    path.write_text("# A skill without frontmatter\n")
    assert discover(tmp_path)[0].name == "fallback"


def test_explicit_manual_only_skill_loads_body_and_resource_directory(tmp_path):
    path = make_skill(tmp_path, "example", extra="disable-model-invocation: yes\n")
    skills = discover(tmp_path)
    assert not catalog(skills)
    prompt, selected = prepare_prompt("/skill example Review this", skills)
    assert "BODY_ONLY" in prompt
    assert str(path.parent) in prompt
    assert prompt.endswith("Review this")
    assert selected == skills
    prompt, selected = prepare_prompt("Use $example and $example for this", skills)
    assert len(selected) == 1
    assert prompt.count("BODY_ONLY") == 1


def test_unknown_variables_are_not_treated_as_skill_requests(tmp_path):
    skills = discover(tmp_path)
    assert prepare_prompt("echo $HOME", skills) == ("echo $HOME", [])
    with pytest.raises(ValueError, match="Unknown skill"):
        prepare_prompt("/skill missing task", skills)
    with pytest.raises(ValueError, match="Usage"):
        prepare_prompt("/skill", skills)


def test_default_home_location_and_cli_overrides(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    assert Config.load(parser().parse_args([])).skills_dir == tmp_path / ".agents" / "skills"
    assert Config.load(parser().parse_args(["--no-skills"])).skills_dir is None
    assert Config.load(parser().parse_args(["--skills-dir", str(tmp_path)])).skills_dir == tmp_path


async def test_agent_loads_and_journals_invoked_skill_and_can_reload(tmp_path):
    root = tmp_path / "skills"
    make_skill(root, "example", body="Follow these particular instructions.")
    config = SimpleNamespace(workspace=tmp_path, max_turns=2, skills_dir=root)
    session = Session(tmp_path / "state", tmp_path)
    shell = Shell(tmp_path, lambda *args, **kwargs: None)
    events = []

    class Provider:
        async def complete(self, messages, tools, emit):
            assert "particular instructions" not in messages[0]["content"]
            assert "particular instructions" in messages[-1]["content"]
            return {"role": "assistant", "content": "Done"}

    agent = Agent(config, session, Provider(), shell,
                  lambda event, **data: events.append((event, data)))
    try:
        await agent.run("/skill example Do the task")
        assert any(event == "skill_loaded" for event, _data in events)
        assert "particular instructions" in session.messages[0]["content"]
        make_skill(root, "new", name="new")
        agent.reload_skills()
        assert len(agent.skills) == 2
        assert "new — An example skill" in agent.system
        assert all(json.loads(line) for line in session.path.read_text().splitlines())
    finally:
        await shell.close()
        session.close()


def test_skills_named_with_a_slash_inside_a_message(tmp_path):
    make_skill(tmp_path, "example")
    make_skill(tmp_path, "second", "second")
    skills = discover(tmp_path)
    prompt, selected = prepare_prompt("Use /Example, then /second. And /example again", skills)
    assert [skill.name for skill in selected] == ["example", "second"]
    assert prompt.count("BODY_ONLY") == 2
    assert prompt.endswith("Use /Example, then /second. And /example again")


@pytest.mark.parametrize("text", [
    "see /example/file", "see /example.md", "see src/example", "run `/example`", "run ``a ` /example``",
    "```sh\n/example\n```", "text\n~~~\n /example", "unfinished ` /example", "/unknown here",
])
def test_paths_code_and_unknown_names_are_not_skills(tmp_path, text):
    make_skill(tmp_path, "example")
    assert prepare_prompt(text, discover(tmp_path)) == (text, [])


def test_text_after_code_is_still_read():
    assert inline_names("`a` /one\n```\n/no\n```\n/two") == ["one", "two"]
