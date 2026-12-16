"""Clipboard images and external draft editing, without shell interpolation."""

import asyncio
import os
import shlex
import shutil
import subprocess
import tempfile
from pathlib import Path

from prompt_toolkit.application import run_in_terminal

from .images import MAX_SOURCE_BYTES


async def edit_draft(text):
    editor = shlex.split(os.getenv("VISUAL") or os.getenv("EDITOR") or "vi")
    if not editor or not shutil.which(editor[0]):
        raise ValueError("Set EDITOR to an installed editor")
    with tempfile.TemporaryDirectory(prefix="logician-draft-") as directory:
        path = Path(directory) / "message.md"
        path.write_text(text)
        args = [*editor, *(["--wait"] if Path(editor[0]).name in {"code", "codium"} else []), str(path)]
        result = await run_in_terminal(lambda: subprocess.run(args, check=False), in_executor=True)
        if result.returncode:
            raise ValueError(f"Editor exited with status {result.returncode}; draft preserved")
        if path.stat().st_size > 4_000_000:
            raise ValueError("Edited draft exceeds 4 MB; original draft preserved")
        return path.read_text()


async def clipboard_image(store):
    candidates = []
    if os.getenv("WAYLAND_DISPLAY"):
        candidates.append(["wl-paste", "--no-newline", "--type", "image/png"])
    if os.getenv("DISPLAY"):
        candidates.append(["xclip", "-selection", "clipboard", "-t", "image/png", "-o"])
    command = next((args for args in candidates if shutil.which(args[0])), None)
    if command is None:
        raise ValueError("Image paste needs wl-paste (Wayland) or xclip (X11); you can also drop an image path")
    process = await asyncio.create_subprocess_exec(
        *command, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
    )
    try:
        async with asyncio.timeout(3):
            data = bytearray()
            while chunk := await process.stdout.read(65536):
                data.extend(chunk)
                if len(data) > MAX_SOURCE_BYTES:
                    raise ValueError("Clipboard image exceeds 16 MiB")
            await process.wait()
        if process.returncode or not data:
            raise ValueError("No PNG image found in the clipboard")
        return store.add_bytes(bytes(data), name="Clipboard image")
    except TimeoutError as error:
        raise ValueError("Clipboard image request timed out") from error
    finally:
        if process.returncode is None:
            process.kill()
        await process.wait()
