"""Budget active context without splitting assistant/tool transactions."""

import json

from .snapcompact import FRAME_NAME, FRAME_TOKENS


def estimate(messages):
    # A fallback for restored sessions and new input since the last usage report.
    # Image cost depends on the server's vision encoder.
    size = len(json.dumps(messages, ensure_ascii=False).encode())
    return size // 4 + sum(image.get("estimated_tokens", FRAME_TOKENS)
                           if image.get("name", "").startswith(FRAME_NAME) else 1024
                           for m in messages for image in m.get("images", ()))


def partition(groups, limit):
    """Keep the latest user instruction, latest exchange and a contiguous recent tail."""
    latest_user = next((g["id"] for g in reversed(groups)
                        if any(m["role"] == "user" for m in g["messages"])), None)
    keep = {groups[-1]["id"], latest_user}
    remaining = limit // 4
    for group in reversed(groups):
        remaining -= estimate(group["messages"])
        if remaining < 0:
            break
        keep.add(group["id"])
    older = [m for g in groups if g["id"] not in keep for m in g["messages"]]
    return older, keep
