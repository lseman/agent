"""Interactive and headless entry points share the same runtime."""

import argparse
import os
import sys
from pathlib import Path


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
    from .config import CONTEXT_MODES, EFFORTS
    from .themes import NAMES as THEME_NAMES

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
    from . import usercommands
    from .agent import Agent
    from .config import Config, restore_session_config
    from .provider import Provider
    from .session import Session
    from .shell import Shell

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
    if not args.jsonl:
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
        if not args.interactive:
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
            from .ui import interactive

            await interactive(agent, display)
    finally:
        display.close()
        await shell.close()
        await (agent.provider if agent else provider).close()
        (agent.session if agent else session).close()


def main():
    match sys.argv[1:]:
        case ["agent", *argv]:
            from . import agent_cli
            raise SystemExit(agent_cli.main(argv))
        case ["doctor", *argv]:
            from . import doctor
            raise SystemExit(doctor.main(argv, default_state_dir()))
        case ["connection", *argv]:
            from . import connections
            raise SystemExit(connections.main(argv, default_state_dir()))
        case ["eval", *argv]:
            from . import evaluate
            raise SystemExit(evaluate.main(argv))
        case ["trace", *argv]:
            from . import trace
            raise SystemExit(trace.main(argv))
        case ["jobs", *argv]:
            from . import background
            return background.main(argv, default_state_dir())
        case ["snapcompact", *argv]:
            from . import snapcompact_native
            return snapcompact_native.main(argv, default_state_dir=default_state_dir())
        case ["mcp", *argv]:
            from . import mcp_cli
            raise SystemExit(mcp_cli.main(argv))
        case ["gc", *argv]:
            from . import cleanup
            return cleanup.main(argv, default_state_dir())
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
    args.interactive = not (args.prompt or args.retry)
    if args.jsonl and args.interactive:
        arg_parser.error("--jsonl requires a prompt")
    if args.interactive and not sys.stdin.isatty():
        arg_parser.error("Pass a prompt for noninteractive execution")
    import asyncio

    if args.jsonl:
        from .events import JsonlDisplay

        display = JsonlDisplay()
    else:
        from .ui import Display

        display = Display(interactive=args.interactive)
    try:
        asyncio.run(run(args, display))
    except KeyboardInterrupt:
        display.emit("error", message="Interrupted; session saved")
        raise SystemExit(130) from None
    except Exception as error:  # noqa: BLE001 -- CLI boundary reports failures without a traceback.
        display.emit("error", message=str(error))
        raise SystemExit(1) from None
