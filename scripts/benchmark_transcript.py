"""Measure grouped command updates and one final collapsed render, without terminal I/O."""

from pathlib import Path
from statistics import median
from tempfile import TemporaryDirectory
from time import perf_counter

from prompt_toolkit.input import create_pipe_input
from prompt_toolkit.output import DummyOutput
from rich.text import Text

from logician.composer import TerminalScreen


def measure(screen, count):
    screen.clear()
    text = Text("test")
    start = perf_counter()
    for index in range(count):
        screen.begin_command(text, str(index))
        screen.finish_command({"exit_code": 0}, text, text, str(index))
    transcript = screen.transcript
    elapsed = perf_counter() - start
    assert f"Ran {count} tools" in transcript
    return elapsed


def main():
    with TemporaryDirectory() as directory, create_pipe_input() as pipe:
        screen = TerminalScreen(Path(directory), list, {}, print, lambda: False, lambda: None,
                                terminal_input=pipe, terminal_output=DummyOutput())
        for count in (100, 500):
            seconds = median(measure(screen, count) for _ in range(7))
            print(f"{count} commands in {seconds * 1000:.1f} ms (median of 7 runs)")


if __name__ == "__main__":
    main()
