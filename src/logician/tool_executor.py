"""Dispatch a model turn's tools in order without writing to the session journal."""

import asyncio
import json
import subprocess
from contextlib import suppress
from typing import Literal, TypedDict


class FunctionCall(TypedDict):
    name: str
    arguments: str


class ToolCall(TypedDict):
    id: str
    function: FunctionCall


class ToolMessage(TypedDict):
    role: Literal["tool"]
    tool_call_id: str
    content: str


async def execute_tools(calls: list[ToolCall], *, emit, reader, bash, ask) -> list[ToolMessage]:
    """Return one result per call. After a question, defer further actions to the next turn."""
    results: list[ToolMessage] = []
    asked = False
    for call in calls:
        try:
            if asked:
                raise ValueError("Skipped after ask_user. Reconsider this call using the question result.")
            emit("tool_start", call_id=call["id"], **call["function"])
            name = call["function"]["name"]
            asked = name == "ask_user"
            arguments = json.loads(call["function"]["arguments"])
            if reader is not None:
                result = await asyncio.to_thread(reader.inspect, name, arguments)
            elif name == "bash":
                result = await bash(arguments)
            elif name == "ask_user":
                result = await ask(arguments)
            else:
                raise ValueError(f"Unknown tool: {name}")
        except (ValueError, OSError) as error:
            result = {"error": str(error)}
        emit("tool_result", call_id=call["id"], result=result)
        results.append({
            "role": "tool", "tool_call_id": call["id"],
            "content": json.dumps(result, ensure_ascii=False),
        })
    return results


async def reviewed_bash(arguments, *, execute, review, directory):
    """Wrap one foreground execution with best-effort file change detection."""
    if (review is None or not review.available or not isinstance(arguments, dict)
            or "command" not in arguments or arguments.get("background")):
        return await execute(arguments)
    before = None

    def capture_command():
        snapshot = review.capture()
        external = review.capture_paths(paths)
        snapshot["files"].update(external["files"])
        snapshot["skipped"].extend(external["skipped"])
        return snapshot

    # Best-effort summaries must never prevent or repeat command execution.
    capture_errors = (OSError, ValueError, subprocess.SubprocessError)
    with suppress(*capture_errors):
        paths = review.command_paths(arguments["command"])
        before = await asyncio.to_thread(capture_command)
    result = await execute(arguments)
    if before is None:
        return {**result, "file_changes_unavailable": True}
    try:
        after = await asyncio.to_thread(capture_command)
        changes = await asyncio.to_thread(review.file_changes, before, after, directory)
    except capture_errors:
        return {**result, "file_changes_unavailable": True}
    if changes:
        return {**result, "file_changes": changes}
    return result
