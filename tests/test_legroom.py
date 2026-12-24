"""Checkout loading must override installed packages without leaking import state."""

import sys
from types import ModuleType

import pytest

from logician.legroom import load, load_checkout
from logician.provider import Provider


@pytest.fixture
def checkout(tmp_path, monkeypatch):
    previous = {name: module for name, module in sys.modules.items()
                if name == "legroom" or name.startswith("legroom.")}
    for name in previous:
        monkeypatch.delitem(sys.modules, name)
    yield tmp_path
    for name in list(sys.modules):
        if name == "legroom" or name.startswith("legroom."):
            sys.modules.pop(name)


def package(root, layout=""):
    directory = root / layout / "legroom"
    directory.mkdir(parents=True)
    (directory / "__init__.py").write_text("from .compression import CompressConfig, compress\n")
    (directory / "compression.py").write_text(
        "class CompressConfig:\n"
        "    def __init__(self, **kwargs): self.options = kwargs\n"
        "def compress(*args): return 'checkout'\n"
    )
    return directory


@pytest.mark.parametrize("layout", ["", "src"])
async def test_provider_uses_checkout_and_preserves_toggle_path(checkout, layout):
    from types import SimpleNamespace

    directory = package(checkout, layout)
    search_path = list(sys.path)
    provider = Provider(SimpleNamespace(base_url="http://local/v1", api_key="", model="test",
                                       legroom=True, legroom_path=checkout))
    try:
        assert provider._legroom[0]() == "checkout"
        assert provider._legroom[1].options == {
            "ccr_enabled": False, "read_lifecycle_enabled": False, "strict": True,
        }
        assert sys.modules["legroom"].__file__ == str(directory / "__init__.py")
        provider.set_legroom(False)
        assert provider._legroom is None
        provider.set_legroom(True)
        assert provider._legroom[0]() == "checkout"
        assert sys.path == search_path
    finally:
        await provider.close()


def test_invalid_checkout_does_not_fall_back_to_installed_package(checkout):
    with pytest.raises(ValueError, match="legroom_path.*checkout"):
        load_checkout(checkout)


def test_different_loaded_package_requires_restart(checkout, monkeypatch):
    package(checkout)
    installed = ModuleType("legroom")
    installed.__file__ = str(checkout / "installed" / "legroom" / "__init__.py")
    monkeypatch.setitem(sys.modules, "legroom", installed)
    with pytest.raises(ValueError, match="restart Logician"):
        load_checkout(checkout)
    assert sys.modules["legroom"] is installed


def test_failed_import_cleans_package_and_allows_retry(checkout):
    directory = package(checkout)
    (directory / "__init__.py").write_text(
        "from . import compression\nimport missing_legroom_test_dependency\n"
    )
    with pytest.raises(ModuleNotFoundError, match="missing_legroom_test_dependency"):
        load_checkout(checkout)
    assert not any(name == "legroom" or name.startswith("legroom.") for name in sys.modules)
    (directory / "__init__.py").write_text("from .compression import compress\n")
    assert load_checkout(checkout).compress() == "checkout"


async def test_disabled_compression_does_not_load_invalid_checkout(checkout):
    from types import SimpleNamespace

    provider = Provider(SimpleNamespace(base_url="http://local/v1", api_key="", model="test",
                                       legroom=False, legroom_path=checkout / "missing"))
    try:
        assert provider._legroom is None
        assert "legroom" not in sys.modules
        with pytest.raises(ValueError, match="legroom_path"):
            provider.set_legroom(True)
        assert provider._legroom is None
    finally:
        await provider.close()


def test_load_returns_checkout_callables(checkout):
    package(checkout)
    compress, config_class = load(checkout)
    assert compress() == "checkout"
    assert config_class().options == {}


async def test_provider_reports_source_for_checkout_and_installed_package(checkout, monkeypatch):
    from types import ModuleType, SimpleNamespace

    package(checkout)
    provider = Provider(SimpleNamespace(base_url="http://local/v1", api_key="", model="test",
                                        legroom=True, legroom_path=checkout))
    try:
        assert provider.legroom_source == str(checkout)
    finally:
        await provider.close()

    installed = ModuleType("legroom")
    installed.compress = lambda *args: "installed"
    installed.CompressConfig = lambda **kwargs: None
    monkeypatch.setitem(sys.modules, "legroom", installed)
    provider = Provider(SimpleNamespace(base_url="http://local/v1", api_key="", model="test",
                                        legroom=True, legroom_path=None))
    try:
        assert provider.legroom_source == "installed package"
    finally:
        await provider.close()


async def test_invalid_checkout_path_reports_actionable_hint(checkout):
    from types import SimpleNamespace

    with pytest.raises(ValueError, match="use --no-legroom"):
        Provider(SimpleNamespace(base_url="http://local/v1", api_key="", model="test",
                                 legroom=True, legroom_path=checkout / "missing"))
