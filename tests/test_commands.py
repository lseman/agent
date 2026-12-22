import io
from types import SimpleNamespace

import pytest
from prompt_toolkit.output import DummyOutput
from rich.console import Console
from rich.text import Text

from logician.agent import Agent
from logician.commands import UserCommands, code_blocks, copy_text
from logician.composer import TerminalScreen, status_bar
from logician.config import Config
from logician.session import Session
from logician.shell import Shell
from logician.ui import COMMANDS, Display


def quiet(*args, **kwargs):
    pass


async def test_legroom_picker_displays_state_saves_toggle_and_can_be_cancelled(tmp_path, monkeypatch):
    pytest.importorskip("legroom")
    from logician.commands import QUEUED
    from logician.config import Settings
    from logician.provider import Provider

    settings = Settings(tmp_path / "config.json")
    settings.update({"legroom": False, "max_turns": 17})
    config = Config("test", "http://local/v1", "", tmp_path, tmp_path,
                    checkpoints=False, config_path=settings.path)
    provider = Provider(config)
    session = Session(tmp_path, tmp_path)
    shell = Shell(tmp_path, quiet)
    agent = Agent(config, session, provider, shell, quiet)
    output = io.StringIO()
    display = Display(interactive=True, console=Console(file=output))
    screen = TerminalScreen(tmp_path, display.footer, COMMANDS, quiet, lambda: False, quiet,
                            terminal_output=DummyOutput())
    commands = UserCommands(agent, display, screen)
    history = list(session.messages)
    choices = []

    async def choose(title, values, current, **kwargs):
        choices.append((title, values, current))
        return "on" if len(choices) == 1 else None

    monkeypatch.setattr(commands, "choose", choose)
    try:
        assert "/legroom" in COMMANDS and "/legroom" in QUEUED
        await commands.execute("/legroom")
        assert choices[0] == ("Legroom: off", ("on", "off"), "off")
        assert agent.config.legroom and provider._legroom is not None
        assert settings.read() == {"legroom": True, "max_turns": 17}
        display.status(agent)
        assert "Legroom: on" in output.getvalue()
        assert "Legroom" in output.getvalue()
        await commands.execute("/legroom off")
        assert not agent.config.legroom and provider._legroom is None
        assert settings.read()["legroom"] is False
        assert "Legroom: off" in output.getvalue()
        await commands.execute("/legroom")
        assert not agent.config.legroom and provider._legroom is None
        assert choices[-1][-1] == "off"
        with pytest.raises(ValueError, match="Usage: /legroom"):
            await commands.execute("/legroom maybe")
        assert session.messages == history
    finally:
        await provider.close()
        await shell.close()
        session.close()


async def test_legroom_setting_failure_rolls_back_provider(tmp_path, monkeypatch):
    pytest.importorskip("legroom")
    from logician.config import Settings
    from logician.provider import Provider

    settings = Settings(tmp_path / "config.json")
    settings.update({"legroom": True})
    config = Config("test", "http://local/v1", "", tmp_path, tmp_path,
                    checkpoints=False, config_path=settings.path, legroom=True)
    provider = Provider(config)
    session = Session(tmp_path, tmp_path)
    shell = Shell(tmp_path, quiet)
    agent = Agent(config, session, provider, shell, quiet)
    display = Display(interactive=True, console=Console(file=io.StringIO()))
    commands = UserCommands(agent, display, None)

    def fail(**changes):
        raise OSError("settings are read-only")

    monkeypatch.setattr(commands, "save", fail)
    try:
        with pytest.raises(OSError, match="read-only"):
            await commands.execute("/legroom off")
        assert agent.config.legroom and provider._legroom is not None
        assert settings.read()["legroom"] is True
    finally:
        await provider.close()
        await shell.close()
        session.close()


async def test_sessions_can_be_renamed_forked_switched_and_searched(tmp_path):
    config = Config("test", "http://local/v1", "local", tmp_path, tmp_path, checkpoints=False)
    session = Session(tmp_path, tmp_path)
    session.append([{"role": "user", "content": "original goal"}])
    original = session.id
    shell = Shell(tmp_path, quiet)
    agent = Agent(config, session, SimpleNamespace(), shell, quiet)
    display = Display(interactive=True, console=Console(file=io.StringIO()))
    screen = TerminalScreen(tmp_path, display.footer, COMMANDS, quiet, lambda: False, quiet,
                            terminal_output=DummyOutput())
    commands = UserCommands(agent, display, screen)
    try:
        await commands.execute("/rename Parser task")
        assert agent.session.name == "Parser task"
        await commands.execute("/fork Experiment")
        branch = agent.session.id
        assert branch != original
        assert agent.session.messages[0]["content"] == "original goal"
        await commands.execute("/new Fresh")
        assert not agent.session.messages
        await commands.execute("/resume " + original)
        assert agent.session.name == "Parser task"
        assert agent.session.id == original
        assert "original goal" in agent.session.path.read_text()
        assert len(Session.list(tmp_path, tmp_path, "original goal")) == 2
    finally:
        await shell.close()
        agent.session.close()


def test_transcript_controls_apply_to_previous_blocks_and_search(tmp_path):
    screen = TerminalScreen(tmp_path, list, COMMANDS, quiet, lambda: False, quiet,
                            terminal_output=DummyOutput())
    screen.print_block("thinking", Text("reasoning detail"))
    screen.print_block("answer", Text("answer stays"))
    screen.print_block("tool", Text("preview"), Text("full output including hidden detail"))
    screen.set_hidden("thinking", True)
    screen.set_hidden("tool", True)
    assert "reasoning detail" not in screen.visible_transcript
    assert "preview" not in screen.visible_transcript
    assert "answer stays" in screen.visible_transcript
    screen.set_hidden("tool", False)
    screen.set_expanded_tools(True)
    assert "full output" in screen.visible_transcript
    assert screen.find("reasoning detail") == 1
    assert "thinking" not in screen.hidden_kinds
    screen.clear()
    assert not screen.transcript


async def test_clipboard_fallback_and_code_block_selection(monkeypatch):
    monkeypatch.setattr("logician.commands.shutil.which", lambda command: None)
    output = SimpleNamespace(write_raw=lambda value: captured.append(value), flush=lambda: None)
    captured = []
    result = await copy_text("hello", output)
    assert "OSC52" in result
    assert captured == ["\x1b]52;c;aGVsbG8=\x07"]
    assert code_blocks("```python\nprint(1)\n```\n\n```bash\necho hi\n```\n") == [
        "print(1)\n", "echo hi\n",
    ]


def test_measured_context_meter_is_compact_and_keeps_one_row():
    from prompt_toolkit.utils import get_cwidth

    for width in (1, 20, 40, 80, 160):
        fragments = status_bar("ready", "model", 12345, 1000, 100, 1.2, width,
                               context_tokens=1100, context_limit=500224, cached_tokens=900,
                               tokens_per_second=42.5)
        text = "".join(value for _style, value in fragments)
        assert get_cwidth(text) <= width - 1
        if width >= 80:
            assert "1.1k/500.2k ctx" in text
        if width >= 160:
            assert "42.5 tok/s" in text
            assert "900 cached" in text


async def test_context_opens_editor_and_adopts_saved_messages(tmp_path, monkeypatch):
    import asyncio
    import shlex
    import sys

    from logician import commands as command_module

    config = Config("test", "http://local/v1", "local", tmp_path, tmp_path, checkpoints=False)
    session = Session(tmp_path, tmp_path)
    session.append([{"role": "user", "content": "original"}])
    shell = Shell(tmp_path, quiet)
    agent = Agent(config, session, SimpleNamespace(), shell, quiet)
    display = Display(interactive=True, console=Console(file=io.StringIO()))
    screen = TerminalScreen(tmp_path, display.footer, COMMANDS, quiet, lambda: False, quiet,
                            terminal_output=DummyOutput())
    code = ("from pathlib import Path; import sys; "
            "Path(sys.argv[1]).write_text('[{\"role\":\"user\",\"content\":\"edited context\"}]')")
    monkeypatch.delenv("VISUAL", raising=False)
    monkeypatch.setenv("EDITOR", shlex.join([sys.executable, "-c", code]))
    opened = []

    async def terminal(function, **kwargs):
        opened.append(True)
        return await asyncio.to_thread(function)

    monkeypatch.setattr(command_module, "run_in_terminal", terminal)
    try:
        await UserCommands(agent, display, screen).execute("/context")
        assert opened == [True]
        assert session.messages == [{"role": "user", "content": "edited context"}]
        assert "original" in session.path.read_text()
    finally:
        await shell.close()
        session.close()


async def test_model_effort_and_theme_commands_save_without_losing_other_settings(tmp_path, monkeypatch):
    from logician.config import Settings

    settings = Settings(tmp_path / "config.json")
    settings.update({"base_url": "http://saved/v1", "max_turns": 17})
    config = Config("before", "http://saved/v1", "local", tmp_path, tmp_path,
                    checkpoints=False, config_path=settings.path)
    session = Session(tmp_path, tmp_path)
    shell = Shell(tmp_path, quiet)

    class Provider:
        model = "before"
        context_limit = None

        async def models(self):
            return ["before", "after"]

        async def initialize(self):
            self.context_limit = 4096

    provider = Provider()
    agent = Agent(config, session, provider, shell, quiet)
    display = Display(interactive=True, console=Console(file=io.StringIO()))
    screen = TerminalScreen(tmp_path, display.footer, COMMANDS, quiet, lambda: False, quiet,
                            terminal_output=DummyOutput())
    commands = UserCommands(agent, display, screen)

    async def choose(title, values, current):
        assert "after" in values
        return "after"

    monkeypatch.setattr(commands, "choose", choose)
    try:
        await commands.execute("/model")
        await commands.execute("/effort none")
        await commands.execute("/theme light")
        assert provider.model == "after" and provider.context_limit == 4096
        assert provider.reasoning_effort == "none"
        assert agent.config.model == "after" and agent.config.theme == "light"
        assert display.theme == "light" and display.model == "after"
        assert settings.read() == {"base_url": "http://saved/v1", "max_turns": 17,
                                   "model": "after", "reasoning_effort": "none", "theme": "light"}
    finally:
        await shell.close()
        session.close()
