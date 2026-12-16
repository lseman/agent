"""Keep developer settings and credentials out of application tests."""

import pytest


@pytest.fixture(autouse=True)
def isolated_app_settings(tmp_path, monkeypatch):
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "config"))
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / "data"))
    for name in ("LOGICIAN_CONFIG", "LOGICIAN_MODEL", "LOGICIAN_STATE_DIR", "LOGICIAN_MCP_CONFIG",
                 "LOGICIAN_WORKSPACE", "OPENAI_BASE_URL", "OPENAI_API_KEY"):
        monkeypatch.delenv(name, raising=False)
