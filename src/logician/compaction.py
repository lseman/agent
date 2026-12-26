"""Plan and validate context replacements without committing session changes."""

import asyncio
from dataclasses import dataclass

from .config import context_mode
from .context import check_budget, estimate, estimate_request, partition, prompt_budget
from .images import MAX_CONTEXT_IMAGES
from .snapcompact import build_archive


@dataclass(frozen=True, slots=True)
class CompactionPlan:
    older: list[dict]
    keep: set[int | None]
    strategy: str
    fallback: bool

    def summary_input(self, messages: list[dict]) -> list[dict]:
        # Retained instructions may precede the tool calls being summarized.
        if self.older[0]["role"] == "assistant" and messages[0]["role"] == "user":
            return [messages[0], *self.older]
        return self.older


def automatic_plan(session, config, provider, limit, *, overflow, rejected_model) -> CompactionPlan | None:
    mode = context_mode(config)
    if (not limit or mode == "manual" or (mode == "model" and not overflow)
            or session.pending_rollback is not None or len(session.groups) < 2):
        return None
    older, keep = partition(session.groups, limit, minimal=overflow)
    if not older:
        return None
    strategy = "summary" if overflow else getattr(config, "compaction_strategy", "summary")
    model = (getattr(config, "base_url", None), getattr(provider, "model", None))
    fallback = strategy == "snapcompact" and rejected_model == model
    return CompactionPlan(older, keep, "summary" if fallback else strategy, fallback)


def retained_messages(groups, keep):
    return [m for group in groups if group["id"] in keep for m in group["messages"]]


def validate_summary(summary, system, tools, limit, *, older=None, kept=()):
    replacement = {"role": "user", "content": "Previous conversation summary:\n" + summary}
    if older is not None and estimate([replacement]) >= estimate(older):
        raise ValueError("Summary did not reduce context")
    check_budget([system, replacement, *kept], tools, limit)


async def prepare_bitmap(older, keep, *, session, config, provider, system, tools):
    if getattr(provider, "supports_vision", None) is False:
        raise ValueError("SnapCompact requires a vision-capable model")
    if session.pending_rollback is not None:
        raise ValueError("Validate the pending context edit before bitmap compaction")
    replacement = await asyncio.to_thread(
        build_archive, older, session.state_dir,
        shape=getattr(config, "snapcompact_shape", "auto"),
        frame_size=getattr(config, "snapcompact_frame_size", 1568),
    )
    kept = retained_messages(session.groups, keep)
    if sum(len(m.get("images", ())) for m in [replacement, *kept]) > MAX_CONTEXT_IMAGES:
        raise ValueError("SnapCompact would exceed the context image limit")
    if estimate([replacement]) >= estimate(older):
        raise ValueError("SnapCompact did not reduce estimated context; use /compact summary")
    limit = getattr(provider, "context_limit", None)
    if limit and estimate_request([system, replacement, *kept], tools) > prompt_budget(limit):
        raise ValueError("SnapCompact cannot reclaim enough context; use /compact summary")
    if session.context_dirty():
        raise ValueError("Context edited during bitmap rendering; context was preserved")
    return replacement
