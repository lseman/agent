import pytest

from logician.control import StreamCleaner, clean, clean_styled
from logician.ui import Display

HOSTILE = "a\x1b[2Jb\x1b]52;c;ZXZpbA==\x07c\x1b]0;title\x1b\\d\x9b2Je\x07\x1bcf\x1b[31mg\x1b[0m"


def test_clean_keeps_text_and_nested_values():
    assert clean(HOSTILE) == "abcdefg"
    assert clean("café\t日本\nnext [31m") == "café\t日本\nnext [31m"
    assert clean({"output": HOSTILE, "exit_code": 0, "items": [HOSTILE]}) == {
        "output": "abcdefg", "exit_code": 0, "items": ["abcdefg"]}


def test_clean_styled_keeps_only_colors_and_links():
    link = "\x1b]8;id=1;https://example.com\x1b\\link\x1b]8;;\x1b\\"
    assert clean_styled(HOSTILE + link) == "abcdef\x1b[31mg\x1b[0m" + link


@pytest.mark.parametrize("size", [1, 2, 3, 7])
def test_stream_removes_sequences_split_across_chunks(size):
    stream = StreamCleaner()
    parts = [stream.feed(HOSTILE[i:i + size]) for i in range(0, len(HOSTILE), size)]
    assert "".join(parts) + stream.flush() == "abcdefg"


def test_unfinished_sequence_does_not_hide_the_stream():
    stream = StreamCleaner()
    assert stream.feed("start \x1b]never ends") == "start "
    assert "tail" in stream.feed("x" * 5000 + "tail")
    assert stream.feed("more\x1b]rest") + stream.flush() == "more]rest"


def test_headless_output_has_no_control_sequences(capsys):
    display = Display()
    display.emit("reasoning", text=HOSTILE)
    display.emit("text", text="answer \x1b]52;c;ZXZp")
    display.emit("text", text="bA==\x07done")
    display.emit("tool_start", call_id="c", name="bash", arguments='{"command": "\x1b[2Jls"}')
    display.emit("shell_output", text="out \x1b[")
    display.emit("shell_output", text="2Jput\n")
    display.emit("tool_result", call_id="c", result={"error": "bad \x1b]0;t\x07file"})
    display.emit("error", message="failed \x9b2J")
    display.emit("text", text="tail\x1b]kept")
    display.emit("done", turns=1, session_id="test")
    captured = capsys.readouterr()
    assert captured.out == "answer donetail]kept\n"
    assert "out put" in captured.err and "bad file" in captured.err
    assert not set(captured.out + captured.err) & {"\x1b", "\x07", "\x9b"}
