"""Measure repeated history indexing with saved diffs, including ANSI processing."""

from pathlib import Path
from statistics import median
from tempfile import TemporaryDirectory
from time import perf_counter

from prompt_toolkit.input import create_pipe_input
from prompt_toolkit.output import DummyOutput
from rich.text import Text

from logician.composer import TerminalScreen


def main():
    with TemporaryDirectory() as folder, create_pipe_input() as pipe:
        root = Path(folder)
        screen = TerminalScreen(root, list, {}, print, lambda: False, lambda: None,
                                terminal_input=pipe, terminal_output=DummyOutput())
        for i in range(12):
            path = root / f"{i}.diff"
            path.write_text("@@ -0,0 +1,250 @@\n" + "".join(f"+file {i} line {n}\n" for n in range(250)))
            change = {"kind": "added", "path": f"{i}.py", "diff_path": str(path), "added": 250, "removed": 0}
            screen.begin_command(Text("edit"), str(i))
            screen.finish_command({"file_changes": [change]}, Text("done"), Text("done"), str(i))
        samples = []
        for _ in range(8):
            start = perf_counter()
            screen._index_history()
            samples.append((perf_counter() - start) * 1000)
        assert "file 11 line 7" in screen._history_text
        print(f"First render {samples[0]:.1f} ms, median repeat {median(samples[1:]):.1f} ms")


if __name__ == "__main__":
    main()
