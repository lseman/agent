"""Wire interactive commands, input delivery and session lifecycle to the terminal."""

import asyncio
import json

from prompt_toolkit.application import set_app
from prompt_toolkit.mouse_events import MouseButton, MouseEventType
from rich import box
from rich.table import Table
from rich.text import Text

from . import usercommands
from .attachments import Attachments
from .commands import COMMANDS, QUEUED, UserCommands
from .composer import TerminalScreen, fit_label
from .control import clean_styled
from .display import Display, response_view, tool_result_view
from .draft import clipboard_image
from .job_monitor import JobMonitor
from .message_queue import MessageQueue
from .skills import INLINE as INLINE_SKILL

__all__ = ["COMMANDS", "Display", "interactive", "response_view", "tool_result_view"]

RECAP_IDLE_S = 180
RECAP_MIN_TURNS = 3


async def interactive(agent, display):
    queue = MessageQueue()
    wake = asyncio.Event()
    unrecapped = 0  # Model turns since the last recap.
    attachments = Attachments(agent.config.state_dir, display)
    active = None
    jobs = JobMonitor(lambda: getattr(agent.shell, "background_jobs", None), display)

    def show_agents(args):
        team = getattr(agent, "team", None)
        if not getattr(agent.config, "subagents", False):
            screen.console.print("Delegation disabled. Start with --subagents to enable it.", style=display.styles["muted"])
            return
        if not args:
            mode = getattr(agent.config, "subagent_scheduling", "auto")
            slots = getattr(agent.provider, "total_slots", None)
            capacity = "server capacity unknown" if mode == "auto" else "server capacity ignored"
            if slots:
                capacity = f"{slots} shared inference slot{'s' if slots != 1 else ''}"
            screen.console.print(Text(f"Scheduling {mode} · {capacity} · child limit {agent.config.max_subagents}"))
        if not team or not team.workers:
            screen.console.print("No agents for this task.", style=display.styles["muted"])
            return
        try:
            if len(args) == 2 and args[0] == "stop":
                team.stop(args[1])
                return
            if len(args) > 1:
                raise ValueError("Usage: /agents [ID | stop ID | stop all]")
            for worker in team.select(args[0] if args else "all"):
                screen.console.print(Text(f"{worker.id} · {worker.role} · {worker.state} · {worker.task}"))
                if args:
                    screen.console.print(Text("\n".join([*worker.activity, worker.output]), style=display.styles["muted"]))
        except ValueError as error:
            screen.console.print(Text(str(error), style=display.styles["warn"]))

    def background_rows():
        parts = []
        team = getattr(agent, "team", None)
        if team:
            for worker in team.workers.values():
                if worker.state != "running":
                    continue
                detail = worker.activity[-1] if worker.activity else worker.task
                label = f"{worker.id} · {worker.role} · {' '.join(detail.split())}"

                def inspect(event, key=worker.id):
                    if event.event_type == MouseEventType.MOUSE_UP and event.button == MouseButton.LEFT:
                        show_agents([key])

                width = max(0, screen.app.output.get_size().columns - 1)
                parts.append(("class:composer-mode", fit_label(label, width), inspect))
                parts.append(("", "\n"))
        parts.extend(jobs.rows())
        return parts

    def interrupt():
        if active and not active.done():
            active.cancel()
            return True
        return False

    def exit_screen():
        screen.app.exit()

    def delivery():
        return queue.delivery(active is not None and not active.done())

    def pending_messages():
        parts = []
        width = max(1, screen.app.output.get_size().columns - 1)
        for index, item in enumerate(queue.preview()):
            text = item.text
            label = "Steering now" if index == 0 and queue.steer_requested else "Steer" if item.steering else "Queued"
            eligible = queue.can_interrupt(item) and active is not None and not active.done()
            action = "  [Steer now]" if eligible else ""
            suffix = f" · {len(item.images)} image(s)" if item.images else ""
            preview = fit_label(" ".join(text.split()) + suffix, max(0, width - len(label) - len(action) - 3))
            parts.extend([("class:status-muted", label + " · "), ("", preview)])
            if eligible:
                def steer_now(event, selected=item):
                    if event.event_type != MouseEventType.MOUSE_UP or event.button != MouseButton.LEFT:
                        return NotImplemented
                    if queue.can_interrupt(selected) and active is not None and not active.done():
                        queue.steer_requested = True
                        active.cancel()
                        screen.invalidate()
                parts.append(("class:composer-mode", action, steer_now))
            parts.append(("", "\n"))
        if len(queue) > 3:
            parts.append(("class:status-muted", f"+{len(queue) - 3} more pending\n"))
        if queue:
            parts.append(("class:status-hint", "↑ on empty input takes back the last pending message"))
        return parts

    def submit(text):
        if drop_images(text):
            return
        if text.startswith("/") and text.partition(" ")[0] not in COMMANDS:
            # A user command is the message the person would have typed; expand it before anything else decides.
            expanded = usercommands.expand(text, agent.config.workspace,
                                           getattr(agent.config, "config_path", None),
                                           getattr(agent, "skills", []), taken)
            if expanded is not None:
                text = expanded
        if text in {"/exit", "/quit"}:
            exit_screen()
        elif text == "/help":
            display.help()
        elif text == "/resume" or text.partition(" ")[0] == "/sessions":
            screen.open_sessions(text.partition(" ")[2].strip())
        elif text == "/stats":
            display.stats()
        elif text == "/status":
            display.status(agent)
        elif text.partition(" ")[0] == "/agents":
            show_agents(text.split()[1:])
        elif text.partition(" ")[0] == "/jobs":
            arguments = text.split()[1:]
            if not arguments:
                jobs.launch("list")
            elif len(arguments) == 2 and arguments[0] in {"status", "logs", "stop"}:
                jobs.launch(arguments[0], arguments[1])
            else:
                screen.console.print("Usage: /jobs [status|logs|stop JOB_ID]", style=display.styles["warn"])
        elif text == "/mcp":
            try:
                if hasattr(agent, "reload_mcp"):
                    agent.reload_mcp()
            except (ValueError, OSError) as error:
                display.console.print(Text(str(error), style="red"))
                return
            servers = getattr(agent, "mcp_servers", [])
            if not servers:
                display.console.print("No MCP servers configured. Use --mcp-config PATH.", style=display.styles["muted"])
            else:
                display.console.print(Text("MCP servers: " + ", ".join(server.name for server in servers)))
                display.console.print("Inspect: logician mcp tools SERVER [TOOL]\n"
                                      "Call: logician mcp call SERVER TOOL '{\"key\":\"value\"}'", markup=False)
        elif text in {"/skills", "/skills reload"}:
            if text.endswith(" reload"):
                agent.reload_skills()
                refresh_commands()
                display.context_characters = len(json.dumps(agent.messages()))
            skills = getattr(agent, "skills", [])
            if not skills:
                display.console.print("No skills found in the configured skill directory.", style=display.styles["muted"])
            else:
                table = Table("Skill", "Description", box=box.SIMPLE)
                for skill in skills:
                    suffix = " (manual only)" if not skill.model_invocation else ""
                    table.add_row(Text(skill.key + suffix), Text(skill.description))
                display.console.print(table)
        elif text == "/skill":
            display.console.print("Usage: /skill NAME [task]", style=display.styles["muted"])
        elif text == "/thinking":
            try:
                commands.set_thinking(not display.show_thinking)
            except (ValueError, OSError) as error:
                display.console.print(Text(str(error), style="red"))
        elif text.startswith("/search "):
            display.show_thinking = display.show_tools = True
            screen.set_expanded_tools(True)
            count = screen.find(text[8:].strip())
            if not count:
                display.console.print("No matches in the displayed transcript.", style=display.styles["muted"])
        elif text == "/search":
            display.console.print("Usage: /search TEXT · PageUp/PageDown to browse", style=display.styles["muted"])
        elif text in {"/tools", "/tools hide", "/tools show"}:
            if text == "/tools":
                display.show_tools = not screen.expanded_tools
                screen.set_expanded_tools(display.show_tools)
                screen.set_hidden("tool", False)
            else:
                screen.set_hidden("tool", text.endswith(" hide"))
        elif text == "/queue":
            display.console.print("Usage: /queue MESSAGE", style=display.styles["muted"])
        elif (text.startswith("/") and text.partition(" ")[0] != "/compact" and not text.startswith("/skill ")
              and text.partition(" ")[0] not in QUEUED and not text.startswith("/queue ")):
            display.console.print("Unknown command. Use /help.", style="red")
        else:
            queue.submit(text, attachments.items)
            attachments.changed()
            display.pending = len(queue)
            wake.set()
        screen.invalidate()

    async def execute(text, attached):
        nonlocal unrecapped
        if text == '/retry':
            queue.running = True
            try:
                await commands.execute(text)
            finally:
                queue.running = False
                unrecapped += display.turns
        elif text.startswith("!") or text.partition(" ")[0] in QUEUED:
            previous = agent.session.id
            await commands.execute(text)
            if text == "/recap" or agent.session.id != previous:
                unrecapped = 0
            if agent.session.id != previous:
                attachments.clear()
        elif text.partition(" ")[0] == "/compact":
            display.state = "compacting"
            display._spinner("Compacting context…")
            try:
                strategy = text.partition(" ")[2].strip()
                receipt = await agent.compact(strategy) if strategy else await agent.compact()
            finally:
                display.close()
            display.context_characters = len(json.dumps(agent.messages()))
            display.context_tokens = None
            display.state = "ready"
            if receipt and not receipt["changed"]:
                label = "No older context to compact; recent exchanges were kept."
            elif receipt and receipt["strategy"] == "snapcompact":
                label = f"Context archived as {receipt['frames']} bitmap pages; full journal preserved."
            else:
                label = "Context summarized; full journal preserved."
            display.console.print(label, style=display.styles["muted"])
        else:
            display.console.print(Text("\n❯ " + text + "\n", style=display.styles["user"]))
            commands.flush_shell()
            queue.running = True
            try:
                if attached:
                    await agent.run(text, images=attached)
                else:
                    await agent.run(text)
            finally:
                queue.running = False
                unrecapped += display.turns

    async def recap_when_idle():
        """Catch the user up after a quiet spell; any new input cancels it."""
        nonlocal unrecapped
        while True:
            await asyncio.sleep(RECAP_IDLE_S)
            if (unrecapped < RECAP_MIN_TURNS or screen.input.text
                    or not getattr(agent.config, "auto_recap", False)):
                continue
            unrecapped = 0
            try:
                await commands.recap()
            except Exception:  # noqa: BLE001, S110 -- Optional output; /recap reports its errors.
                pass
            screen.invalidate()

    async def work():
        nonlocal active
        while True:
            if not queue:
                idle = asyncio.create_task(recap_when_idle())
                try:
                    while not queue:
                        wake.clear()
                        await wake.wait()
                finally:
                    # The provider serves one request at a time; finish cancelling before the next.
                    idle.cancel()
                    await asyncio.gather(idle, return_exceptions=True)
                if not queue:
                    continue  # The message was taken back meanwhile.
            item = queue.next_message()
            display.pending = len(queue)
            active = asyncio.create_task(execute(item.text, item.images))
            try:
                await asyncio.shield(active)
            except asyncio.CancelledError:
                if asyncio.current_task().cancelling():
                    raise
                display.close()
                screen.interrupt_command()
                await agent.shell.close()
                display.state = "ready"
                display.console.print("\nSteering now; previous work preserved." if queue.steer_requested
                                      else "\nInterrupted; session saved.", style=display.styles["warn"])
            except Exception as error:  # noqa: BLE001 -- UI boundary keeps the composer alive.
                screen.interrupt_command()
                display.emit("error", message=str(error))
            finally:
                queue.steer_requested = False
                screen.invalidate()

    def consume_steering():
        def journal(item):
            commands.flush_shell()
            agent.add_input(item.text, images=item.images)

        consumed = False
        for item in queue.consume_steering(journal):
            consumed = True
            display.close()
            display.console.print(Text("\n❯ " + item.text + "\n", style=display.styles["user"]))

        display.pending = len(queue)
        screen.invalidate()
        return consumed

    def take_back():
        try:
            draft = queue.take_back(attachments.items)
        except ValueError as error:
            display.console.print(str(error), style=display.styles["warn"])
            return True
        if draft is None:
            return False
        attachments.changed()
        display.pending = len(queue)
        screen.input.text = draft
        screen.input.buffer.cursor_position = len(screen.input.text)
        screen.invalidate()
        return True

    async def paste_image():
        await attachments.paste(clipboard_image)

    def drop_images(text):
        return attachments.drop(text, agent.config.workspace)

    async def questionnaire(questions):
        answers = {}
        total = len(questions)
        for index, item in enumerate(questions, 1):
            title = item["header"] or f"Question {index}"
            if total > 1:
                title += f" ({index} of {total})"
            values = [(choice["value"],
                       [("", choice["label"])] +
                       ([("class:choice-description", "  ·  " + choice["description"])]
                        if choice["description"] else []))
                      for choice in item["choices"]]
            answer = await screen.choose(
                title=title, text=item["question"],
                values=values,
            )
            if answer is None:
                return None
            answers[item["id"]] = answer
        return answers

    taken = set(COMMANDS)
    command_menu = dict(COMMANDS)

    def refresh_commands():
        command_menu.clear()
        command_menu.update(COMMANDS)
        command_menu.update(usercommands.menu(agent.config.workspace, getattr(agent.config, "config_path", None),
                                              getattr(agent, "skills", []), taken))

    refresh_commands()
    display.command_menu = command_menu
    display.refresh_commands = refresh_commands

    def inline_skills(text):
        """Skills to offer inside a message; shell input and Logician's own commands are not messages."""
        head = text.split(maxsplit=1)[0]
        if head.startswith("!") or head in COMMANDS and head not in {"/queue", "/skill"}:
            return []
        return [(skill.name, skill.description) for skill in getattr(agent, "skills", [])
                if INLINE_SKILL.fullmatch("/" + skill.name)]

    def resume_session(session_id):
        # The queue waits for the active task and reports sessions that cannot be opened.
        if session_id != agent.session.id:
            submit("/resume " + session_id)

    screen = TerminalScreen(agent.config.state_dir, display.footer, command_menu,
                            submit, interrupt, exit_screen, workspace=agent.config.workspace,
                            take_back=take_back, paste_image=paste_image, drop_images=drop_images,
                            delivery=delivery, attachments=attachments.items, remove_image=attachments.remove,
                            pending_messages=pending_messages, working=display.working_status,
                            background_jobs=background_rows,
                            clear_images=attachments.clear, theme=getattr(agent.config, "theme", "auto"),
                            resume_session=resume_session, current_session=lambda: agent.session,
                            inline_skills=inline_skills)
    previous_before_step = getattr(agent, "before_step", None)
    agent.before_step = consume_steering
    agent.ask.handler = questionnaire
    original_console = display.console
    display.screen = screen
    display.console = screen.console
    screen.set_hidden("thinking", not display.show_thinking)
    display.welcome(agent)
    commands = UserCommands(agent, display, screen)
    with set_app(screen.app):
        worker = asyncio.create_task(work())
        job_monitor = asyncio.create_task(jobs.run())
    try:
        await screen.app.run_async()
    finally:
        if active and not active.done():
            active.cancel()
        worker.cancel()
        job_monitor.cancel()
        await asyncio.gather(worker, job_monitor, jobs.close(), *([active] if active else []), return_exceptions=True)
        display.close()
        screen.interrupt_command()
        agent.before_step = previous_before_step or (lambda: False)
        agent.ask.handler = None
        display.screen = None
        display.console = original_console
        # Restore normal scrollback after leaving the alternate screen.
        original_console.print(Text.from_ansi(clean_styled(screen.visible_transcript)), end="")
        remaining_jobs = jobs.remaining()
        if remaining_jobs:
            original_console.print(Text("Background jobs remain session-owned: " + ", ".join(remaining_jobs)
                                        + ". Resume this session and use /jobs to inspect or stop them.", style=display.styles["tool"]))
        original_console.print(Text("To resume this session, run: ", style=display.styles["muted"])
                               + Text(f"logician --resume {agent.session.id}", style=display.styles["tool"]),
                               end="\n")
