from logician.transcript import Transcript


def test_completions_match_across_blocks_and_reused_ids():
    history = Transcript()
    history.begin("a", "first", "")
    history.append({"kind": "output", "text": "notice"})
    history.begin("a", "second", "")
    history.begin("b", "third", "")
    assert history.finish("a", {"output": "secret", "exit_code": 0}, "", "two")
    assert history.finish(None, {}, "", "three")
    assert history.finish("a", {}, "", "one")
    assert not history.finish(None, {}, "", "")
    commands = [item for block in history.blocks for item in block.get("commands", ())]
    assert [item["detail"] for item in commands] == ["one", "two", "three"]
    assert commands[1]["result"] == {"exit_code": 0}


def test_group_eviction_and_clear_forget_pending_calls():
    history = Transcript(limit=20)
    for number in range(100):
        history.begin(str(number), "abcd", "")
    assert len(history.blocks[0]["commands"]) == 4
    assert history.characters == 20
    assert not history.finish("95", {}, "", "")
    assert history.finish("99", {}, "", "x" * 100)
    assert history.characters == 20
    assert len(history.blocks[0]["commands"]) == 1
    history.begin("pending", "", "")
    history.clear()
    assert not history.finish("pending", {}, "", "")
    assert not history.blocks and history.characters == 0


def test_regular_output_evicts_pending_group():
    history = Transcript(limit=10)
    history.begin("a", "panel", "")
    history.append({"kind": "output", "text": "a" * 20})
    assert history.characters == 10
    assert not history.finish("a", {}, "", "")
