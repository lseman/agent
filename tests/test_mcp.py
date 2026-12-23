import asyncio
import json
import os
import re
import socket
import sys
from pathlib import Path

import pytest

from logician.cli import parser
from logician.config import Config
from logician.mcp import MCP, expand, load_servers, tool_name

FIXTURE = Path(__file__).parent / "fixtures" / "mcp_server.py"


def quiet(*args, **kwargs):
    pass


def configuration(tmp_path, **servers):
    path = tmp_path / "mcp.json"
    path.write_text(json.dumps({"mcpServers": servers}))
    return path


def stdio(**extra):
    return {"command": sys.executable, "args": [str(FIXTURE)], **extra}


async def test_real_stdio_discovery_calls_errors_and_cleanup(tmp_path, monkeypatch):
    monkeypatch.setenv("MCP_TEST_VALUE", "configured")
    path = configuration(tmp_path, local=stdio(env={"LOGICIAN_MCP_TEST": "${MCP_TEST_VALUE}"}))
    async with MCP(path, tmp_path, tmp_path, quiet) as mcp:
        assert mcp.statuses["local"]["state"] == "connected", mcp.statuses
        names = {tool["function"]["name"] for tool in mcp.tools}
        assert "mcp__local__add" in names
        tool = next(tool for tool in mcp.tools if tool["function"]["name"] == "mcp__local__add")
        assert "a" in tool["function"]["parameters"]["properties"]
        assert "original_name" not in tool
        result = await mcp.execute("mcp__local__add", {"a": 2, "b": 3})
        assert not result["is_error"]
        assert result["structured_content"]["sum"] == 5
        assert result["structured_content"]["cwd"] == str(tmp_path)
        assert result["structured_content"]["env"] == "configured"
        pid = result["structured_content"]["pid"]
        failed = await mcp.execute("mcp__local__fail", {})
        assert failed["is_error"]
        assert "intentional tool failure" in failed["output"]
        large = await mcp.execute("mcp__local__large", {})
        assert large["truncated"]
        assert len(large["output"].encode()) <= 65536
        assert (tmp_path / "mcp-logs" / "local.log").exists()
    with pytest.raises(ProcessLookupError):
        os.kill(pid, 0)


async def test_startup_timeout_does_not_block_other_servers(tmp_path):
    path = configuration(tmp_path, waiting={
        "command": sys.executable, "args": ["-c", "import time; time.sleep(30)"],
        "connectTimeout": 0.1,
    }, good=stdio())
    async with MCP(path, tmp_path, tmp_path, quiet) as mcp:
        assert mcp.statuses["waiting"]["state"] == "failed"
        assert mcp.statuses["good"]["state"] == "connected", mcp.statuses


async def test_bad_server_does_not_block_good_server_or_disabled_entries(tmp_path):
    path = configuration(tmp_path, broken={"command": "/nonexistent/logician-mcp"},
                         off={"disabled": True}, good=stdio())
    async with MCP(path, tmp_path, tmp_path, quiet) as mcp:
        assert mcp.statuses["broken"]["state"] == "failed"
        assert mcp.statuses["off"]["state"] == "disabled"
        assert mcp.statuses["good"]["state"] == "connected", mcp.statuses
        assert (await mcp.execute("mcp__good__add", {"a": 1, "b": 1}))["is_error"] is False


async def test_timeout_and_interrupt_leave_connection_usable(tmp_path):
    path = configuration(tmp_path, local=stdio(timeout=0.5))
    async with MCP(path, tmp_path, tmp_path, quiet) as mcp:
        assert mcp.statuses["local"]["state"] == "connected", mcp.statuses
        result = await mcp.execute("mcp__local__slow", {"seconds": 5})
        assert "error" in result
        task = asyncio.create_task(mcp.execute("mcp__local__slow", {"seconds": 5}))
        await asyncio.sleep(0.05)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        result = await mcp.execute("mcp__local__add", {"a": 1, "b": 2})
        assert result["structured_content"]["sum"] == 3


async def test_streamable_http_transport(tmp_path):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    process = await asyncio.create_subprocess_exec(
        sys.executable, str(FIXTURE), str(port),
        stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
    )
    try:
        async with asyncio.timeout(5):
            while True:
                try:
                    _reader, writer = await asyncio.open_connection("127.0.0.1", port)
                    writer.close()
                    await writer.wait_closed()
                    break
                except OSError:
                    if process.returncode is not None:
                        pytest.fail("HTTP MCP fixture exited during startup")
                    await asyncio.sleep(0.03)
        path = configuration(tmp_path, remote={"url": f"http://127.0.0.1:{port}/mcp"})
        async with MCP(path, tmp_path, tmp_path, quiet) as mcp:
            assert mcp.statuses["remote"]["state"] == "connected", mcp.statuses
            result = await mcp.execute("mcp__remote__add", {"a": 10, "b": 20})
            assert result["structured_content"]["sum"] == 30
    finally:
        if process.returncode is None:
            process.terminate()
        await process.wait()


@pytest.mark.parametrize("entry", [
    {}, {"command": "x", "url": "https://example.com/mcp"}, {"command": []},
    {"command": "x", "args": "bad"}, {"url": "ftp://example.com/mcp"},
    {"command": "x", "timeout": -1}, {"command": "x", "disabled": "false"},
    {"command": "x", "env": {"BAD": 3}}, {"command": "x", "headers": {}},
    {"url": "https://example.com/mcp", "transport": "sse"},
])
def test_invalid_configuration_is_actionable(tmp_path, entry):
    with pytest.raises(ValueError):
        load_servers(configuration(tmp_path, server=entry))


def test_tool_names_are_stable_valid_and_namespaced():
    assert tool_name("local", "add") == "mcp__local__add"
    names = [tool_name("local", value) for value in ("a.b", "a/b", "a" * 100)]
    assert len(set(names)) == 3
    assert all(re.fullmatch(r"[A-Za-z0-9_-]{1,64}", name) for name in names)


def test_default_and_explicit_configuration_paths(tmp_path):
    configuration(tmp_path, local=stdio())
    args = parser().parse_args(["--state-dir", str(tmp_path)])
    config = Config.load(args)
    assert config.mcp_config == config.config_path.with_name("mcp.json")
    assert json.loads(config.mcp_config.read_text()) == json.loads((tmp_path / "mcp.json").read_text())
    args.mcp_config = str(tmp_path / "missing.json")
    with pytest.raises(ValueError, match="configuration not found"):
        Config.load(args)


def test_header_environment_expansion_and_missing_values(monkeypatch):
    monkeypatch.setenv("LOGICIAN_MCP_TOKEN", "example-token")
    assert expand("Bearer ${LOGICIAN_MCP_TOKEN}") == "Bearer example-token"
    monkeypatch.delenv("LOGICIAN_MCP_MISSING", raising=False)
    with pytest.raises(ValueError, match="LOGICIAN_MCP_MISSING"):
        expand("${LOGICIAN_MCP_MISSING}")


def test_open_session_refreshes_server_names_without_loading_schemas(tmp_path):
    from types import SimpleNamespace

    from logician.agent import Agent
    from logician.session import Session
    from logician.shell import Shell

    config = Config.load(parser().parse_args([
        "--config", str(tmp_path / "config.json"), "--state-dir", str(tmp_path),
        "--workspace", str(tmp_path), "--no-checkpoints",
    ]))
    session = Session(tmp_path, tmp_path)
    agent = Agent(config, session, SimpleNamespace(), Shell(tmp_path, quiet), quiet)
    try:
        assert not agent.mcp_servers
        configuration(tmp_path, new={"command": "not-started"})
        agent.reload_mcp()
        assert [server.name for server in agent.mcp_servers] == ["new"]
        assert "MCP servers: new" in agent.system
        assert "search_tools" not in agent.system
        assert not (tmp_path / "mcp-logs").exists()
    finally:
        session.close()


async def test_tool_timeout_does_not_shorten_discovery(tmp_path, monkeypatch):
    from logician.mcp_protocol import StdioTransport

    request = StdioTransport.request

    async def delayed(self, message):
        if message["method"] == "tools/list":
            await asyncio.sleep(0.1)
        return await request(self, message)

    monkeypatch.setattr(StdioTransport, "request", delayed)
    path = configuration(tmp_path, local=stdio(timeout=0.05, connectTimeout=5))
    async with MCP(path, tmp_path, tmp_path, quiet) as mcp:
        assert mcp.statuses["local"]["state"] == "connected", mcp.statuses
        result = await mcp.execute("mcp__local__slow", {"seconds": 2})
        assert "TimeoutError" in result["error"]


def test_mcp_path_precedence_and_fresh_files(tmp_path, monkeypatch):
    root = tmp_path / "settings"
    args = parser().parse_args(["--config", str(root / "config.json"), "--state-dir", str(tmp_path / "state")])
    config = Config.load(args)
    assert config.mcp_config == root / "mcp.json"
    assert json.loads(config.mcp_config.read_text()) == {"mcpServers": {}}
    assert "mcp_servers" not in json.loads(config.config_path.read_text())
    other = tmp_path / "other.json"
    other.write_text('{"mcpServers": {}}')
    monkeypatch.setenv("LOGICIAN_MCP_CONFIG", str(other))
    assert Config.load(args).mcp_config == other
    args.mcp_config = str(config.mcp_config)
    assert Config.load(args).mcp_config == config.mcp_config
