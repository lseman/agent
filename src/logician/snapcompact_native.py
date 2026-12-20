"""Build and call the optional, pinned Rust SnapCompact rasterizer."""

import argparse
import hashlib
import json
import os
import shutil
import subprocess
from pathlib import Path

SOURCE = Path(__file__).with_name("_snapcompact_native")
PROTOCOL = 1


def fingerprint():
    digest = hashlib.sha256()
    for path in sorted(SOURCE.rglob("*")):
        if path.is_file() and "target" not in path.parts:
            digest.update(str(path.relative_to(SOURCE)).encode())
            digest.update(path.read_bytes())
    return digest.hexdigest()[:16]


def build_directory(state_dir):
    return Path(state_dir) / "native" / "snapcompact" / fingerprint()


def binary(state_dir):
    selected = os.getenv("LOGICIAN_SNAPCOMPACT_NATIVE")
    if selected:
        path = Path(selected).expanduser()
        if not path.is_file():
            raise ValueError("LOGICIAN_SNAPCOMPACT_NATIVE does not name a renderer binary")
        return path
    candidates = [build_directory(state_dir) / "release" / "logician-snapcompact",
                  Path(__file__).resolve().parents[2] / "build/snapcompact-native/release/logician-snapcompact"]
    for path in candidates:
        if path.is_file():
            return path
    raise ValueError("SnapCompact renderer is not built; run `logician snapcompact build` (requires Rust/Cargo)")


def build(state_dir):
    cargo = shutil.which("cargo")
    if not cargo:
        raise ValueError("Building SnapCompact requires Rust/Cargo; text summarization remains available")
    target = build_directory(state_dir)
    subprocess.run([cargo, "build", "--release", "--locked", "--manifest-path", str(SOURCE / "Cargo.toml"),
                    "--target-dir", str(target)], check=True)
    return target / "release" / "logician-snapcompact"


def render(text, shape, state_dir, max_frames):
    request = {"text": text, "size": shape["frame_size"], "cell_width": shape["cell_width"],
               "cell_height": shape["cell_height"], "wide_cells": shape["wide_cells"],
               "max_frames": max_frames}
    try:
        result = subprocess.run([str(binary(state_dir))], input=json.dumps(request, ensure_ascii=False),
                                capture_output=True, text=True, timeout=60, check=False)
    except subprocess.TimeoutExpired as error:
        raise RuntimeError("SnapCompact native rendering timed out; context was preserved") from error
    if result.returncode:
        raise ValueError("SnapCompact: " + result.stderr.strip()[:500])
    try:
        response = json.loads(result.stdout)
        if (not isinstance(response, dict) or not isinstance(response.get("frames"), list)
                or len(response["frames"]) > max_frames or not isinstance(response.get("text"), str)
                or any(not isinstance(frame, str) for frame in response["frames"])
                or not 0 <= response.get("fallback_ratio", -1) <= .05):
            raise ValueError("Invalid native renderer response")
    except (ValueError, TypeError) as error:
        raise ValueError("SnapCompact native renderer returned an invalid response") from error
    return response


def main(argv=None, *, default_state_dir=None):
    parser = argparse.ArgumentParser(description="Build the optional native SnapCompact renderer")
    parser.add_argument("action", choices=["build", "path"])
    parser.add_argument("--state-dir", type=Path,
                        default=Path(os.getenv("LOGICIAN_STATE_DIR") or default_state_dir or
                                     Path.home() / ".local/share/logician-python"))
    args = parser.parse_args(argv)
    try:
        print(build(args.state_dir) if args.action == "build" else binary(args.state_dir))
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
