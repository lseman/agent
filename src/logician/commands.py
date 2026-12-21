"""Human-facing session, review, clipboard, and editor commands."""

import asyncio
import base64
import json
import os
import re
import shlex
import shutil
import subprocess
from dataclasses import replace
from pathlib import Path

from prompt_toolkit.application import run_in_terminal
from rich.syntax import Syntax
from rich.table import Table
from rich.text import Text

from .config import EFFORTS, Settings, settings_path
from .picker import pick_session
from .session import Session

QUEUED = {"/refresh", "/sessions", "/resume", "/new", "/rename", "/fork", "/diff", "/undo", "/copy", "/open", "/context", "/model", "/effort", "/theme"}


def code_blocks(text):
    return re.findall(r"^```[^\n]*\n(.*?)^```\s*$", text, flags=re.MULTILINE | re.DOTALL)


async def copy_text(text, output):
    if len(text.encode()) > 1_000_000:
        raise ValueError("Clipboard content exceeds 1 MiB; save it to a file instead")
    candidates = []
    if os.getenv("WAYLAND_DISPLAY"):
        candidates.append(["wl-copy"])
    candidates.append(["pbcopy"])
    if os.getenv("DISPLAY"):
        candidates.append(["xclip", "-selection", "clipboard"])
    command = next((args for args in candidates
                    if shutil.which(args[0])), None)
    if command:
        process = await asyncio.create_subprocess_exec(
            *command, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            _stdout, stderr = await asyncio.wait_for(process.communicate(text.encode()), 3)
        except BaseException:
            if process.returncode is None:
                process.kill()
            await process.wait()
            raise
        if process.returncode:
            raise ValueError("Clipboard program failed: " + stderr.decode(errors="replace"))
        return "Copied to clipboard."
    encoded = base64.b64encode(text.encode()).decode()
    output.write_raw(f"\x1b]52;c;{encoded}\x07")
    output.flush()
    return "Sent to the terminal clipboard using OSC52 (requires terminal support)."


class UserCommands:
    def __init__(self, agent, display, screen):
        self.agent, self.display, self.screen = agent, display, screen
        self.shared_shell = []

    def _switch(self, session):
        self.agent.change_session(session)
        self.shared_shell.clear()
        self.display.close()
        self.screen.clear()
        self.display.context_tokens = self.display.cached_tokens = self.display.tokens_per_second = None
        self.display.reset_stats()
        self.display.state = "ready"
        self.display.welcome(self.agent)

    def save(self, **changes):
        path = self.agent.config.config_path or settings_path(state_dir=self.agent.config.state_dir)
        Settings(path).update(changes)
        self.agent.config = replace(self.agent.config, **changes)

    async def choose(self, title, values, current):
        return await self.screen.choose(title=title, text="Choose a value; it will be saved in config.json.",
                                        values=[(value, value) for value in values], default=current)

    def flush_shell(self):
        if self.shared_shell:
            self.agent._adopt_context()
            self.agent.session.append([{"role": "user", "content":
                "Shell commands I ran before this message:\n" + "\n\n".join(self.shared_shell)}])
            self.shared_shell.clear()

    async def shell_command(self, text):
        private = text.startswith("!!")
        command = text[2 if private else 1:].strip()
        if not command:
            raise ValueError("Usage: !command (share with next message), or !!command (private)")
        checkpoint = self.agent.review.start("User shell: " + command) if self.agent.review else None
        self.display.emit("tool_start", call_id="user-shell", name="bash",
                          arguments=json.dumps({"command": command}))
        try:
            result = await self.agent._execute_bash({"command": command})
            self.display.emit("tool_result", result=result)
            if not private:
                self.shared_shell.append("$ " + command + "\n" + json.dumps(result, ensure_ascii=False))
            self.display.console.print("Output stays private." if private else "Output will be shared with your next message.",
                                       style="dim")
        finally:
            if self.agent.review:
                self.agent.review.finish(checkpoint)
            self.display.state = "ready"

    async def execute(self, text):
        if text.startswith("!"):
            await self.shell_command(text)
            return
        command, _, argument = text.partition(" ")
        argument = argument.strip()
        agent, console = self.agent, self.display.console
        if command == "/refresh":
            if argument:
                raise ValueError("Usage: /refresh")
            agent.refresh()
            self.display.context_tokens = self.display.cached_tokens = self.display.tokens_per_second = None
            console.print("Reloaded project instructions, skills and MCP servers.", style="dim")
        elif command == "/theme":
            value = argument or await self.choose("Theme", ("auto", "dark", "light"), agent.config.theme)
            if value is not None:
                self.save(theme=value)
                self.display.theme = value
                self.screen.set_theme(value)
                console.print(Text("Theme: " + value, style="dim"))
        elif command == "/model":
            value = argument
            if not value:
                values = sorted({agent.config.model, *await agent.provider.models()})
                value = await self.choose("Model", values, agent.config.model)
            if value:
                self.save(model=value)
                agent.provider.model = value
                agent.provider.context_limit = agent.config.context_window
                await agent.provider.initialize()
                agent.provider.metrics = {"context_limit": agent.provider.context_limit}
                self.display.model = value
                self.display.context_tokens = self.display.cached_tokens = self.display.tokens_per_second = None
                self.display.context_limit = agent.provider.context_limit
                console.print(Text("Model: " + value, style="dim"))
        elif command == "/effort":
            value = argument or await self.choose("Reasoning effort", EFFORTS, agent.config.reasoning_effort or "default")
            if value is not None:
                self.save(reasoning_effort=value)
                agent.provider.reasoning_effort = value
                console.print(Text("Reasoning effort: " + value + " (provider support required)", style="dim"))
        elif command in {"/sessions", "/resume"} and not (command == "/resume" and argument):
            selected = await pick_session(agent.session, agent.config.theme, argument)
            if selected and selected != agent.session.id:
                self._switch(Session(agent.config.state_dir, agent.config.workspace, selected))
        elif command == "/resume":
            matches = [item for item in Session.list(agent.config.state_dir, agent.config.workspace)
                       if item["id"].startswith(argument) or item["name"].casefold() == argument.casefold()]
            if len(matches) == 1:
                argument = matches[0]["id"]
            elif len(matches) > 1:
                raise ValueError("Session name or ID prefix is ambiguous; use the full ID")
            if argument != agent.session.id:
                self._switch(Session(agent.config.state_dir, agent.config.workspace, argument))
        elif command == "/new":
            session = Session(agent.config.state_dir, agent.config.workspace)
            try:
                if argument:
                    session.rename(argument)
            except BaseException:
                session.close()
                raise
            self._switch(session)
        elif command == "/rename":
            agent.session.rename(argument)
            console.print(Text("Session renamed: " + agent.session.name))
        elif command == "/fork":
            agent._adopt_context()
            self._switch(agent.session.fork(argument or None))
        elif command in {"/diff", "/undo"}:
            if not agent.review:
                raise ValueError("Checkpoints are disabled")
            if command == "/diff":
                if argument == "list":
                    table = Table("Task", "Title", "State")
                    for item in agent.review.history():
                        state = "undone" if item["undone"] else "complete" if item["after"] else "incomplete"
                        table.add_row(item["id"], Text(item.get("title", "")), state)
                    console.print(table)
                else:
                    console.print(Syntax(agent.review.diff(argument or None), "diff",
                                         background_color="default", word_wrap=True))
            else:
                changed = agent.review.undo(argument or None)
                console.print(Text(f"Undid {len(changed)} files. Conversation preserved."))
        elif command == "/copy":
            answer = next((m.get("content", "") for m in reversed(agent.session.messages)
                           if m["role"] == "assistant" and m.get("content")), "")
            if not answer:
                raise ValueError("No assistant response to copy")
            if argument:
                parts = argument.split()
                if parts[0] != "code" or len(parts) > 2:
                    raise ValueError("Usage: /copy [code [NUMBER]]")
                index = int(parts[1]) if len(parts) == 2 else 1
                blocks = code_blocks(answer)
                if not 1 <= index <= len(blocks):
                    raise ValueError(f"Code block {index} does not exist")
                answer = blocks[index - 1]
            console.print(await copy_text(answer, self.screen.app.output))
        elif command == "/context":
            if argument:
                raise ValueError("Usage: /context")
            await self.execute("/open " + str(agent.session.context_path))
            agent._adopt_context()
        elif command == "/open":
            if not argument:
                raise ValueError("Usage: /open PATH[:LINE] (uses VISUAL or EDITOR)")
            match = re.fullmatch(r"(.+?):([1-9][0-9]*)", argument)
            filename, line = (match[1], match[2]) if match else (argument, None)
            filename = filename.strip("\"'")
            path = Path(filename).expanduser()
            if not path.is_absolute():
                path = agent.config.workspace / path
            path = path.resolve()
            if not path.is_file():
                raise ValueError(f"File not found: {path}")
            editor = shlex.split(os.getenv("VISUAL") or os.getenv("EDITOR") or "vi")
            if not editor or not shutil.which(editor[0]):
                raise ValueError("Set EDITOR to an installed terminal editor")
            if Path(editor[0]).name in {"code", "codium"}:
                args = [*editor, "--wait", "--goto", str(path) + (f":{line}" if line else "")]
            else:
                args = [*editor, *(["+" + line] if line else []), str(path)]
            result = await run_in_terminal(lambda: subprocess.run(args, check=False), in_executor=True)
            if result.returncode:
                raise ValueError(f"Editor exited with status {result.returncode}")
        else:
            raise ValueError(f"Unknown command: {command}")
