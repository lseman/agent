from logician.cli import parser
from logician.config import Config


def test_default_llama_cpp_connection(tmp_path, monkeypatch):
    monkeypatch.delenv("LOGICIAN_MODEL", raising=False)
    monkeypatch.delenv("OPENAI_BASE_URL", raising=False)
    config = Config.load(parser().parse_args(["--workspace", str(tmp_path)]))
    assert config.base_url == "http://100.102.123.74:8080/v1"
    assert config.model == "unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M"


def test_connection_overrides(tmp_path, monkeypatch):
    monkeypatch.setenv("LOGICIAN_MODEL", "environment-model")
    monkeypatch.setenv("OPENAI_BASE_URL", "http://environment:8080/v1")
    args = parser().parse_args(["--workspace", str(tmp_path)])
    config = Config.load(args)
    assert config.model == "environment-model"
    assert config.base_url == "http://environment:8080/v1"
    args.model = "cli-model"
    args.base_url = "http://cli:8080/v1"
    config = Config.load(args)
    assert config.model == "cli-model"
    assert config.base_url == "http://cli:8080/v1"


def test_default_data_directory_preserves_python_sessions_after_command_rename(tmp_path, monkeypatch):
    from logician.mcp_cli import parser as mcp_parser

    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path))
    monkeypatch.delenv("LOGICIAN_STATE_DIR", raising=False)
    expected = str(tmp_path / "logician-python")
    assert parser().parse_args([]).state_dir == expected
    assert mcp_parser().parse_args(["list"]).state_dir == expected


def test_settings_persist_and_overrides_do_not_rewrite_file(tmp_path, monkeypatch):
    import json

    from logician.config import Settings

    settings = Settings(tmp_path / "config.json")
    settings.update({"model": "saved", "base_url": "http://saved/v1", "theme": "light",
                     "max_turns": 7, "bash_timeout_s": 25, "checkpoints": False,
                     "reasoning_effort": "low", "show_thinking": False})
    args = parser().parse_args(["--state-dir", str(tmp_path), "--workspace", str(tmp_path)])
    config = Config.load(args)
    assert (config.model, config.theme, config.max_turns) == ("saved", "light", 7)
    assert config.bash_timeout_s == 25 and not config.checkpoints and not config.show_thinking
    monkeypatch.setenv("LOGICIAN_MODEL", "environment")
    assert Config.load(args).model == "environment"
    args.model = "cli"
    assert Config.load(args).model == "cli"
    assert json.loads(settings.path.read_text())["model"] == "saved"
    assert settings.path.stat().st_mode & 0o777 == 0o600
    args = parser().parse_args(["--state-dir", str(tmp_path), "--checkpoints", "--theme", "dark"])
    assert Config.load(args).checkpoints
    assert Config.load(args).theme == "dark"


def test_invalid_config_has_location_and_is_not_overwritten(tmp_path):
    import pytest

    from logician.config import Settings

    path = tmp_path / "config.json"
    text = '{\n "model": broken\n}'
    path.write_text(text)
    with pytest.raises(ValueError, match=r"config.json:2:"):
        Config.load(parser().parse_args(["--state-dir", str(tmp_path)]))
    with pytest.raises(ValueError):
        Settings(path).update({"theme": "light"})
    assert path.read_text() == text


def test_settings_reject_bad_types_and_merge_independent_updates(tmp_path):
    import pytest

    from logician.config import Settings

    settings = Settings(tmp_path / "config.json")
    settings.update({"model": "kept"})
    other = Settings(settings.path)
    other.update({"theme": "light"})
    settings.update({"reasoning_effort": "high"})
    assert settings.read() == {"model": "kept", "theme": "light", "reasoning_effort": "high"}
    for data in ({"theme": "unknown"}, {"max_turns": None}, {"max_turns": True},
                 {"checkpoints": "false"}, {"api_key": "secret"}, {"mcp_servers": []}):
        with pytest.raises(ValueError):
            settings.update(data)
    assert settings.read()["model"] == "kept"


def test_custom_config_and_key_environment(tmp_path, monkeypatch):
    from logician.config import Settings

    path = tmp_path / "custom.json"
    Settings(path).update({"model": "custom", "api_key_env": "MY_TEST_KEY"})
    monkeypatch.setenv("MY_TEST_KEY", "example-secret")
    config = Config.load(parser().parse_args(["--state-dir", str(tmp_path), "--config", str(path)]))
    assert config.model == "custom" and config.api_key == "example-secret"
    assert "example-secret" not in path.read_text()


def test_xdg_config_directory_is_independent_of_session_directory(tmp_path, monkeypatch):
    from logician.config import Settings

    root = tmp_path / "settings"
    monkeypatch.setenv("XDG_CONFIG_HOME", str(root))
    path = root / "logician/config.json"
    Settings(path).update({"theme": "light"})
    args = parser().parse_args(["--state-dir", str(tmp_path / "sessions")])
    config = Config.load(args)
    assert config.config_path == path
    assert config.theme == "light"
    assert config.state_dir == tmp_path / "sessions"
    assert not (config.state_dir / "config.json").exists()


def test_default_config_uses_dot_config_and_migrates_without_overwriting(tmp_path, monkeypatch):
    from logician.config import Settings

    monkeypatch.delenv("XDG_CONFIG_HOME", raising=False)
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    state = tmp_path / "state"
    old = Settings(state / "config.json")
    old.update({"model": "migrated", "theme": "light"})
    config = Config.load(parser().parse_args(["--state-dir", str(state)]))
    assert config.config_path == tmp_path / "home/.config/logician/config.json"
    assert config.model == "migrated"
    assert old.path.is_file()
    Settings(config.config_path).update({"model": "new"})
    old.update({"model": "old"})
    assert Config.load(parser().parse_args(["--state-dir", str(state)])).model == "new"


def test_trace_settings_are_opt_in_and_limits_are_validated(tmp_path):
    import pytest

    from logician.config import Settings

    args = parser().parse_args(['--state-dir', str(tmp_path), '--workspace', str(tmp_path)])
    assert not Config.load(args).trace_requests
    settings = Settings(Config.load(args).config_path)
    settings.update({'trace_requests': True, 'trace_max_bytes': 65536})
    config = Config.load(args)
    assert config.trace_requests and config.trace_max_bytes == 65536
    for bad in ({'trace_requests': 'true'}, {'trace_max_bytes': True}, {'trace_max_bytes': 1024},
                {'trace_max_bytes': 2 ** 31}):
        with pytest.raises(ValueError):
            settings.update(bad)


def test_legroom_flags_override_saved_setting_without_rewriting_it(tmp_path):
    import pytest

    from logician.config import Settings

    arguments = ["--workspace", str(tmp_path), "--state-dir", str(tmp_path)]
    initial = Config.load(parser().parse_args(arguments))
    assert initial.legroom is False
    settings = Settings(initial.config_path)
    settings.update({"legroom": True})
    assert Config.load(parser().parse_args(arguments)).legroom is True
    assert Config.load(parser().parse_args([*arguments, "--no-legroom"])).legroom is False
    assert settings.read()["legroom"] is True
    settings.update({"legroom": False})
    assert Config.load(parser().parse_args([*arguments, "--legroom"])).legroom is True
    for invalid in ("true", 1, None):
        with pytest.raises(ValueError, match="legroom must be a boolean"):
            settings.update({"legroom": invalid})


def test_legroom_checkout_path_resolves_from_config_directory(tmp_path, monkeypatch):
    import pytest

    from logician.config import Settings

    directory = tmp_path / "settings"
    settings = Settings(directory / "config.json")
    settings.update({"legroom_path": "../checkout"})
    arguments = ["--config", str(settings.path), "--workspace", str(tmp_path),
                 "--state-dir", str(tmp_path / "state")]
    config = Config.load(parser().parse_args(arguments))
    assert config.legroom_path == tmp_path / "checkout"
    assert settings.read()["legroom_path"] == "../checkout"
    monkeypatch.setenv("HOME", str(tmp_path))
    settings.update({"legroom_path": "~/legroom"})
    assert Config.load(parser().parse_args(arguments)).legroom_path == tmp_path / "legroom"
    settings.update({"legroom_path": None})
    assert Config.load(parser().parse_args(arguments)).legroom_path is None
    for invalid in ("", "  ", 1, False, [], "bad\0path"):
        with pytest.raises(ValueError, match="legroom_path"):
            settings.update({"legroom_path": invalid})
