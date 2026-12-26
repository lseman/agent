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

from .config import (
    CONNECTION_FIELDS,
    CONTEXT_MODES,
    EFFORTS,
    Settings,
    connection_data,
    context_mode,
    credential,
    settings_path,
)
from .control import clean
from .export import write_html
from .session import Session
from .themes import NAMES as THEME_NAMES

COMMANDS = {
    "/settings": "Browse and change settings",
    "/agents": "Inspect or stop subagents · /agents [ID | stop ID | stop all]",
    "/connection": "Choose a saved model connection for this session",
    "/context-mode": "Choose context handling: auto, model, or manual",
    "/legroom": "Choose direct context compression: /legroom [on|off]",
    "/retry": "Retry the failed model request; preserve completed tool results and files",
    "/model": "Choose and save a model: /model [NAME]",
    "/effort": "Choose and save reasoning effort: /effort [LEVEL]",
    "/theme": "Choose and save a theme: /theme [auto|dark|light|ayu-mirage|github-dark|monokai|...]",
    "/help": "Commands and keyboard shortcuts",
    "/sessions": "Browse, rename or trash sessions: /sessions [query]",
    "/resume": "Resume a conversation: /resume ID",
    "/new": "Start a conversation: /new [name]",
    "/rename": "Name this session: /rename NAME",
    "/fork": "Branch the conversation: /fork [name]",
    "/diff": "Review the last task's file changes",
    "/undo": "Restore the last task's files if unchanged since completion",
    "/thinking": "Show or hide thinking throughout the transcript",
    "/search": "Find text in the transcript",
    "/copy": "Copy the last response, or /copy code [number]",
    "/export": "Save this conversation as one HTML file: /export [PATH]",
    "/open": "Open a file in EDITOR: /open PATH[:LINE]",
    "/context": "Open the editable context file in EDITOR",
    "/queue": "Queue a separate follow-up: /queue MESSAGE",
    "/compact": "Compact context: /compact [summary|snapcompact] (vision required for bitmap)",
    "/recap": "Summarize where this conversation stands",
    "/tools": "Toggle full command output",
    "/refresh": "Reload AGENTS.md, skills and MCP servers between tasks",
    "/stats": "Latest task timing and reported token usage",
    "/status": "Connection, session, and usage",
    "/mcp": "MCP servers and available tools",
    "/jobs": "Background jobs: /jobs [status|logs|stop JOB_ID]",
    "/skills": "Browse skills; /skills reload refreshes the catalog",
    "/skill": "Use a skill: /skill NAME [task]",
    "/exit": "Save and exit",
}

QUEUED = {"/settings", "/connection", "/context-mode", "/legroom", "/retry", "/refresh", "/resume", "/new", "/rename", "/fork", "/diff", "/undo", "/copy", "/open", "/context", "/recap", "/model", "/effort", "/theme", "/export"}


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

    async def _switch(self, session):
        await self.agent.switch_session(session)
        self.shared_shell.clear()
        self.display.close()
        self.screen.clear()
        self.display.context_tokens = self.display.cached_tokens = self.display.tokens_per_second = None
        self.display.reset_stats()
        self.display.model = self.agent.config.model
        self.display.context_limit = getattr(self.agent.provider, 'context_limit', None)
        self.display.state = "ready"
        self.display.welcome(self.agent)

    def save(self, **changes):
        config = self.agent.config
        path = config.config_path or settings_path(state_dir=config.state_dir)
        if config.connection and set(changes) <= CONNECTION_FIELDS:
            def update(data):
                profiles = dict(data.get('connections', {}))
                if data.get('active_connection') == config.connection and config.connection in profiles:
                    profiles[config.connection] = {**profiles[config.connection], **changes}
                    return {'connections': profiles}
                return {}
            Settings(path).update(update)
        else:
            Settings(path).update(changes)
        self.agent.config = replace(config, **changes)
        self.agent._bind_session_config()

    def set_thinking(self, value):
        self.save(show_thinking=value)
        self.display.show_thinking = value
        self.screen.set_hidden("thinking", not value)
        if self.display._mode == "reply":
            self.display._refresh(self.display._reply_view())

    async def choose(self, title, values, current, *, text="Choose a value; it will be saved in config.json."):
        return await self.screen.choose(title=title, text=text,
                                        values=[(value, value) for value in values], default=current)

    async def recap(self):
        text = clean(await self.agent.recap())
        self.display.close()
        self.display.console.print(Text("\n※ Recap: " + text + "\n", style=self.display.styles["muted"]))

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
        async with self.agent.checkpoint("User shell: " + command):
            await self.agent.checkpoints.wait()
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
                self.display.state = "ready"

    async def execute(self, text):
        if text.startswith("!"):
            await self.shell_command(text)
            return
        command, _, argument = text.partition(" ")
        argument = argument.strip()
        agent, console = self.agent, self.display.console
        if command == "/settings":
            from .settings_menu import SettingsMenu

            await SettingsMenu(self).open(argument)
        elif command == '/retry':
            if argument:
                raise ValueError('Usage: /retry')
            await agent.retry()
        elif command == '/connection':
            path = agent.config.config_path or settings_path(state_dir=agent.config.state_dir)
            data = Settings(path).read()
            names = sorted(data.get('connections', {}))
            if not names:
                raise ValueError('No saved connections. Use logician connection add NAME --model MODEL --base-url URL')
            value = argument or await self.choose('Connection (this session)', names, agent.config.connection,
                                                    text='Choose a connection for this session; new-session defaults stay unchanged.')
            if value:
                values = connection_data(data, value)
                fields = {key: values[key] for key in CONNECTION_FIELDS}
                config = replace(agent.config, **fields, connection=value,
                                 api_key=credential(fields['base_url'], fields['api_key_env']))
                await agent.change_config(config)
                self.display.model = agent.config.model
                self.display.context_limit = agent.provider.context_limit
                self.display.context_tokens = self.display.cached_tokens = self.display.tokens_per_second = None
                console.print(Text('Connection: ' + value + ' (this session)', style='dim'))
        elif command == '/context-mode':
            value = argument or await self.choose('Context mode', CONTEXT_MODES, context_mode(agent.config))
            if value is not None:
                if value not in CONTEXT_MODES:
                    raise ValueError('Usage: /context-mode [auto|model|manual]')
                self.save(context_mode=value)
                console.print(Text('Context mode: ' + value + ' (this session and new sessions)', style='dim'))
        elif command == "/legroom":
            previous = agent.config.legroom
            current = "on" if previous else "off"
            value = argument or await self.choose(
                "Legroom: " + current, ("on", "off"), current,
                text="Compress model requests directly; the setting is saved in config.json.",
            )
            if value is not None:
                if value not in {"on", "off"}:
                    raise ValueError("Usage: /legroom [on|off]")
                agent.provider.set_legroom(value == "on")
                try:
                    self.save(legroom=value == "on")
                except BaseException:
                    agent.provider.set_legroom(previous)
                    raise
                console.print(Text("Legroom: " + value + " (this session and new sessions)", style="dim"))
        elif command == "/refresh":
            if argument:
                raise ValueError("Usage: /refresh")
            agent.refresh()
            getattr(self.display, "refresh_commands", lambda: None)()
            self.display.context_tokens = self.display.cached_tokens = self.display.tokens_per_second = None
            console.print("Reloaded project instructions, skills, commands and MCP servers.", style="dim")
        elif command == "/theme":
            value = argument or await self.choose("Theme", ("auto", *THEME_NAMES), agent.config.theme)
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
        elif command == "/resume":
            matches = [item for item in Session.list(agent.config.state_dir, agent.config.workspace)
                       if item["id"].startswith(argument) or item["name"].casefold() == argument.casefold()]
            if len(matches) == 1:
                argument = matches[0]["id"]
            elif len(matches) > 1:
                raise ValueError("Session name or ID prefix is ambiguous; use the full ID")
            if argument != agent.session.id:
                await self._switch(Session(agent.config.state_dir, agent.config.workspace, argument))
        elif command == "/new":
            session = Session(agent.config.state_dir, agent.config.workspace)
            try:
                if argument:
                    session.rename(argument)
            except BaseException:
                session.close()
                raise
            await self._switch(session)
        elif command == "/rename":
            agent.session.rename(argument)
            console.print(Text("Session renamed: " + agent.session.name))
        elif command == "/fork":
            agent._adopt_context()
            await self._switch(agent.session.fork(argument or None))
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
        elif command == "/recap":
            if argument:
                raise ValueError("Usage: /recap")
            self.display._spinner("Writing recap…  Ctrl+C to interrupt")
            try:
                await self.recap()
            finally:
                self.display.close()
        elif command == "/export":
            target = Path(argument).expanduser() if argument else None
            if target is None:
                target = agent.session.state_dir / "sessions" / f"{agent.session.id}.html"
            elif not target.is_absolute():
                target = agent.config.workspace / target
            try:
                written = await asyncio.to_thread(write_html, agent.session, target)
            except (OSError, ValueError) as error:
                raise ValueError(f"Export failed: {error}") from error
            console.print(Text(f"Exported to {written}", style="dim"))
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
