"""Load a configured Legroom checkout without changing the import search path."""

import importlib.util
import sys
from pathlib import Path


def load_checkout(path):
    root = Path(path).expanduser().resolve()
    candidates = (root / "legroom" / "__init__.py", root / "src" / "legroom" / "__init__.py")
    entry = next((candidate for candidate in candidates if candidate.is_file()), None)
    if entry is None:
        raise ValueError(f"legroom_path must point to a Legroom checkout: {root}")
    existing = sys.modules.get("legroom")
    if existing is not None:
        source = getattr(existing, "__file__", None)
        if source and Path(source).resolve() == entry:
            return existing
        raise ValueError("A different Legroom package is already loaded; restart Logician to use legroom_path")

    spec = importlib.util.spec_from_file_location("legroom", entry)
    if spec is None or spec.loader is None:
        raise ValueError(f"Cannot load Legroom from legroom_path: {root}")
    module = importlib.util.module_from_spec(spec)
    previous = set(sys.modules)
    sys.modules["legroom"] = module
    try:
        spec.loader.exec_module(module)
    except BaseException:
        # A failed import must not leave a partial package cached for retries.
        for name in set(sys.modules) - previous:
            if name == "legroom" or name.startswith("legroom."):
                del sys.modules[name]
        raise
    return module


def load(legroom_path=None):
    """Return (compress, CompressConfig) from the installed package or a checkout."""
    if legroom_path is None:
        import legroom as package
    else:
        package = load_checkout(legroom_path)
    try:
        return package.compress, package.CompressConfig
    except AttributeError as error:
        raise ValueError(f"Legroom package is missing compress or CompressConfig ({error})") from error
