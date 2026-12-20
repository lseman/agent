"""Opt-in live continuation check using generated history and exact source recovery."""

import argparse
import asyncio
import json
import os
import tempfile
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


async def check(base_url, model):
    with tempfile.TemporaryDirectory(prefix="logician-port-continuation-") as directory:
        root = Path(directory)
        state = root / "state"
        config = Config(model, base_url, os.getenv("OPENAI_API_KEY", "local"), root, state,
                        checkpoints=False, max_turns=6, reasoning_effort="low")
        provider, session = Provider(config), Session(state, root)
        commands = []

        def emit(event, **data):
            if event == "tool_start":
                commands.append(data["arguments"])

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
            session.compact_message(replacement)
            agent = Agent(config, session, provider, shell, emit)
            async with asyncio.timeout(90):
                await agent.run(
                    "Recover the exact recorded values for RECALL_PATH, RECALL_SYMBOL, RECALL_TESTS and RECALL_FLAG. "
                    "The old tool output may have been elided; consult the exact archive source when needed. "
                    "Return only a JSON object with these four keys. Do not modify files or rerun tests."
                )
            answer = session.messages[-1].get("content") or ""
            return {"model": model, "frames": len(replacement["images"]), "expected": EXPECTED,
                    "answer": answer, "correct": score(answer, EXPECTED), "total": 4,
                    "tool_commands": commands, "source_used": bool(commands), "final_usage": provider.metrics}
        finally:
            await shell.close()
            await provider.close()
            session.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-url", required=True)
    parser.add_argument("--model", required=True)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    result = asyncio.run(check(args.base_url, args.model))
    print(json.dumps(result))
    if args.output:
        args.output.write_text(json.dumps(result, indent=2) + "\n")
    if result["correct"] != result["total"]:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
