"""Streaming must reuse unchanged transcript formatting and release old frames."""

from prompt_toolkit.input import create_pipe_input
from rich.text import Text
from test_terminal import ResizableOutput

from logician.composer import TerminalScreen


def test_streaming_reuses_history_fragments_and_evicts_old_frames(tmp_path, monkeypatch):
    from logician import composer

    with create_pipe_input() as pipe:
        screen = TerminalScreen(tmp_path, list, [], lambda text: None, lambda: False,
                                lambda: None, terminal_input=pipe,
                                terminal_output=ResizableOutput())
        screen.console.print("old history\n" * 1000)
        screen.show_live(Text("first frame"))
        screen._content()
        history_key = next(key for key in screen._fragment_parts_cache if "old history" in key[0])
        fragments = screen._fragment_parts_cache[history_key]
        original = composer.ANSI
        parsed = []

        def tracked(text):
            parsed.append(text)
            return original(text)

        monkeypatch.setattr(composer, "ANSI", tracked)
        screen.show_live(Text("second frame"))
        screen._content()
        assert screen._fragment_parts_cache[history_key] is fragments
        assert len(parsed) == 1
        assert "second frame" in parsed[0]
        assert not any("first frame" in key[0] for key in screen._fragment_parts_cache)
        screen.set_hidden("output", True)
        screen._content()
        assert not any("old history" in key[0] for key in screen._fragment_parts_cache)


def test_viewport_reuses_line_index_and_updates_after_changes(monkeypatch):
    from prompt_toolkit.data_structures import Point

    from logician import composer

    fragments = [("", f"history {index}\n") for index in range(20_000)]
    control = composer.TranscriptControl(lambda: fragments,
                                         get_cursor_position=lambda: Point(0, 19_999))
    original = composer.split_lines
    indexed = []

    def tracked(parts):
        indexed.append(parts)
        return original(parts)

    monkeypatch.setattr(composer, "split_lines", tracked)
    content = control.create_content(80, 24)
    assert content.line_count == 20_001
    assert "".join(part[1] for part in content.get_line(19_999)) == "history 19999"
    # Typing, scrolling, and resizing reuse the index without walking history.
    for width in (80, 40, 120):
        content = control.create_content(width, 24)
        assert "".join(part[1] for part in content.get_line(1)) == "history 1"
    assert len(indexed) == 1
    fragments = [*fragments, ("reverse", "new reply")]
    content = control.create_content(80, 24)
    assert content.get_line(20_000) == [("", ""), ("reverse", "new reply")]
    assert len(indexed) == 2


def test_live_updates_only_index_tail_and_share_unfinished_line(tmp_path, monkeypatch):
    from logician import composer

    with create_pipe_input() as pipe:
        screen = TerminalScreen(tmp_path, list, [], lambda text: None, lambda: False,
                                lambda: None, terminal_input=pipe,
                                terminal_output=ResizableOutput())
        screen.write("history\n" * 5000 + "prefix ")
        control = screen.output.content
        control.create_content(80, 24)
        original = composer.split_lines
        indexed = []

        def tracked(parts):
            indexed.append("".join(part[1] for part in parts))
            return original(parts)

        monkeypatch.setattr(composer, "split_lines", tracked)
        for reply in ("one", "two"):
            screen.show_live(Text(reply))
            content = control.create_content(80, 24)
            assert content.line_count == 5001
            assert "".join(text for _, text in content.get_line(5000)) == "prefix " + reply
        assert indexed == ["one", "two"]
        screen.finish_live(transient=True)
        content = control.create_content(80, 24)
        assert "".join(text for _, text in content.get_line(5000)) == "prefix "


def test_streamed_markdown_parsed_once_per_changed_frame(tmp_path, monkeypatch):
    from logician.ui import Display

    with create_pipe_input() as pipe:
        screen = TerminalScreen(tmp_path, list, [], lambda text: None, lambda: False,
                                lambda: None, terminal_input=pipe,
                                terminal_output=ResizableOutput())
        display = Display(interactive=True)
        display.screen, display.console = screen, screen.console
        original = display._response_view
        parsed = []

        def tracked():
            parsed.append("".join(display._reply))
            return original()

        monkeypatch.setattr(display, "_response_view", tracked)
        display.emit("turn", turn=1)
        for chunk in ("**he", "llo", "**"):
            display.emit("text", text=chunk)
        assert not parsed
        screen._content()
        assert "hello" in screen._rendered
        screen._content()
        assert parsed == ["**hello**"]
        display.emit("text", text=" world")
        screen._content()
        assert parsed == ["**hello**", "**hello** world"]
        display.close()


def test_answer_reuses_reasoning_until_content_or_layout_changes(tmp_path, monkeypatch):
    from logician import display as rendering

    output = ResizableOutput()
    with create_pipe_input() as pipe:
        screen = TerminalScreen(tmp_path, list, [], lambda text: None, lambda: False,
                                lambda: None, terminal_input=pipe, terminal_output=output)
        display = rendering.Display(interactive=True)
        display.screen, display.console = screen, screen.console
        display.emit("turn", turn=1)
        display.emit("reasoning", text="Check **this** first. " * 8)
        original = rendering._reasoning_view
        calls = []

        def tracked(text, *args):
            calls.append(text)
            return original(text, *args)

        monkeypatch.setattr(rendering, "_reasoning_view", tracked)
        for chunk in ("The ", "**answer**", " follows."):
            display.emit("text", text=chunk)
            screen._content()
        assert len(calls) == 1
        output.size = output.size._replace(columns=42)
        screen._content()
        assert len(calls) == 2
        display.emit("reasoning", text="Recheck.")
        screen._content()
        assert len(calls) == 3
        assert screen._rendered == screen._render_live(display._response_view(), 42)
        screen.find("Recheck")
        screen._content()
        assert any("reverse" in style and text == "Recheck" for style, text in screen._live_fragments)
        display.show_thinking = False
        display.emit("text", text=" Done.")
        screen._content()
        assert "Recheck" not in screen._rendered
        assert "Done." in screen._rendered
        display.close()
        assert screen._prefix_cache is None


def test_shell_output_formats_latest_tail_only_when_expanded(tmp_path, monkeypatch):
    from logician import display as rendering

    with create_pipe_input() as pipe:
        screen = TerminalScreen(tmp_path, list, [], lambda text: None, lambda: False,
                                lambda: None, terminal_input=pipe, terminal_output=ResizableOutput())
        display = rendering.Display(interactive=True)
        display.screen, display.console = screen, screen.console
        display.emit("tool_start", name="bash", arguments='{"command": "echo ok"}')
        original = rendering._PendingOutput.__rich__
        calls = []

        def tracked(self):
            calls.append(self.display._output)
            return original(self)

        monkeypatch.setattr(rendering._PendingOutput, "__rich__", tracked)
        for chunk in ("first", " second", " third"):
            display.emit("shell_output", text=chunk)
            screen._content()
        assert not calls
        screen.set_expanded_tools(True)
        screen._content()
        assert calls == ["first second third"]
        assert "first second third" in screen._rendered
        display.close()


def test_equal_labels_keep_independent_click_handlers(tmp_path):
    from types import SimpleNamespace

    from prompt_toolkit.mouse_events import MouseButton, MouseEventType

    with create_pipe_input() as pipe:
        screen = TerminalScreen(tmp_path, list, [], print, lambda: False, lambda: None,
                                terminal_input=pipe, terminal_output=ResizableOutput())
        screen.agent_summary("worker", "first details")
        screen.agent_summary("worker", "second details")
        screen._index_history()
        screen._index_history()
        labels = [part for part in screen._history_fragments if "worker" in part[1]]
        assert len(labels) == 2
        labels[1][2](SimpleNamespace(event_type=MouseEventType.MOUSE_UP, button=MouseButton.LEFT))
        assert "second details" in screen.transcript
        assert "first details" not in screen.transcript
