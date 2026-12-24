"""Interactive and headless entry points share the same runtime."""

import argparse
import asyncio
import os
import sys
from pathlib import Path

from . import usercommands
from .agent import Agent
from .config import CONTEXT_MODES, EFFORTS, Config, restore_session_config
from .provider import Provider
from .session import Session
from .shell import Shell
from .themes import NAMES as THEME_NAMES
from .ui import Display, interactive


def default_state_dir():
    return Path(os.getenv("XDG_DATA_HOME", Path.home() / ".local/share")) / "logician-python"


def add_connection_arguments(result, state_dir):
    result.add_argument("--model", help="Model name (or LOGICIAN_MODEL)")
    result.add_argument("--base-url", help="OpenAI-compatible /v1 URL (or OPENAI_BASE_URL)")
    result.add_argument("--workspace", default=".")
    result.add_argument("--state-dir", default=str(state_dir))
    result.add_argument("--config", help="Settings JSON (default: ~/.config/logician/config.json)")
    result.add_argument("--connection", help="Use a saved named model connection")
    result.add_argument("--context-window", type=int, help="Context limit if the server cannot report it")


def parser():
    result = argparse.ArgumentParser(description="Logician: a small Python coding agent",
        epilog="Agents: logician agent [spawn | list | show | wait | stop]. Connections: logician connection [list | add | default | remove]. Evaluations: logician eval [list | run | compare]. Cleanup: logician gc --dry-run. Diagnostics: logician doctor [--probe] [--json]; logician trace [inspect | replay] FILE. MCP commands: logician mcp [list | add NAME ... | remove NAME | tools SERVER [TOOL] | call SERVER TOOL JSON]")
    prompts = result.add_mutually_exclusive_group()
    prompts.add_argument("prompt", nargs="?", help="Run a task and exit; omit for interactive mode")
    prompts.add_argument("-p", "--prompt", dest="task", help="Run a task, or use - to read stdin")
    add_connection_arguments(result, default_state_dir())
    result.add_argument("--subagents", action=argparse.BooleanOptionalAction,
                        help="Allow read-only delegation (default on in interactive sessions)")
    result.add_argument("--legroom", action=argparse.BooleanOptionalAction,
                        help="Compress model request context in process with Legroom (default off)")
    result.add_argument("--theme", choices=["auto", *THEME_NAMES])
    result.add_argument("--effort", choices=EFFORTS)
    result.add_argument("--context-mode", choices=CONTEXT_MODES, help="auto summaries, model-managed with overflow recovery, or manual")
    result.add_argument("--retry", action="store_true", help="Retry the failed model request in --resume ID or -c")
    result.add_argument("--bash-timeout", type=int, help="Default command timeout in seconds")
    sessions = result.add_mutually_exclusive_group()
    sessions.add_argument("--resume", metavar="SESSION_ID")
    sessions.add_argument("-c", "--continue", dest="latest", action="store_true",
                          help="Resume the most recent conversation in this workspace")
    result.add_argument("--mcp-config", metavar="PATH", help="MCP server configuration JSON")
    skills = result.add_mutually_exclusive_group()
    skills.add_argument("--skills-dir", metavar="PATH", help="Skill catalog (default: ~/.agents/skills)")
    skills.add_argument("--no-skills", action="store_true", default=None, help="Disable skill discovery")
    result.add_argument("--checkpoints", action="store_false", dest="no_checkpoints", default=None,
                        help="Enable task file snapshots")
    result.add_argument("--max-turns", type=int, default=None)
    result.add_argument("--no-checkpoints", action="store_true", default=None, help="Disable task file snapshots")
    result.add_argument("--jsonl", action="store_true", help="Emit versioned events on stdout")
    return result


async def run(args, display):
    args.interactive = not (args.prompt or args.retry)
    config = Config.load(args)
    session_id = args.resume
    if args.latest:
        session_id = Session.latest(config.state_dir, config.workspace)
    session = Session(config.state_dir, config.workspace, session_id)
    try:
        config = restore_session_config(config, session, args)
    except BaseException:
        session.close()
        raise
    display.show_thinking = config.show_thinking
    display.theme = config.theme
    display.state_dir = config.state_dir
    provider = Provider(config)
    shell = Shell(config.workspace, display.emit, timeout_s=config.bash_timeout_s,
                     hooks_config=config.hooks, env={
        **os.environ,
        "PATH": str(Path(sys.executable).parent) + os.pathsep + os.getenv("PATH", ""),
        "LOGICIAN_AGENT_SOCKET": "",  # Never inherit another task’s team.
        "LOGICIAN_CONFIG": str(config.config_path),
        "LOGICIAN_WORKSPACE": str(config.workspace),
        "LOGICIAN_STATE_DIR": str(config.state_dir),
        "LOGICIAN_MCP_CONFIG": str(config.mcp_config or ""),
    })
    agent = None
    try:
        await provider.initialize()
        agent = Agent(config, session, provider, shell, display.emit)
        if args.prompt or args.retry:
            display.emit("session", session_id=session.id, path=str(session.path))
            if args.retry:
                await agent.retry()
            else:
                prompt = args.prompt
                if prompt.startswith("/"):
                    # A user command is the message the person would have typed; expand it before sending.
                    prompt = usercommands.expand(prompt, config.workspace, config.config_path,
                                                 agent.skills, set()) or prompt
                await agent.run(prompt)
        else:
            await interactive(agent, display)
    finally:
        display.close()
        await shell.close()
        await (agent.provider if agent else provider).close()
        (agent.session if agent else session).close()


def main():
    if sys.argv[1:2] == ["agent"]:
        from .agent_cli import main as agent_main

        raise SystemExit(agent_main(sys.argv[2:]))
    if sys.argv[1:2] == ["doctor"]:
        from .doctor import main as doctor_main

        raise SystemExit(doctor_main(sys.argv[2:], default_state_dir()))
    if sys.argv[1:2] == ["connection"]:
        from .connections import main as connection_main

        raise SystemExit(connection_main(sys.argv[2:], default_state_dir()))
    if sys.argv[1:2] == ["eval"]:
        from .evaluate import main as eval_main

        raise SystemExit(eval_main(sys.argv[2:]))
    if sys.argv[1:2] == ["trace"]:
        from .trace import main as trace_main

        raise SystemExit(trace_main(sys.argv[2:]))
    if sys.argv[1:2] == ["jobs"]:
        from .background import main as jobs_main

        jobs_main(sys.argv[2:], default_state_dir())
        return
    if sys.argv[1:2] == ["snapcompact"]:
        from .snapcompact_native import main as snapcompact_main

        snapcompact_main(sys.argv[2:], default_state_dir=default_state_dir())
        return
    if sys.argv[1:2] == ["mcp"]:
        from .mcp_cli import main as mcp_main

        raise SystemExit(mcp_main(sys.argv[2:]))
    if sys.argv[1:2] == ["gc"]:
        from .cleanup import main as cleanup

        cleanup(sys.argv[2:], default_state_dir())
        return
    arg_parser = parser()
    args = arg_parser.parse_args()
    if args.task is not None:
        args.prompt = args.task
    if args.retry and (args.prompt is not None or not (args.resume or args.latest)):
        arg_parser.error("Use --retry with --resume ID or -c and without a new prompt")
    if args.prompt == "-":
        if sys.stdin.isatty():
            arg_parser.error("Pipe a prompt into logician -p -")
        args.prompt = sys.stdin.read()
    if args.prompt is not None and not args.prompt.strip():
        arg_parser.error("Prompt is empty")
    if args.jsonl and not args.prompt and not args.retry:
        arg_parser.error("--jsonl requires a prompt")
    if not args.prompt and not args.retry and not sys.stdin.isatty():
        arg_parser.error("Pass a prompt for noninteractive execution")
    display = Display(args.jsonl, interactive=not (args.prompt or args.retry))
    try:
        asyncio.run(run(args, display))
    except KeyboardInterrupt:
        display.emit("error", message="Interrupted; session saved")
        raise SystemExit(130) from None
    except Exception as error:  # noqa: BLE001 -- CLI boundary reports failures without a traceback.
        display.emit("error", message=str(error))
        raise SystemExit(1) from None
