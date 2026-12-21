import json
from pathlib import Path


def test_continuation_requires_evidence_and_real_json(monkeypatch):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1] / "scripts"))
    from check_snapcompact_continuation import EXPECTED, fixture_score, source_match, tool_notes

    result = {"exit_code": 0, "output": "RECALL_PATH=src/parser_deep.py"}
    assert source_match("abc.json", "cat abc.json", result)
    assert not source_match("abc.json", "cat other.json", result)
    assert not source_match("abc.json", "ls abc.json", dict(result, output="abc.json"))
    assert not source_match("abc.json", "cat abc.json", dict(result, exit_code=1))
    assert fixture_score(json.dumps(EXPECTED)) == 4
    assert fixture_score("DID NOT WRITE THE FILE") == 0
    assert fixture_score("```json\n" + json.dumps(EXPECTED) + "\n```") == 0
    assert tool_notes([{"role": "user", "content": "KEY=ignored"},
                       {"role": "tool", "content": "noise\nKEY=recorded"}]) == "KEY=recorded"
