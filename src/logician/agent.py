"""The complete agent loop: request, execute, journal, repeat."""

import asyncio
import json
import time

import httpx2

from .ask import ASK_TOOL, AskUser
from .config import Settings
from .context import estimate, partition
from .images import MAX_CONTEXT_IMAGES, ImageStore
from .mcp import load_servers
from .provider import RequestError
from .review import Review
from .shell import TOOL
from .skills import catalog, discover, prepare_prompt
from .snapcompact import FRAME_NAME, HEADER, build_archive, expand_archives

PROMPT = """You are Logician, a coding agent working in {workspace}. Use bash to complete the task.
Inspect relevant code before editing and preserve unrelated user changes.
Complete the task autonomously. Make reasonable assumptions for low-risk, reversible decisions.
Check available context first. If a missing decision materially affects the outcome, use ask_user
when available and wait for its result before issuing further calls.
If the user dismisses the question or cannot answer, continue only with independent, safe work
and explain what remains blocked. Never treat dismissal as approval.
Verify changes with relevant checks. Investigate failures, adapt your approach, and recheck fixes.
When finished, reply without calling a tool. Report what changed, check results, and anything unverified.
"""

SESSION_PATHS = """
Your editable context is the JSON message array at {context_path}. Edit it to remove, shorten,
or reorganize context; keep tool calls paired with results. Changes are read before the next request.
To view an image, append a user message with text content and "images": [{{"path": "/path/to/image.png"}}].
The complete conversation is saved at {transcript}.
"""


class Agent:
    def __init__(self, config, session, provider, shell, emit):
        self.config = config
        self.session = session
        self.provider = provider
        self.shell = shell
        self.emit = emit
        self.ask = AskUser()
        self.review = None
        self.before_step = lambda: False
        self._configure_session()

    def _configure_session(self):
        if hasattr(self.shell, "output_dir") and getattr(self.config, "state_dir", None):
            self.shell.output_dir = self.config.state_dir / "sessions" / self.session.id / "outputs"
        if hasattr(self.provider, "metrics"):
            self.provider.metrics = {"context_limit": getattr(self.provider, "context_limit", None)}
        self._usage = None
        self.system = PROMPT.format(workspace=self.config.workspace)
        self._paths = SESSION_PATHS.format(transcript=self.session.path,
                                           context_path=self.session.context_path)
        instructions = self.config.workspace / "AGENTS.md"
        if instructions.is_file():
            self.system += "\nProject instructions (AGENTS.md):\n" + instructions.read_text()
        self._base_system = self.system
        self.reload_skills()
        self.review = None
        if getattr(self.config, "checkpoints", False):
            self.review = Review(self.config.workspace, self.config.state_dir, self.session.id,
                                 exclude=(getattr(self.config, "config_path", None),))

    def change_session(self, session):
        previous = self.session
        self.session = session
        try:
            self._configure_session()
        except BaseException:
            self.session = previous
            session.close()
            self._configure_session()
            raise
        previous.close()

    def reload_skills(self):
        self.skills = discover(getattr(self.config, "skills_dir", None))
        self._catalog = catalog(self.skills)
        self.reload_mcp()

    def reload_mcp(self):
        path = getattr(self.config, "mcp_config", None)
        config_path = getattr(self.config, "config_path", None)
        if config_path and (path is None or path == config_path):
            settings = Settings(config_path).read()
            if "mcp_servers" in settings:
                path = config_path
            else:
                legacy = self.config.state_dir / "mcp.json"
                path = legacy if legacy.is_file() else None
        self.mcp_servers = [server for server in load_servers(path) if not server.options.get("disabled")]
        text = ""
        if self.mcp_servers:
            text = ("\nMCP servers: " + ", ".join(server.name for server in self.mcp_servers) + ". "
                    "Use `logician mcp tools SERVER [TOOL]` to inspect tools and "
                    "`logician mcp call SERVER TOOL '{\"key\":\"value\"}'` to call one through bash.\n")
        self.system = self._base_system + self._catalog + text + self._paths

    def messages(self):
        return [{"role": "system", "content": self.system}, *self.session.messages]

    def _context_size(self):
        messages = self.session.messages
        if self._usage:
            system, model, count, last, tokens = self._usage
            if (system == self.system and model == getattr(self.provider, "model", None)
                    and len(messages) >= count and messages[count - 1] is last):
                return tokens + estimate(messages[count:])
        return estimate(self.messages())

    async def _auto_compact(self):
        """Return None if unnecessary, otherwise whether compaction succeeded."""
        limit = getattr(self.provider, "context_limit", None)
        if (not limit or not getattr(self.config, "auto_compact", True)
                or self.session.pending_rollback is not None or len(self.session.groups) < 2
                or self._context_size() < limit * 0.8):
            return None
        older, keep = partition(self.session.groups, limit)
        if not older:
            return None

        strategy = getattr(self.config, "compaction_strategy", "summary")
        model_key = (getattr(self.config, "base_url", None), getattr(self.provider, "model", None))
        if strategy == "snapcompact" and getattr(self, "_rejected_snapcompact", None) == model_key:
            strategy = "summary"
            self.emit("compaction_fallback", message="The active model rejected bitmap context", strategy="summary")
        self.emit("compacting", strategy=strategy)
        previous = getattr(self.provider, "metrics", {}).copy()
        try:
            if strategy == "snapcompact":
                try:
                    receipt = await self._snap_compact(older, keep)
                except (RuntimeError, ValueError, OSError) as error:
                    if self.session.context_dirty():
                        self.emit("compaction_skipped", message="Context edited during bitmap rendering")
                        self._adopt_context()
                        return False
                    self.emit("compaction_fallback", message=str(error), strategy="summary")
                else:
                    self.emit("context_compacted", messages=len(older), **receipt)
                    return True
            # During long tasks the retained goal can precede the older tool calls.
            history = older
            if older[0]["role"] == "assistant" and self.session.messages[0]["role"] == "user":
                history = [self.session.messages[0], *older]
            summary = await self._summarize(history, report_usage=True)
            if self.session.context_dirty():
                self.emit("compaction_skipped", message="Context edited during summarization")
                self._adopt_context()
                return False
            replacement = {"role": "user", "content": "Previous conversation summary:\n" + summary}
            if estimate([replacement]) >= estimate(older):
                self.emit("compaction_skipped", message="Summary did not reduce context")
                return False
        except (RuntimeError, ValueError, OSError, httpx2.HTTPError) as error:
            self.emit("compaction_skipped", message=str(error))
            return False
        finally:
            if hasattr(self.provider, "metrics"):
                self.provider.metrics = previous

        self.session.compact(summary, keep)
        self._usage = None
        self.emit("context_compacted", messages=len(older), strategy="summary")
        return True

    async def _snap_compact(self, older, keep):
        if getattr(self.provider, "supports_vision", None) is False:
            raise ValueError("SnapCompact requires a vision-capable model")
        if self.session.pending_rollback is not None:
            raise ValueError("Validate the pending context edit before bitmap compaction")
        replacement = await asyncio.to_thread(
            build_archive, older, self.session.state_dir,
            shape=getattr(self.config, "snapcompact_shape", "auto"),
            frame_size=getattr(self.config, "snapcompact_frame_size", 1568),
        )
        kept = [m for group in self.session.groups if group["id"] in keep for m in group["messages"]]
        if sum(len(m.get("images", ())) for m in [replacement, *kept]) > MAX_CONTEXT_IMAGES:
            raise ValueError("SnapCompact would exceed the context image limit")
        if estimate([replacement]) >= estimate(older):
            raise ValueError("SnapCompact did not reduce estimated context; use /compact summary")
        limit = getattr(self.provider, "context_limit", None)
        if limit and estimate([self.messages()[0], replacement, *kept]) >= limit * .8:
            raise ValueError("SnapCompact cannot reclaim enough context; use /compact summary")
        if self.session.context_dirty():
            raise ValueError("Context edited during bitmap rendering; context was preserved")
        self.session.compact_message(replacement, keep)
        self._usage = None
        return {"strategy": "snapcompact", "changed": True,
                "frames": sum(image["name"].startswith(FRAME_NAME) for image in replacement["images"])}

    def _adopt_context(self, *, preserve=()):
        result = self.session.adopt_context(preserve=preserve)
        if result.get("error"):
            self.emit("context_rejected", message=result["error"])
            self.session.append([{"role": "user", "content":
                "The active-context file edit was rejected: " + result["error"] +
                ". Prior context is unchanged. Correct the editable file if needed."}])
        elif result["changed"]:
            self.emit("context_changed", groups=len(self.session.groups))
            for image in result.get("images", []):
                self.emit("image_attached", **image)

    def add_input(self, prompt, *, images=()):
        """Journal input only at a boundary with complete tool exchanges."""
        prompt, selected = prepare_prompt(prompt, self.skills)
        for skill in selected:
            self.emit("skill_loaded", name=skill.name, key=skill.key, path=str(skill.path))
        message = {"role": "user", "content": prompt}
        if images:
            store = ImageStore(self.config.state_dir)
            message["images"] = store.normalize(list(images), self.config.workspace)
            for image in message["images"]:
                self.emit("image_attached", **image)
        self.session.append([message])

    async def run(self, prompt, *, images=()):
        self._adopt_context()
        self.add_input(prompt, images=images)
        checkpoint = self.review.start(prompt.rsplit("User request:\n", 1)[-1]) if self.review else None
        try:
            await self._run()
        except asyncio.CancelledError:
            await self.shell.close()
            raise
        finally:
            if self.review:
                self.review.finish(checkpoint)

    async def _run(self):
        started = time.monotonic()
        skip_compaction = False
        for turn in range(1, self.config.max_turns + 1):
            self.emit("turn", turn=turn)
            self._adopt_context()
            self.before_step()
            self.reload_mcp()
            if not skip_compaction:
                compacted = await self._auto_compact()
                if compacted is not None:
                    skip_compaction = not compacted
                    self.before_step()  # Include steering received while summarizing.
            try:
                tools = [TOOL, ASK_TOOL] if self.ask.handler is not None else [TOOL]
                message = await self.provider.complete(self.messages(), tools, self.emit)
            except RequestError as error:
                bitmap_context = any((m.get("content") or "").startswith(HEADER)
                                     for m in self.session.messages)
                if error.status in {400, 413, 422} and self.session.rollback_context():
                    if bitmap_context:
                        self._rejected_snapcompact = (getattr(self.config, "base_url", None),
                                                     getattr(self.provider, "model", None))
                    self.emit("context_rejected", message=str(error))
                    self.session.append([{"role": "user", "content":
                        "The server rejected the active context; its prior version has been restored. " + str(error)}])
                    continue
                raise
            self.session.accept_context()
            calls = message.get("tool_calls", [])
            transaction = [message]
            asked = False
            try:
                for call in calls:
                    try:
                        if asked:
                            raise ValueError("Skipped after ask_user. Reconsider this call using the question result.")
                        self.emit("tool_start", call_id=call["id"], **call["function"])
                        name = call["function"]["name"]
                        asked = name == "ask_user"
                        arguments = json.loads(call["function"]["arguments"])
                        if name == "bash":
                            result = await self.shell.execute(arguments)
                        elif name == "ask_user":
                            result = await self.ask.ask(arguments)
                        else:
                            raise ValueError(f"Unknown tool: {name}")
                    except (ValueError, OSError) as error:
                        result = {"error": str(error)}
                    self.emit("tool_result", call_id=call["id"], result=result)
                    transaction.append({
                        "role": "tool", "tool_call_id": call["id"],
                        "content": json.dumps(result, ensure_ascii=False),
                    })
            except asyncio.CancelledError:
                # Never commit an assistant message without all its matching tool results.
                self.session.append([{
                    "role": "user", "content": "Execution interrupted. Some commands may have run; "
                    "inspect the workspace before continuing.",
                }])
                raise
            count = len(self.session.messages) + 1
            self.session.append(transaction)
            tokens = getattr(self.provider, "metrics", {}).get("context_tokens")
            self._usage = (self.system, getattr(self.provider, "model", None),
                           count, message, tokens) if tokens else None
            self._adopt_context(preserve=transaction)
            self.emit("meter", turn=turn, elapsed_seconds=round(time.monotonic() - started, 2),
                      context_characters=len(json.dumps(self.messages())),
                      **getattr(self.provider, "metrics", {}))
            if not calls and not self.before_step():
                self.emit("done", session_id=self.session.id, turns=turn)
                return
        raise RuntimeError(f"Stopped after {self.config.max_turns} model turns; session saved")

    async def compact(self, strategy=None):
        strategy = strategy or getattr(self.config, "compaction_strategy", "summary")
        if strategy not in {"summary", "snapcompact"}:
            raise ValueError("Usage: /compact [summary|snapcompact]")
        self._adopt_context()
        if not self.session.messages:
            return {"strategy": strategy, "changed": False}
        if strategy == "snapcompact":
            older, keep = partition(self.session.groups, getattr(self.provider, "context_limit", None) or 32768)
            if not older:
                return {"strategy": strategy, "changed": False}
            return await self._snap_compact(older, keep)
        summary = await self._summarize(self.session.messages)
        if self.session.context_dirty():
            raise ValueError("Context edited during summarization; context was preserved")
        self.session.compact(summary)
        self._usage = None
        return {"strategy": "summary", "changed": True}

    async def _summarize(self, messages, *, report_usage=False):
        messages = expand_archives(messages, self.session.state_dir)
        def on_event(event, **data):
            if event == "connection" or (report_usage and event == "usage"):
                self.emit(event, **data)

        instructions = """Summarize this history concisely for continuation. Do not perform the task.
Use the following Markdown headings in order, omitting empty sections.
## Objective
## User constraints
## Decisions made
## Files modified
## Completed work
## Verification results
## Remaining work
## Known problems

Separate user decisions from assumptions. Preserve unanswered questions and dismissals.
Include exact paths, checks run and their outcomes. Distinguish planned work from completed work."""
        request = [{"role": "system", "content": self.system}, *messages, {"role": "user", "content": instructions}]
        response = await self.provider.complete(request, [], on_event)
        if not (response.get("content") or "").strip():
            raise RuntimeError("Compaction returned an empty summary; context was preserved")
        return response["content"].strip()
