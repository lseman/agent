"""A metadata catalog of SKILL.md files; full instructions load only when requested."""

import json
import os
import re
import textwrap
from dataclasses import dataclass
from pathlib import Path

# A skill named inside a message, as `/name`. Paths such as /usr/bin or /notes.md are not names.
INLINE = re.compile(r"(?<!\S)/([a-z0-9][a-z0-9_-]*)(?![\w/-]|\.\w)", re.IGNORECASE)
CODE = re.compile(r"^[ \t]*(?P<fence>`{3,}|~{3,}).*?(?:^[ \t]*(?P=fence)[`~]*[ \t]*$|\Z)"
                  r"|(?<!`)(?P<ticks>`+)(?!`)(?:[^\n]*?(?<!`)(?P=ticks)(?!`)|[^\n]*)", re.MULTILINE | re.DOTALL)


def prose(text):
    """Blank out Markdown code, including code still being typed."""
    return CODE.sub("`", text)


def inline_names(text):
    return [name.casefold() for name in INLINE.findall(prose(text))]


@dataclass(frozen=True)
class Skill:
    name: str
    key: str
    description: str
    path: Path
    model_invocation: bool = True


def front_matter(text):
    """Read the small scalar subset used for skill names, descriptions, and visibility."""
    lines = text.lstrip("\ufeff").splitlines()
    if not lines or lines[0].strip() != "---":
        return {}
    end = next((index for index, line in enumerate(lines[1:], 1)
                if line.strip() in {"---", "..."}), None)
    if end is None:
        return {}
    fields, current = {}, None
    for line in lines[1:end]:
        if not line.strip():
            continue
        if line[:1].isspace():
            if current:
                fields[current] += " " + line.strip()
            continue
        match = re.match(r"^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$", line)
        current = None
        if not match or match[1] not in {"name", "description", "disable-model-invocation"}:
            continue
        key, value = match.groups()
        if value in {">", "|", ">-", "|-", ">+", "|+", ""}:
            value = ""
        elif value.startswith('"') and value.endswith('"'):
            try:
                value = json.loads(value)
            except ValueError:
                value = value[1:-1]
        elif value.startswith("'") and value.endswith("'"):
            value = value[1:-1].replace("''", "'")
        else:
            value = value.split(" #", 1)[0]
        fields[key], current = value, key
    return fields


def discover(root: Path | None) -> list[Skill]:
    if root is None:
        return []
    root = root.expanduser().resolve()
    if not root.is_dir():
        return []
    visited_dirs, visited_files, skills = set(), set(), []
    for directory, children, files in os.walk(root, followlinks=True):
        children.sort()
        try:
            real = Path(directory).resolve()
            if real in visited_dirs:
                children[:] = []
                continue
            visited_dirs.add(real)
            children[:] = [name for name in children if not name.startswith(".")
                           and name not in {"node_modules", "__pycache__"}]
            if "SKILL.md" not in files:
                continue
            candidate = Path(directory) / "SKILL.md"
            path = candidate.resolve()
            if path in visited_files:
                continue
            with path.open(encoding="utf-8", errors="replace") as stream:
                metadata = front_matter(stream.read(8192))
            visited_files.add(path)
            name = " ".join((metadata.get("name") or candidate.parent.name).split())
            relative = candidate.parent.relative_to(root).as_posix()
            skills.append(Skill(
                name=name, key=relative if relative != "." else name,
                description=" ".join(metadata.get("description", "").split())[:500], path=path,
                model_invocation=metadata.get("disable-model-invocation", "").strip().lower()
                not in {"true", "yes", "1"},
            ))
        except (OSError, RuntimeError):
            continue
    return sorted(skills, key=lambda skill: (skill.name.casefold(), skill.key))


def catalog(skills):
    visible = [skill for skill in skills if skill.model_invocation]
    if not visible:
        return ""
    root = Path(os.path.commonpath([skill.path.parent for skill in visible]))
    rows = []
    for skill in visible:
        directory = skill.path.parent.relative_to(root)
        label = str(directory)
        if directory.name != skill.name:
            label += f" ({skill.name})"
        hint = textwrap.shorten(skill.description, width=64, placeholder="…")
        rows.append(f"{label} — {hint}" if hint else label)
    return (
        f"\nSkills under {root} (directory, optional name and hint). "
        "For a matching task read <directory>/SKILL.md with bash and follow it. "
        "Resolve references relative to that file.\n" + "\n".join(rows)
    )


def resolve(skills, name):
    for skill in skills:
        if skill.key == name:
            return skill
    matches = [skill for skill in skills if skill.name == name]
    if len(matches) == 1:
        return matches[0]
    if matches:
        raise ValueError(f"Ambiguous skill {name}; use one of: " + ", ".join(s.key for s in matches))
    raise ValueError(f"Unknown skill: {name}. Use /skills to see available skills.")


def prepare_prompt(prompt, skills):
    selected = {}
    if prompt == "/skill":
        raise ValueError("Usage: /skill NAME [task]")
    if prompt.startswith("/skill "):
        name, _, task = prompt[7:].strip().partition(" ")
        skill = resolve(skills, name.removeprefix("$"))
        selected[skill.path] = skill
        request = task.strip() or f"Use the {skill.name} skill."
    else:
        request = prompt
    for name in re.findall(r"(?<![\w$])\$([A-Za-z0-9][A-Za-z0-9_/-]*)", request):
        if any(name in {skill.name, skill.key} for skill in skills):
            skill = resolve(skills, name)
            selected[skill.path] = skill
    for name in inline_names(request):
        if match := next((skill for skill in skills if skill.name.casefold() == name), None):
            skill = resolve(skills, match.name)
            selected[skill.path] = skill
    if not selected:
        return prompt, []
    blocks = []
    for skill in selected.values():
        body = skill.path.read_text(encoding="utf-8")
        blocks.append(f"Skill: {skill.name}\nSource: {skill.path}\n"
                      f"Base directory for references and scripts: {skill.path.parent}\n\n{body}")
    return "\n\n".join(blocks) + "\n\nUser request:\n" + request, list(selected.values())
