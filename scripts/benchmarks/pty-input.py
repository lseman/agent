import argparse
import fcntl
import hashlib
import json
import math
import os
import platform
import pty
import select
import shutil
import signal
import struct
import subprocess
import tempfile
import termios
import time
from pathlib import Path

parser = argparse.ArgumentParser(
    description="Measure real PTY input-to-render-write acknowledgement latency"
)
parser.add_argument(
    "--output",
    type=Path,
    help="Artifact directory (defaults to a new temporary directory)",
)
args = parser.parse_args()
repo = Path(__file__).resolve().parents[2]
probe = Path(__file__).with_name("pty-input-probe.ts")
output_dir = (
    args.output or Path(tempfile.mkdtemp(prefix="logician-pty-input-"))
).resolve()
output_dir.mkdir(parents=True, exist_ok=True)
bun = shutil.which("bun")
if not bun:
    raise RuntimeError("Bun executable not found on PATH")


def fingerprint_sources():
    helper = repo / "packages/logician/src/__tests__/support/soak-provenance.ts"
    program = (
        "import { fingerprintSources } from " + json.dumps(str(helper)) + ";"
        "console.log(JSON.stringify(await fingerprintSources("
        + json.dumps(str(repo))
        + ")));"
    )
    return json.loads(
        subprocess.check_output([bun, "-e", program], cwd=repo, text=True)
    )


source_before = fingerprint_sources()
(output_dir / "source-manifest.json").write_text(
    json.dumps(source_before, indent=2) + "\n"
)


def measure_case(turns):
    pid, master = pty.fork()
    if pid == 0:
        os.chdir(repo)
        os.execvpe(
            bun,
            [bun, str(probe), str(turns)],
            {**os.environ, "TERM": "xterm-256color", "HOME": str(output_dir / "home")},
        )
    fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))
    pending = bytearray()
    trace = bytearray()

    def marker(sequence):
        expected = f"\x1b]777;resource-probe;{sequence}\x07".encode()
        deadline = time.monotonic() + 15
        while expected not in pending:
            if time.monotonic() > deadline:
                raise RuntimeError(
                    f"No render acknowledgement at {turns} turns, sequence {sequence}: {pending[-500:]!r}"
                )
            ready, _, _ = select.select([master], [], [], 0.1)
            if ready:
                data = os.read(master, 65536)
                if not data:
                    raise RuntimeError("TUI exited before acknowledgement")
                pending.extend(data)
                trace.extend(data)
                if len(trace) > 16 * 1024 * 1024:
                    raise RuntimeError("PTY trace exceeded 16 MiB")
        end = pending.index(expected) + len(expected)
        del pending[:end]
        return time.perf_counter_ns()

    try:
        marker(0)
        samples = []
        for sequence in range(1, 121):
            time.sleep(0.020)
            started = time.perf_counter_ns()
            os.write(master, b"a" if sequence % 2 else b"\x7f")
            finished = marker(sequence)
            if sequence > 20:
                samples.append((finished - started) / 1e6)
        assert b"TUI Render Crash" not in trace
        ordered = sorted(samples)

        def percentile(p):
            return ordered[min(len(ordered) - 1, math.ceil(p * len(ordered)) - 1)]

        return {
            "turns": turns,
            "approximateContentCharacters": turns
            * 4
            * 35
            * len("Inspect the function and validate its output. "),
            "samples": len(samples),
            "p50Ms": percentile(0.5),
            "p95Ms": percentile(0.95),
            "p99Ms": percentile(0.99),
            "maxMs": max(samples),
            "rawMs": samples,
        }
    finally:
        (output_dir / f"pty-{turns}.raw").write_bytes(trace)
        try:
            os.kill(pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        deadline = time.monotonic() + 2
        while os.waitpid(pid, os.WNOHANG) == (0, 0):
            if time.monotonic() >= deadline:
                os.kill(pid, signal.SIGKILL)
                os.waitpid(pid, 0)
                break
            time.sleep(0.01)
        os.close(master)


cases = [measure_case(turns) for turns in [0, 600, 2500]]
source_after = fingerprint_sources()
if source_before["sha256"] != source_after["sha256"]:
    raise RuntimeError("Workspace sources changed during PTY benchmark")
provenance = {
    "bun": subprocess.check_output([bun, "--version"], text=True).strip(),
    "platform": platform.platform(),
    "python": platform.python_version(),
    "probeSha256": hashlib.sha256(probe.read_bytes()).hexdigest(),
    "driverSha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
    "source": {
        "sha256": source_before["sha256"],
        "files": len(source_before["files"]),
        "unchangedAtEnd": True,
        "manifest": "source-manifest.json",
    },
}
report = {
    "provenance": provenance,
    "kind": "real-pty-input-to-render-write-ack",
    "dimensions": {"columns": 120, "rows": 40},
    "warmupPerCase": 20,
    "arrivalSpacingMs": 20,
    "scope": "Real TUI stdin, InputBar, render scheduling, layout, frame commit and PTY receipt after a render-end marker; synthetic transcript; excludes terminal-emulator painting",
    "cases": cases,
}
(output_dir / "pty-input-report.json").write_text(json.dumps(report, indent=2) + "\n")
print(
    json.dumps(
        {
            "report": str(output_dir / "pty-input-report.json"),
            "cases": [{k: v for k, v in row.items() if k != "rawMs"} for row in cases],
        },
        indent=2,
    )
)
