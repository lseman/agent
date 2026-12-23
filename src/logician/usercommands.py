"""Slash commands that are messages: the person's own Markdown files, skills by name, and two builtins.

Typed as `/name more words`, they send their text to the model with the words placed at `$ARGUMENTS`, or appended
after the body when the file has no placeholder. They decide nothing for the model: they are what the person would
have typed, kept. Logician's own commands keep their meaning and are never shadowed.

Looked up in this order, a later entry replacing an earlier one of the same name:
    skills already discovered for this session
    <config directory>/commands/NAME.md      the person's own
    <repository>/.logician/commands/NAME.md  the project's, in a folder the person trusts
"""

import re
from pathlib import Path

NAME = re.compile(r"[a-z0-9][a-z0-9_-]{0,39}")
BUILTIN = {
    "init": ("Write an AGENTS.md for this repository",
             ("Look through this repository and write an AGENTS.md at its root for coding agents that work here: "
              "how to set it up, build, lint and run the tests with their exact commands, how the code is laid out, "
              "and the conventions and rules that matter here. Keep it short and specific to this repository. If an "
              "AGENTS.md already exists, improve it rather than starting over.\n\n$ARGUMENTS")),
    "review": ("Review the uncommitted changes",
               ("Review my uncommitted changes (`git diff` and `git diff --staged`, and new files) as a careful "
                "reviewer would: bugs, missed cases, and anything that does not do what it seems to mean, most "
                "important first, each with the file and line. Do not change any file.\n\n$ARGUMENTS")),
}


def command_dirs(workspace, config_path=None):
    """Directories searched for command files, least specific first."""
    directories = []
    if config_path is not None:
        directories.append(Path(config_path).parent / "commands")
    for base in dict.fromkeys([Path(workspace), git_root(Path(workspace))]):
        if base is not None:
            directories.append(base / ".logician" / "commands")
    return directories


def git_root(workspace):
    """The repository root when the workspace is inside one, so a project command works from a subdirectory."""
    import subprocess
    try:
        result = subprocess.run(["git", "-C", str(workspace), "rev-parse", "--show-toplevel"],
                                capture_output=True, text=True, timeout=5, check=False)
    except (OSError, subprocess.SubprocessError):
        return None
    if result.returncode:
        return None
    root = Path(result.stdout.strip())
    return root if root.is_dir() else None


def _first_line(text):
    for line in without_front_matter(text).splitlines():
        if line.strip():
            return line.strip().lstrip("#").strip()
    return ""


def without_front_matter(text):
    lines = text.splitlines()
    if lines and lines[0].strip() == "---":
        for index in range(1, len(lines)):
            if lines[index].strip() in {"---", "..."}:
                return "\n".join(lines[index + 1:])
    return text


def available(workspace, config_path=None, skills=(), taken=()):
    """Every command here: name without the slash, description, kind, and path for a file or skill."""
    found = {}
    for skill in skills:
        name = skill.name.lower()
        if NAME.fullmatch(name):
            found[name] = {"name": name, "description": (skill.description or "a skill")[:200],
                           "kind": "skill", "path": str(skill.path)}
    for name, (about, _) in BUILTIN.items():
        found[name] = {"name": name, "description": about, "kind": "builtin", "path": ""}
    for directory in command_dirs(workspace, config_path):
        if not directory.is_dir():
            continue
        try:
            files = sorted(directory.glob("*.md"))
        except OSError:
            continue
        for path in files:
            name = path.stem.lower()
            if not NAME.fullmatch(name):
                continue
            try:
                text = path.read_text(encoding="utf-8", errors="replace")[:20000]
            except OSError:
                continue
            about = " ".join((front_matter(text).get("description") or _first_line(text)).split())[:200]
            found[name] = {"name": name, "description": about or "a command", "kind": "file", "path": str(path)}
    gone = {name.lstrip("/").lower() for name in taken}
    return sorted((command for command in found.values() if command["name"] not in gone),
                  key=lambda command: command["name"])


def front_matter(text):
    """The small scalar subset used for a command description."""
    lines = text.lstrip("\ufeff").splitlines()
    if not lines or lines[0].strip() != "---":
        return {}
    end = next((index for index, line in enumerate(lines[1:], 1)
                if line.strip() in {"---", "..."}), None)
    if end is None:
        return {}
    fields = {}
    for line in lines[1:end]:
        match = re.match(r"^description:\s*(.*)$", line)
        if match:
            fields["description"] = match.group(1).strip()
    return fields


def expand(text, workspace, config_path=None, skills=(), taken=()):
    """The message a `/name words` stands for, or None when no such command is here."""
    head, _, rest = text.strip().partition(" ")
    if not head.startswith("/") or len(head) < 2:
        return None
    name, arguments = head[1:].lower(), rest.strip()
    command = next((item for item in available(workspace, config_path, skills, taken)
                    if item["name"] == name), None)
    if command is None:
        return None
    if command["kind"] == "builtin":
        body = BUILTIN[name][1]
    elif command["kind"] == "skill":
        body = f"Use the `{name}` skill: read {command['path']} first and follow it.\n\n$ARGUMENTS"
    else:
        try:
            body = without_front_matter(Path(command["path"]).read_text(encoding="utf-8", errors="replace"))
        except OSError:
            return None
    if "$ARGUMENTS" in body:
        body = body.replace("$ARGUMENTS", arguments)
    elif arguments:
        body = body.rstrip() + "\n\n" + arguments
    return body.strip()


def menu(workspace, config_path=None, skills=(), taken=()):
    """Command name to description, for the composer's completion list and /help."""
    return {"/" + command["name"]: command["description"]
            for command in available(workspace, config_path, skills, taken)}
