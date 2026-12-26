from logician.draft_text import DraftPastes, toggle_queue


def test_queue_toggle_preserves_cursor_and_ignores_commands():
    assert toggle_queue("abc", 2) == ("/queue abc", 9)
    assert toggle_queue("/queue abc", 9) == ("abc", 2)
    assert toggle_queue("/queue abc", 3) == ("abc", 0)
    assert toggle_queue("  /queue abc", 10) == ("  abc", 3)
    assert toggle_queue("  /help", 1) is None
    assert toggle_queue("!ls", 2) is None


def test_only_expand_markers_in_original_draft():
    pastes = DraftPastes()
    literal = "[Paste 2: 1 lines, 1001 chars]" + "a" * 1000
    first = pastes.collapse(literal)
    second = pastes.collapse("b" * 1001)
    assert pastes.expand(first + second) == literal + "b" * 1001
    pastes.clear()
    assert pastes.collapse(literal) != first
    assert pastes.expand(first) == first


def test_paste_thresholds():
    pastes = DraftPastes()
    assert pastes.collapse("a" * 1000) == "a" * 1000
    assert pastes.collapse("\n" * 9) == "\n" * 9
    assert pastes.collapse("\n" * 10).startswith("[Paste 1:")
