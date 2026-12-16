"""The complete agent loop: request, execute, journal, repeat."""

import asyncio
import json
import time

from .ask import ASK_TOOL, AskUser
from .config import Settings
from .images import ImageStore
from .mcp import load_servers
from .provider import RequestError
from .review import Review
from .shell import TOOL
from .skills import catalog, discover, prepare_prompt

PROMPT = """You are Logician, a coding agent working in {workspace}. Use bash to complete the task.
Your editable context is the JSON message array at {context_path}. Edit it to remove, shorten,
or reorganize context; keep tool calls paired with results. Changes are read before the next request.
To view an image, append a user message with text content and "images": [{{"path": "/path/to/image.png"}}].
The complete conversation is saved at {transcript}. A runtime meter reports context, tokens, and elapsed time.
When finished, reply without calling a tool. Explain what was produced and the checks you ran.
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
        self.system = PROMPT.format(workspace=self.config.workspace, transcript=self.session.path,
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
        self.system = self._base_system + text + catalog(self.skills)

    def messages(self):
        metrics = getattr(self.provider, "metrics", {})
        meter = "\nRuntime meter (last measured request): " + json.dumps(metrics) if metrics else ""
        return [{"role": "system", "content": self.system + meter}, *self.session.messages]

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
        for turn in range(1, self.config.max_turns + 1):
            self.emit("turn", turn=turn)
            self._adopt_context()
            self.before_step()
            self.reload_mcp()
            try:
                message = await self.provider.complete(self.messages(), [TOOL, ASK_TOOL], self.emit)
            except RequestError as error:
                if error.status in {400, 413, 422} and self.session.rollback_context():
                    self.emit("context_rejected", message=str(error))
                    self.session.append([{"role": "user", "content":
                        "The server rejected your edited context; its prior version has been restored. " + str(error)}])
                    continue
                raise
            self.session.accept_context()
            calls = message.get("tool_calls", [])
            transaction = [message]
            try:
                for call in calls:
                    self.emit("tool_start", call_id=call["id"], **call["function"])
                    try:
                        arguments = json.loads(call["function"]["arguments"])
                        name = call["function"]["name"]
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
            self.session.append(transaction)
            self._adopt_context(preserve=transaction)
            self.emit("meter", turn=turn, elapsed_seconds=round(time.monotonic() - started, 2),
                      context_characters=len(json.dumps(self.messages())),
                      **getattr(self.provider, "metrics", {}))
            if not calls and not self.before_step():
                self.emit("done", session_id=self.session.id, turns=turn)
                return
        raise RuntimeError(f"Stopped after {self.config.max_turns} model turns; session saved")

    async def compact(self):
        if not self.session.messages:
            return
        request = [*self.messages(), {"role": "user", "content": (
            "Summarize this conversation for continuation. Preserve the user's goal, constraints, "
            "decisions, changed files, test evidence, and unresolved problems."
        )}]
        response = await self.provider.complete(request, [], lambda *_args, **_kwargs: None)
        if not response.get("content"):
            raise RuntimeError("Compaction returned an empty summary; context was preserved")
        self.session.compact(response["content"])
