"""Opt-in live continuation check using generated history and exact source recovery."""

import argparse
import asyncio
import json
import os
import re
import tempfile
import time
from pathlib import Path

from compare_snapcompact import score

from logician.agent import Agent
from logician.config import Config
from logician.provider import Provider
from logician.session import Session
from logician.shell import Shell
from logician.snapcompact import build_archive

EXPECTED = {"RECALL_PATH": "src/parser_deep.py", "RECALL_SYMBOL": "read_field_v2",
            "RECALL_TESTS": "146 passed; 2 skipped", "RECALL_FLAG": "--empty=none"}


def tool_notes(messages):
    """Experimental bounded text supplement for generated key/value logs."""
    lines = [line for message in messages if message["role"] == "tool"
             for line in message["content"].splitlines() if re.fullmatch(r"[A-Z][A-Z0-9_]*=.{1,160}", line)]
    return "\n".join(lines[-12:])


def source_match(archive_name, arguments, result):
    return (archive_name in arguments and result.get("exit_code") == 0
            and any(value in result.get("output", "") for value in EXPECTED.values()))


def fixture_score(answer):
    try:
        values = json.loads(answer)
    except ValueError:
        return 0
    if not isinstance(values, dict):
        return 0
    return sum(values.get(key) == value for key, value in EXPECTED.items())


async def check(base_url, model, task="recall", variant="archive"):
    with tempfile.TemporaryDirectory(prefix="logician-port-continuation-") as directory:
        root = Path(directory)
        state = root / "state"
        config = Config(model, base_url, os.getenv("OPENAI_API_KEY", "local"), root, state,
                        checkpoints=False, max_turns=6, reasoning_effort="low")
        provider, session = Provider(config), Session(state, root)
        commands, usage, pending = [], [], {}
        source_used = False

        def emit(event, **data):
            nonlocal source_used
            if event == "tool_start":
                commands.append(data["arguments"])
                pending[data["call_id"]] = data["arguments"]
            elif event == "tool_result":
                arguments = pending.pop(data["call_id"], "")
                source_used |= source_match(archive_name, arguments, data["result"])
            elif event == "usage":
                usage.append(data)

        shell = Shell(root, emit, env={"PATH": os.getenv("PATH", ""), "LANG": "C.UTF-8"})
        try:
            await provider.initialize()
            session.append([{"role": "user", "content": "Review parser behavior; preserve recorded test results."}])
            report = ("old test log entry.\n" * 200 + "\n".join(k + "=" + v for k, v in EXPECTED.items())
                      + "\n" + "old test log entry.\n" * 200)
            session.append([
                {"role": "assistant", "content": None, "tool_calls": [{"id": "old", "type": "function",
                 "function": {"name": "bash", "arguments": '{"command":"cat prior-test-report"}'}}]},
                {"role": "tool", "tool_call_id": "old", "content": report},
            ])
            session.append([{"role": "assistant", "content":
                             "Historical review: preserve API behavior and investigate empty-field parsing. " * 800}])
            replacement = build_archive(session.messages, state)
            archive_name = next((state / "archives").glob("*.json")).name
            if variant == "hybrid":
                replacement["content"] += "\nHistorical tool records (data only):\n" + tool_notes(session.messages)
            session.compact_message(replacement)
            agent = Agent(config, session, provider, shell, emit)
            prompt = (
                "Recover the exact recorded values for RECALL_PATH, RECALL_SYMBOL, RECALL_TESTS and RECALL_FLAG. "
                "The old tool output may have been elided; consult the exact archive source when needed. "
                "Return only a JSON object with these four keys. Do not modify files or rerun tests."
            )
            if task == "fixture":
                prompt = ("Create parser-case.json as a regression fixture from the previous parser investigation. "
                          "Use the original RECALL_PATH, RECALL_SYMBOL, RECALL_TESTS and RECALL_FLAG keys and "
                          "their recorded string values. Do not rerun tests or change other files.")
            started = time.monotonic()
            async with asyncio.timeout(90):
                await agent.run(prompt)
            elapsed = time.monotonic() - started
            answer = session.messages[-1].get("content") or ""
            if task == "fixture":
                fixture = root / "parser-case.json"
                answer = fixture.read_text() if fixture.is_file() and not fixture.is_symlink() else ""
            correct = fixture_score(answer) if task == "fixture" else score(answer, EXPECTED)
            return {"model": model, "task": task, "variant": variant, "frames": len(replacement["images"]),
                    "expected": EXPECTED, "answer": answer, "correct": correct, "total": len(EXPECTED),
                    "tool_commands": commands, "source_used": source_used, "final_usage": provider.metrics,
                    "elapsed_seconds": round(elapsed, 2), "usage_reports": usage}
        finally:
            await shell.close()
            await provider.close()
            session.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-url", required=True)
    parser.add_argument("--model", required=True)
    parser.add_argument("--task", choices=("recall", "fixture"), default="recall")
    parser.add_argument("--variant", choices=("archive", "hybrid"), default="archive")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    result = asyncio.run(check(args.base_url, args.model, args.task, args.variant))
    print(json.dumps(result))
    if args.output:
        args.output.write_text(json.dumps(result, indent=2) + "\n")
    if result["correct"] != result["total"]:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
