"""The shell MCP entry point works without credentials or model requests."""

import json
import os
import subprocess
import sys
from pathlib import Path

FIXTURE = Path(__file__).parent / "fixtures" / "mcp_server.py"


def invoke(tmp_path, *args, env=None):
    return subprocess.run([
        sys.executable, "-m", "logician", "mcp", "--state-dir", str(tmp_path),
        "--workspace", str(tmp_path), *args,
    ], env={**os.environ, **(env or {})}, capture_output=True, text=True, timeout=10, check=False)


def config(tmp_path):
    (tmp_path / "mcp.json").write_text(json.dumps({"mcpServers": {
        "math": {"command": sys.executable, "args": [str(FIXTURE)]},
        "broken": {"command": "/nonexistent/logician-mcp"},
        "off": {"disabled": True},
    }}))


def test_list_does_not_connect_and_selected_server_is_isolated(tmp_path):
    config(tmp_path)
    listed = invoke(tmp_path, "list")
    assert listed.returncode == 0, listed.stderr
    assert {server["name"] for server in json.loads(listed.stdout)} == {"math", "broken", "off"}
    assert not (tmp_path / "mcp-logs").exists()
    tools = invoke(tmp_path, "tools", "math")
    assert tools.returncode == 0, tools.stderr
    assert "add" in {tool["name"] for tool in json.loads(tools.stdout)}
    schema = invoke(tmp_path, "tools", "math", "add")
    assert schema.returncode == 0, schema.stderr
    assert "a" in json.loads(schema.stdout)["inputSchema"]["properties"]
    called = invoke(tmp_path, "call", "math", "add", '{"a":4,"b":5}')
    assert called.returncode == 0, called.stderr
    receipt = json.loads(called.stdout)
    assert receipt["structured_content"]["sum"] == 9
    assert receipt["structured_content"]["cwd"] == str(tmp_path)
    assert not (tmp_path / "mcp-logs" / "broken.log").exists()


def test_failures_return_nonzero_without_tracebacks(tmp_path):
    config(tmp_path)
    for args in [("tools", "missing"), ("tools", "off"), ("tools", "broken"),
                 ("tools", "math", "missing"), ("call", "math", "add", "[]"),
                 ("call", "math", "add", "bad-json")]:
        result = invoke(tmp_path, *args)
        assert result.returncode == 1, result.stdout + result.stderr
        assert json.loads(result.stderr)["error"]
        assert "Traceback" not in result.stderr
    failed = invoke(tmp_path, "call", "math", "fail", "{}")
    assert failed.returncode == 1
    assert json.loads(failed.stdout)["is_error"]


def test_image_result_is_stored_with_a_shell_readable_path(tmp_path):
    config(tmp_path)
    result = invoke(tmp_path, "call", "math", "screenshot", "{}")
    assert result.returncode == 0, result.stderr
    receipt = json.loads(result.stdout)
    image = receipt["images"][0]
    assert image["width"] == 16
    assert Path(image["path"]).is_file()
    assert "base64" not in result.stdout


def test_inherited_config_paths_survive_changing_shell_directory(tmp_path):
    config(tmp_path)
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    result = subprocess.run([sys.executable, "-m", "logician", "mcp", "list"], cwd=elsewhere,
                            env={**os.environ, "LOGICIAN_MCP_CONFIG": str(tmp_path / "mcp.json"),
                                 "LOGICIAN_WORKSPACE": str(tmp_path), "LOGICIAN_STATE_DIR": str(tmp_path)},
                            capture_output=True, text=True, timeout=5, check=False)
    assert result.returncode == 0, result.stderr
    assert len(json.loads(result.stdout)) == 3


async def test_shell_timeout_cleans_up_an_unresponsive_stdio_server(tmp_path):
    import asyncio
    import shlex
    import signal

    import pytest

    from logician.shell import Shell

    pid_file = tmp_path / "server.pid"
    code = ("import os,time; from pathlib import Path; "
            f"Path({str(pid_file)!r}).write_text(str(os.getpid())); time.sleep(30)")
    (tmp_path / "mcp.json").write_text(json.dumps({"mcpServers": {
        "waiting": {"command": sys.executable, "args": ["-c", code]},
    }}))
    shell = Shell(tmp_path, lambda *_args, **_data: None)
    command = shlex.join([sys.executable, "-m", "logician", "mcp", "--state-dir", str(tmp_path),
                          "tools", "waiting"])
    pid = None
    try:
        result = await asyncio.wait_for(shell.execute({"command": command, "timeout_s": 1}), 8)
        assert result["timed_out"]
        pid = int(pid_file.read_text())
        with pytest.raises(ProcessLookupError):
            os.kill(pid, 0)
    finally:
        await shell.close()
        if pid is not None:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass


def test_shared_config_json_mcp_servers_work_without_legacy_file(tmp_path):
    path = tmp_path / "config.json"
    path.write_text(json.dumps({"model": "saved-model", "theme": "light", "mcp_servers": {
        "math": {"command": sys.executable, "args": [str(FIXTURE)]},
    }}))
    listed = invoke(tmp_path, "list")
    assert listed.returncode == 0, listed.stderr
    assert json.loads(listed.stdout)[0]["name"] == "math"
    called = invoke(tmp_path, "call", "math", "add", '{"a":2,"b":3}')
    assert called.returncode == 0, called.stderr
    assert json.loads(called.stdout)["structured_content"]["sum"] == 5
    assert not (tmp_path / "mcp.json").exists()


def test_add_stdio_and_http_servers_and_remove_without_connecting(tmp_path, monkeypatch):
    monkeypatch.setenv("MCP_LITERAL_TOKEN", "expanded-value")
    added = invoke(tmp_path, "add", "math", "--env", "LOGICIAN_MCP_TEST=${MCP_LITERAL_TOKEN}",
                   "--", sys.executable, str(FIXTURE))
    assert added.returncode == 0, added.stderr
    path = Path(json.loads(added.stdout)["config"])
    assert path.parent.name == "logician" and path.name == "mcp.json"
    assert not (tmp_path / "mcp-logs").exists()
    assert json.loads(path.read_text())["mcpServers"]["math"]["env"]["LOGICIAN_MCP_TEST"] == "${MCP_LITERAL_TOKEN}"
    called = invoke(tmp_path, "call", "math", "add", '{"a":10,"b":20}')
    assert called.returncode == 0, called.stderr
    receipt = json.loads(called.stdout)
    assert receipt["structured_content"]["sum"] == 30
    assert receipt["structured_content"]["env"] == "expanded-value"
    http = invoke(tmp_path, "add", "docs", "--url", "https://example.com/mcp",
                  "--header", "Authorization=Bearer ${MCP_LITERAL_TOKEN}")
    assert http.returncode == 0, http.stderr
    assert "expanded-value" not in http.stdout
    assert json.loads(path.read_text())["mcpServers"]["docs"]["headers"]["Authorization"] == "Bearer ${MCP_LITERAL_TOKEN}"
    removed = invoke(tmp_path, "remove", "docs")
    assert removed.returncode == 0, removed.stderr
    assert "docs" not in json.loads(path.read_text())["mcpServers"]
    assert path.stat().st_mode & 0o777 == 0o600


def test_mutation_preserves_preferences_and_legacy_catalog_and_rejects_invalid_edits(tmp_path, monkeypatch):
    from logician.config import Settings, default_config_path

    config(tmp_path)
    Settings(default_config_path()).update({"model": "keep-model", "theme": "light"})
    result = invoke(tmp_path, "add", "extra", "--url", "https://example.com/mcp")
    assert result.returncode == 0, result.stderr
    path = Path(json.loads(result.stdout)["config"])
    data = json.loads(path.read_text())
    assert Settings(default_config_path()).read() == {"model": "keep-model", "theme": "light"}
    assert set(data) == {"mcpServers"}
    assert set(data["mcpServers"]) == {"extra", "math", "broken", "off"}
    before = path.read_text()
    for arguments in [("add", "extra", "--url", "https://other.example/mcp"),
                      ("remove", "missing"), ("add", "invalid", "--url", "ftp://invalid"),
                      ("add", "empty"), ("add", "bad", "--env", "NO-EQUALS", "--", "python")]:
        failed = invoke(tmp_path, *arguments)
        assert failed.returncode != 0
        assert path.read_text() == before
    replaced = invoke(tmp_path, "add", "extra", "--replace", "--url", "https://other.example/mcp")
    assert replaced.returncode == 0, replaced.stderr
    assert json.loads(path.read_text())["mcpServers"]["extra"]["url"] == "https://other.example/mcp"


def test_explicit_legacy_mcp_config_can_be_edited(tmp_path):
    config(tmp_path)
    path = tmp_path / "mcp.json"
    added = invoke(tmp_path, "--mcp-config", str(path), "add", "extra", "--url", "https://example.com/mcp")
    assert added.returncode == 0, added.stderr
    assert "extra" in json.loads(path.read_text())["mcpServers"]
    removed = invoke(tmp_path, "--mcp-config", str(path), "remove", "extra")
    assert removed.returncode == 0, removed.stderr
    assert "extra" not in json.loads(path.read_text())["mcpServers"]


def test_concurrent_additions_do_not_lose_servers(tmp_path):
    from concurrent.futures import ThreadPoolExecutor

    def add(name):
        result = invoke(tmp_path, "add", name, "--url", "https://example.com/mcp")
        assert result.returncode == 0, result.stderr

    with ThreadPoolExecutor(max_workers=4) as executor:
        list(executor.map(add, ["one", "two", "three", "four"]))
    result = invoke(tmp_path, "list")
    assert {item["name"] for item in json.loads(result.stdout)} == {"one", "two", "three", "four"}


def test_split_existing_catalog_preserves_settings_and_literal_secrets(tmp_path):
    path = tmp_path / "config.json"
    catalog = {"docs": {"url": "https://example.com/mcp", "headers": {"Authorization": "${TOKEN}"}}}
    preferences = {"model": "my-model", "theme": "light", "hooks": {}}
    path.write_text(json.dumps({**preferences, "mcp_servers": catalog}))
    listed = invoke(tmp_path, "--config", str(path), "list")
    assert listed.returncode == 0, listed.stderr
    assert json.loads(listed.stdout)[0]["name"] == "docs"
    assert json.loads(path.read_text()) == preferences
    separate = path.with_name("mcp.json")
    assert json.loads(separate.read_text()) == {"mcpServers": catalog}
    assert separate.stat().st_mode & 0o777 == 0o600
    before = path.read_bytes()
    assert invoke(tmp_path, "--config", str(path), "remove", "docs").returncode == 0
    assert json.loads(separate.read_text()) == {"mcpServers": {}}
    assert path.read_bytes() == before


def test_existing_mcp_file_wins_without_overwriting_either_file(tmp_path):
    path = tmp_path / "config.json"
    path.write_text(json.dumps({"mcp_servers": {"old": {"command": "old"}}}))
    separate = path.with_name("mcp.json")
    separate.write_text('{"mcpServers": {}}')
    before = path.read_bytes(), separate.read_bytes()
    listed = invoke(tmp_path, "--config", str(path), "list")
    assert listed.returncode == 0, listed.stderr
    assert json.loads(listed.stdout) == []
    assert (path.read_bytes(), separate.read_bytes()) == before


def test_invalid_inline_servers_do_not_get_removed(tmp_path):
    path = tmp_path / "config.json"
    path.write_text('{"mcp_servers": {"invalid": {}}}')
    before = path.read_bytes()
    result = invoke(tmp_path, "--config", str(path), "list")
    assert result.returncode != 0
    assert path.read_bytes() == before
    assert not path.with_name("mcp.json").exists()
