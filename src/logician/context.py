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


def prompt_budget(limit):
    """Reserve 20% of the served window for generation and estimation error."""
    return max(0, limit * 4 // 5)


def estimate_request(messages, tools=()):
    # Tool schemas and chat-template framing also occupy the model's window.
    schemas = len(json.dumps(tools, ensure_ascii=False).encode()) // 4 if tools else 0
    return estimate(messages) + schemas + 8 * (len(messages) + len(tools))


def check_budget(messages, tools, limit):
    size = estimate_request(messages, tools)
    if limit and size > prompt_budget(limit):
        raise ValueError(
            f"Estimated request size ({size:,} tokens) exceeds the prompt budget "
            f"({prompt_budget(limit):,} of {limit:,} context tokens). "
            "Shorten the input or compact/edit the active context before retrying."
        )
    return size


def partition(groups, limit, *, minimal=False):
    """Keep the latest user instruction, latest exchange and a contiguous recent tail."""
    latest_user = next((g["id"] for g in reversed(groups)
                        if any(m["role"] == "user" for m in g["messages"])), None)
    keep = {groups[-1]["id"], latest_user}
    if minimal:
        # A follow-up user message can come after the most recent tool exchange.
        last_exchange = next((g for g in reversed(groups)
                              if any(m["role"] == "assistant" for m in g["messages"])), None)
        if last_exchange:
            keep.add(last_exchange["id"])
    remaining = 0 if minimal else limit // 4
    for group in reversed(groups):
        remaining -= estimate(group["messages"])
        if remaining < 0:
            break
        keep.add(group["id"])
    older = [m for g in groups if g["id"] not in keep for m in g["messages"]]
    return older, keep
