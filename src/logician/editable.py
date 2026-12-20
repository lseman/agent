"""Validate editable chat messages and regroup complete tool exchanges."""

import copy
import json

from .images import ARCHIVE_NAME, MAX_BATCH_IMAGES, MAX_CONTEXT_IMAGES, ImageStore

MAX_CONTEXT_BYTES = 16 * 1024 * 1024


def parse(raw, state_dir, workspace):
    if len(raw) > MAX_CONTEXT_BYTES:
        raise ValueError("Editable context exceeds 16 MiB")
    messages = json.loads(raw)
    if not isinstance(messages, list):
        raise ValueError("Context must be a JSON array of messages")  # noqa: TRY004
    store = ImageStore(state_dir)
    pending = set()
    image_count = 0
    for message in messages:
        if not isinstance(message, dict) or set(message) - {
            "role", "content", "reasoning_content", "tool_calls", "tool_call_id", "images", "name",
        }:
            raise ValueError("Context messages contain unknown fields")
        role = message.get("role")
        if role not in {"user", "assistant", "tool"}:
            raise ValueError("Context roles must be user, assistant, or tool")
        if pending and role != "tool":
            raise ValueError("Tool calls must remain with all their matching results")
        if message.get("content") is not None and not isinstance(message["content"], str):
            raise ValueError("Context content must be text; use images for local image references")
        if "images" in message:
            if role != "user":
                raise ValueError("Images must belong to a user observation")
            limit = MAX_CONTEXT_IMAGES if message.get("name") == ARCHIVE_NAME else MAX_BATCH_IMAGES
            message["images"] = store.normalize(message["images"], workspace, limit=limit)
            image_count += len(message["images"])
            if image_count > MAX_CONTEXT_IMAGES:
                raise ValueError("Active context may contain at most 16 images")
        if role == "user" and not isinstance(message.get("content"), str) and not message.get("images"):
            raise ValueError("User messages need text or images")
        if "reasoning_content" in message and (role != "assistant" or not isinstance(message["reasoning_content"], str)):
            raise ValueError("reasoning_content must be assistant text")
        if "name" in message and not isinstance(message["name"], str):
            raise ValueError("Message name must be text")
        calls = message.get("tool_calls", [])
        if not isinstance(calls, list) or (calls and role != "assistant"):
            raise ValueError("Only assistant messages may contain tool calls")
        for call in calls:
            if not isinstance(call, dict) or call.get("type") != "function":
                raise ValueError("Invalid function tool call")
            identifier, function = call.get("id"), call.get("function")
            if not isinstance(identifier, str) or not identifier or identifier in pending:
                raise ValueError("Tool call IDs must be nonempty and unique within a batch")
            if not isinstance(function, dict) or not all(isinstance(function.get(k), str) for k in ("name", "arguments")):
                raise ValueError("Tool calls need function names and JSON argument strings")
            if not function["name"]:
                raise ValueError("Tool function name cannot be empty")
            pending.add(identifier)
        if role == "tool":
            identifier = message.get("tool_call_id")
            if identifier not in pending or not isinstance(message.get("content"), str):
                raise ValueError("Orphaned, duplicate, or invalid tool result")
            pending.remove(identifier)
        elif "tool_call_id" in message:
            raise ValueError("tool_call_id belongs only to tool results")
    if pending:
        raise ValueError("Tool calls are missing matching results")
    return messages


def group(messages, previous, next_id):
    known = {}
    for item in previous:
        key = json.dumps(item["messages"], sort_keys=True, ensure_ascii=False)
        known.setdefault(key, []).append(item["id"])
    result, index = [], 0
    while index < len(messages):
        chunk = [messages[index]]
        index += 1
        for _call in chunk[0].get("tool_calls", []):
            chunk.append(messages[index])
            index += 1
        key = json.dumps(chunk, sort_keys=True, ensure_ascii=False)
        if known.get(key):
            identifier = known[key].pop(0)
        else:
            identifier = next_id
            next_id += 1
        result.append({"id": identifier, "messages": copy.deepcopy(chunk)})
    return result
