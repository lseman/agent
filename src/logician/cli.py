"""Interactive and headless entry points share the same runtime."""

import argparse
import asyncio
import os
import sys
from pathlib import Path

from .agent import Agent
from .config import EFFORTS, Config
from .provider import Provider
from .session import Session
from .shell import Shell
from .ui import Display, interactive


def parser():
    result = argparse.ArgumentParser(description="Logician: a small Python coding agent",
        epilog="MCP commands: logician mcp [list | add NAME ... | remove NAME | tools SERVER [TOOL] | call SERVER TOOL JSON]")
    result.add_argument("prompt", nargs="?", help="Run a task and exit; omit for interactive mode")
    result.add_argument("--model", help="Model name (or LOGICIAN_MODEL)")
    result.add_argument("--base-url", help="OpenAI-compatible /v1 URL (or OPENAI_BASE_URL)")
    result.add_argument("--workspace", default=".")
    result.add_argument("--state-dir", default=str(
        Path(os.getenv("XDG_DATA_HOME", Path.home() / ".local/share")) / "logician-python"
    ))
    result.add_argument("--config", help="Settings JSON (default: ~/.config/logician/config.json)")
    result.add_argument("--theme", choices=["auto", "dark", "light"])
    result.add_argument("--effort", choices=EFFORTS)
    result.add_argument("--bash-timeout", type=int, help="Default command timeout in seconds")
    result.add_argument("--resume", metavar="SESSION_ID")
    result.add_argument("--mcp-config", metavar="PATH", help="MCP server configuration JSON")
    skills = result.add_mutually_exclusive_group()
    skills.add_argument("--skills-dir", metavar="PATH", help="Skill catalog (default: ~/.agents/skills)")
    skills.add_argument("--no-skills", action="store_true", default=None, help="Disable skill discovery")
    result.add_argument("--checkpoints", action="store_false", dest="no_checkpoints", default=None,
                        help="Enable task file snapshots")
    result.add_argument("--max-turns", type=int, default=None)
    result.add_argument("--context-window", type=int, help="Context limit if the server cannot report it")
    result.add_argument("--no-checkpoints", action="store_true", default=None, help="Disable task file snapshots")
    result.add_argument("--jsonl", action="store_true", help="Emit versioned events on stdout")
    return result


async def run(args, display):
    config = Config.load(args)
    session = Session(config.state_dir, config.workspace, args.resume)
    display.show_thinking = config.show_thinking
    display.theme = config.theme
    provider = Provider(config)
    shell = Shell(config.workspace, display.emit, timeout_s=config.bash_timeout_s, env={
        **os.environ,
        "PATH": str(Path(sys.executable).parent) + os.pathsep + os.getenv("PATH", ""),
        "LOGICIAN_CONFIG": str(config.config_path),
        "LOGICIAN_WORKSPACE": str(config.workspace),
        "LOGICIAN_STATE_DIR": str(config.state_dir),
        "LOGICIAN_MCP_CONFIG": str(config.mcp_config or ""),
    })
    agent = None
    try:
        await provider.initialize()
        agent = Agent(config, session, provider, shell, display.emit)
        if args.prompt:
            display.emit("session", session_id=session.id, path=str(session.path))
            await agent.run(args.prompt)
        else:
            await interactive(agent, display)
    finally:
        display.close()
        await shell.close()
        await provider.close()
        (agent.session if agent else session).close()


def main():
    if sys.argv[1:2] == ["mcp"]:
        from .mcp_cli import main as mcp_main

        raise SystemExit(mcp_main(sys.argv[2:]))
    arg_parser = parser()
    args = arg_parser.parse_args()
    if args.jsonl and not args.prompt:
        arg_parser.error("--jsonl requires a prompt")
    if not args.prompt and not sys.stdin.isatty():
        arg_parser.error("Pass a prompt for noninteractive execution")
    display = Display(args.jsonl, interactive=not args.prompt)
    try:
        asyncio.run(run(args, display))
    except KeyboardInterrupt:
        display.emit("error", message="Interrupted; session saved")
        raise SystemExit(130) from None
    except Exception as error:  # noqa: BLE001 -- CLI boundary reports failures without a traceback.
        display.emit("error", message=str(error))
        raise SystemExit(1) from None
