"""Bash interface to the current task's in-process team."""

import argparse
import asyncio
import json
import os
import socket
import tempfile
from contextlib import asynccontextmanager
from pathlib import Path

from .subagents import ROLES

SOCKET_ENV = "LOGICIAN_AGENT_SOCKET"


async def _handle(team, reader, writer):
    try:
        try:
            request = json.loads(await asyncio.wait_for(reader.readline(), 5))
            if not isinstance(request, dict):
                raise TypeError("Expected an agent command")
            result = await team.call(request.pop("action", None), request)
        except (TypeError, ValueError, RecursionError) as error:
            result = {"error": str(error)}
        writer.write(json.dumps(result).encode() + b"\n")
        await writer.drain()
    except OSError:
        # Bash may time out or disconnect while a child is still working.
        pass


@asynccontextmanager
async def serve(team, shell):
    if team is None:
        yield
        return

    clients = set()

    def connect(reader, writer):
        if not server.is_serving():
            writer.close()
            return
        client = asyncio.create_task(_handle(team, reader, writer))
        clients.add(client)

        # Close even if shutdown cancels the handler before its first step.
        def finished(task):
            writer.close()
            clients.discard(task)

        client.add_done_callback(finished)

    # Keep the path short even when the workspace or TMPDIR has a long name.
    with tempfile.TemporaryDirectory(prefix="logician-", dir="/tmp") as directory:
        path = os.path.join(directory, "agent.sock")
        server = await asyncio.start_unix_server(connect, path, start_serving=False)
        async with server:
            await server.start_serving()
            previous = shell.env
            shell.env = {**(os.environ if previous is None else previous), SOCKET_ENV: path}
            try:
                yield
            finally:
                shell.env = previous
                # Let asyncio attach already accepted sockets before closing the listener.
                Path(path).unlink(missing_ok=True)
                await asyncio.sleep(0)
                server.close()
                for client in clients:
                    client.cancel()
                await asyncio.gather(*clients, return_exceptions=True)


def main(argv):
    parser = argparse.ArgumentParser(prog="logician agent", description=__doc__)
    actions = parser.add_subparsers(dest="action", required=True)
    spawn = actions.add_parser("spawn", help="Start a read-only investigation")
    spawn.add_argument("role", choices=ROLES)
    spawn.add_argument("task", help="Self-contained assignment, up to 4000 characters")
    actions.add_parser("list", help="List agents in the current task")
    actions.add_parser("show", help="Show assignment, activity and findings").add_argument("agent_id")
    for action, help_text in (("wait", "Collect findings"), ("stop", "Cancel running agents")):
        actions.add_parser(action, help=help_text).add_argument("agent_id", metavar="ID|all")
    args = parser.parse_args(argv)
    path = os.getenv(SOCKET_ENV)
    if not path:
        result = {"error": "Run inside an active Logician Bash task with subagents enabled"}
    else:
        try:
            with socket.socket(socket.AF_UNIX) as client:
                client.settimeout(310)
                client.connect(path)
                client.sendall(json.dumps(vars(args)).encode() + b"\n")
                with client.makefile("rb") as stream:
                    result = json.loads(stream.readline())
        except (OSError, ValueError):
            result = {"error": "Cannot reach the active Logician task"}
    print(json.dumps(result, ensure_ascii=False))
    return int("error" in result)
