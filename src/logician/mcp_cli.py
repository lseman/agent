"""Inspect and call MCP tools from any shell, without a model request."""

import argparse
import asyncio
import json
import os
import signal
import sys
from pathlib import Path

from .config import Settings, settings_path
from .mcp import MCP, load_servers, parse_servers, tool_name


def parser():
    result = argparse.ArgumentParser(prog="logician mcp", description="MCP tools through the shell")
    result.add_argument("--workspace", default=os.getenv("LOGICIAN_WORKSPACE", "."))
    result.add_argument("--state-dir", default=os.getenv("LOGICIAN_STATE_DIR") or str(
        Path(os.getenv("XDG_DATA_HOME", Path.home() / ".local/share")) / "logician-python"))
    result.add_argument("--config", default=os.getenv("LOGICIAN_CONFIG"))
    result.add_argument("--mcp-config", default=os.getenv("LOGICIAN_MCP_CONFIG") or None)
    commands = result.add_subparsers(dest="action")
    commands.add_parser("list", help="List configured servers without connecting")
    add = commands.add_parser("add", help="Save a stdio or HTTP server without connecting")
    add.add_argument("name")
    add.add_argument("--url")
    add.add_argument("--env", action="append", default=[], metavar="NAME=VALUE")
    add.add_argument("--header", action="append", default=[], metavar="NAME=VALUE")
    add.add_argument("--cwd")
    add.add_argument("--timeout", type=float)
    add.add_argument("--connect-timeout", type=float)
    add.add_argument("--replace", action="store_true", help="Replace an existing server")
    add.add_argument("command", nargs="*", help="Stdio command and arguments, after --")
    remove = commands.add_parser("remove", help="Remove a saved server")
    remove.add_argument("name")
    tools = commands.add_parser("tools", help="List a server's tools, or inspect one tool's schema")
    tools.add_argument("server")
    tools.add_argument("tool", nargs="?")
    call = commands.add_parser("call", help="Call a tool with a JSON object of arguments")
    call.add_argument("server")
    call.add_argument("tool")
    call.add_argument("arguments", help="JSON object; quote it as one shell argument")
    return result


def assignments(values):
    result = {}
    for value in values:
        name, separator, content = value.partition("=")
        if not separator or not name.strip():
            raise ValueError("Use NAME=VALUE for environment variables and headers")
        result[name.strip()] = content
    return result


def edit_server(args, config_path, path, servers):
    target = path if args.mcp_config else config_path
    legacy = bool(args.mcp_config and "mcpServers" in json.loads(target.read_text()))
    key = "mcpServers" if legacy else "mcp_servers"

    def validate_legacy(data):
        parse_servers(data)
        return data

    store = Settings(target, validator=validate_legacy) if legacy else Settings(target)
    options = {}
    if args.action == "add":
        if bool(args.url) == bool(args.command):
            raise ValueError("Provide either --url URL or a stdio command after --")
        if args.url:
            options["url"] = args.url
        else:
            options.update(command=args.command[0], args=args.command[1:])
        for field, values in (("env", args.env), ("headers", args.header)):
            if values:
                options[field] = assignments(values)
        for field, value in (("cwd", args.cwd), ("timeout", args.timeout), ("connectTimeout", args.connect_timeout)):
            if value is not None:
                options[field] = value
        parse_servers({"mcpServers": {args.name: options}})

    def change(data):
        catalog = dict(data.get(key, {server.name: server.options for server in servers}))
        if args.action == "add":
            if args.name in catalog and not args.replace:
                raise ValueError(f"Server {args.name} already exists; use --replace to update it")
            catalog[args.name] = options
        else:
            if args.name not in catalog:
                raise ValueError(f"Unknown MCP server: {args.name}")
            del catalog[args.name]
        parse_servers({"mcpServers": catalog})
        return {key: catalog}

    store.update(change)
    return {"server": args.name, "action": "added" if args.action == "add" else "removed",
            "config": str(target)}, 0


async def run(args):
    workspace = Path(args.workspace).expanduser().resolve()
    state_dir = Path(args.state_dir).expanduser().resolve()
    if not workspace.is_dir():
        raise ValueError(f"Workspace is not a directory: {workspace}")
    config_path = settings_path(args.config, state_dir=state_dir)
    settings = Settings(config_path).read()
    path = Path(args.mcp_config).expanduser().resolve() if args.mcp_config else state_dir / "mcp.json"
    if args.mcp_config and not path.is_file():
        raise ValueError(f"MCP configuration not found: {path}")
    if not args.mcp_config and "mcp_servers" in settings:
        path = config_path
    path = path if path.is_file() else None
    servers = load_servers(path)
    if args.action in {"add", "remove"}:
        return edit_server(args, config_path, path, servers)
    if args.action in {None, "list"}:
        return [{"name": server.name, "disabled": server.options.get("disabled", False),
                 "transport": "stdio" if "command" in server.options else "http"}
                for server in servers], 0
    server = next((server for server in servers if server.name == args.server), None)
    if server is None:
        raise ValueError(f"Unknown MCP server: {args.server}; use `logician mcp list`")
    if server.options.get("disabled"):
        raise ValueError(f"MCP server {server.name} is disabled")
    arguments = None
    if args.action == "call":
        arguments = json.loads(args.arguments)
        if not isinstance(arguments, dict):
            raise ValueError("MCP arguments must be a JSON object")
    async with MCP(path, workspace, state_dir, lambda *_args, **_data: None, server=server.name) as client:
        status = client.statuses[server.name]
        if status["state"] != "connected":
            raise ValueError(f"MCP server {server.name}: {status.get('error', status['state'])}")
        if args.action == "tools":
            if args.tool:
                name = tool_name(server.name, args.tool)
                tool = next((item["function"] for item in client.tools if item["function"]["name"] == name), None)
                if tool is None or client.routes[name][1] != args.tool:
                    raise ValueError(f"Unknown MCP tool: {server.name}/{args.tool}")
                return {"name": args.tool, "description": tool["description"],
                        "inputSchema": tool["parameters"]}, 0
            return [{"name": client.routes[item["function"]["name"]][1],
                     "description": item["function"]["description"]} for item in client.tools], 0
        name = tool_name(server.name, args.tool)
        if name not in client.routes or client.routes[name][1] != args.tool:
            raise ValueError(f"Unknown MCP tool: {server.name}/{args.tool}")
        result = await client.execute(name, arguments)
        for image in result.get("images", []):
            image["path"] = str(state_dir / "attachments" / image["id"])
        return result, int(bool(result.get("error") or result.get("is_error")))


async def dispatch(args):
    loop = asyncio.get_running_loop()
    task = asyncio.current_task()
    loop.add_signal_handler(signal.SIGTERM, task.cancel)
    try:
        return await run(args)
    finally:
        loop.remove_signal_handler(signal.SIGTERM)


def main(argv):
    args = parser().parse_args(argv)
    try:
        result, code = asyncio.run(dispatch(args))
        print(json.dumps(result, ensure_ascii=False))
        return code
    except (KeyboardInterrupt, asyncio.CancelledError):
        print("MCP command interrupted", file=sys.stderr)
        return 130
    except Exception as error:  # noqa: BLE001 -- CLI boundary reports transport failures concisely.
        print(json.dumps({"error": str(error)}, ensure_ascii=False), file=sys.stderr)
        return 1
