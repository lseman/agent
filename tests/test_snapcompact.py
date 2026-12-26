"""Bitmap compaction keeps durable sources, recent exchanges, and rollback safety."""

import asyncio
import io
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from PIL import Image

from logician.agent import Agent
from logician.cli import parser
from logician.config import Config, Settings
from logician.context import estimate, estimate_request, prompt_budget
from logician.images import ImageStore
from logician.provider import RequestError
from logician.session import Session
from logician.snapcompact import FRAME_NAME, HEADER, build_archive, expand_archives, read_archive
from logician.snapcompact_native import binary


class Model:
    model = "vision-test"
    context_limit = 32768
    supports_vision = True

    def __init__(self):
        self.metrics = {}
        self.requests = []

    async def complete(self, messages, tools, emit):
        self.requests.append((messages, tools))
        return {"role": "assistant", "content": "Done" if tools else "A concise text summary."}


@pytest.fixture
def agent(tmp_path):
    try:
        binary(tmp_path / "state")
    except ValueError:
        pytest.skip("Build optional native renderer with make snapcompact")
    session = Session(tmp_path / "state", tmp_path)
    config = Config("vision-test", "http://local/v1", "local", tmp_path, tmp_path / "state",
                    checkpoints=False, max_turns=4, compaction_strategy="snapcompact")
    events = []
    agent = Agent(config, session, Model(), SimpleNamespace(close=AsyncMock()),
                  lambda name, **data: events.append((name, data)))
    agent.events = events
    yield agent
    agent.session.close()


def add_history(session, size=60000, recent="Recent answer"):
    seed = "verified value=alpha path=src/parser.py; "
    old = (seed * (size // len(seed) + 1))[:size]
    session.append([{"role": "user", "content": "Original task: fix the parser; preserve public APIs."}])
    session.append([{"role": "assistant", "content": old, "tool_calls": [
        {"id": "old-call", "type": "function", "function": {"name": "bash", "arguments": "{}"}},
    ]}, {"role": "tool", "tool_call_id": "old-call", "content": old}])
    session.append([{"role": "user", "content": "Current task: verify the edge cases."}])
    session.append([{"role": "assistant", "content": recent}])
    return old


async def test_manual_bitmap_compaction_is_local_and_replays_after_resume_and_fork(agent):
    old = add_history(agent.session)
    original = agent.session.messages[:]
    tail = agent.session.messages[-2:]
    receipt = await agent.compact("snapcompact")
    assert receipt["changed"] and receipt["strategy"] == "snapcompact"
    assert not agent.provider.requests
    snapshot = agent.session.messages[0]
    assert snapshot["content"].startswith(HEADER)
    assert agent.session.messages[1:] == tail
    assert old in read_archive(snapshot, agent.session.state_dir)["text"]
    assert old in str(agent.session.history())
    assert agent.session.pending_rollback is not None
    for reference in snapshot["images"]:
        raw, mime = ImageStore(agent.session.state_dir).read(reference)
        with Image.open(io.BytesIO(raw)) as frame:
            assert frame.width == 1568 and 64 <= frame.height <= 1568
            assert mime == "image/png"
    branch = agent.session.fork()
    try:
        assert branch.messages == agent.session.messages
        assert read_archive(branch.messages[0], branch.state_dir)["text"]
    finally:
        branch.close()
    session_id = agent.session.id
    agent.session.close()
    agent.session = Session(agent.config.state_dir, agent.config.workspace, session_id)
    assert agent.session.messages[0] == snapshot
    assert agent.session.pending_rollback is not None
    assert agent.session.rollback_context()
    assert agent.session.messages == original


async def test_automatic_bitmap_compaction_keeps_tool_pairs_and_does_not_call_summarizer(agent):
    add_history(agent.session)
    await agent.run("Continue verification")
    assert len(agent.provider.requests) == 1
    request, tools = agent.provider.requests[0]
    assert tools
    assert request[1]["content"].startswith(HEADER)
    assert request[-1]["content"] == "Continue verification"
    assert agent.session.pending_rollback is None
    assert any(name == "context_compacted" and data["strategy"] == "snapcompact"
               for name, data in agent.events)


async def test_recompaction_renders_saved_text_not_old_frames(agent):
    old = add_history(agent.session, size=50000)
    await agent.compact("snapcompact")
    first = agent.session.messages[0]
    agent.session.accept_context()
    agent.session.append([{"role": "assistant", "content": "newer historical result; " * 1800}])
    agent.session.append([{"role": "user", "content": "Now verify again"}])
    await agent.compact("snapcompact")
    second = agent.session.messages[0]
    source = read_archive(second, agent.session.state_dir)
    assert old in source["text"] and "newer historical result" in source["text"]
    assert not source["images"]
    assert first["images"][0]["id"] not in source["text"]
    assert len(second["images"]) <= 16


async def test_switch_to_text_summary_uses_original_source_not_bitmap_frames(agent):
    old = add_history(agent.session)
    await agent.compact("snapcompact")
    await agent.compact("summary")
    messages, tools = agent.provider.requests[0]
    assert not tools
    assert old in str(messages)
    assert not any(image["name"].startswith(FRAME_NAME)
                   for message in messages for image in message.get("images", []))
    assert "A concise text summary" in agent.session.messages[0]["content"]


@pytest.mark.parametrize("failure", ["text-model", "render-error", "pages"])
async def test_automatic_bitmap_fallback_to_summary(agent, failure, monkeypatch):
    add_history(agent.session, size=240000 if failure == "pages" else 60000)
    if failure == "text-model":
        agent.provider.supports_vision = False
    elif failure == "render-error":
        def fail(*args, **kwargs):
            raise ValueError("No single font covers enough text")
        monkeypatch.setattr("logician.snapcompact.render", fail)
    await agent.run("Continue")
    assert len(agent.provider.requests) >= 2
    assert all(not tools for _, tools in agent.provider.requests[:-1])
    assert agent.provider.requests[-1][1]
    assert all(estimate_request(messages, tools) <= prompt_budget(agent.provider.context_limit)
               for messages, tools in agent.provider.requests)
    assert any(name == "compaction_fallback" for name, _ in agent.events)
    assert not any((m.get("content") or "").startswith(HEADER) for m in agent.session.messages)


async def test_provider_image_rejection_rolls_back_and_uses_text_without_looping(agent):
    old = add_history(agent.session)
    complete = agent.provider.complete
    rejected = []

    async def rejecting(messages, tools, emit):
        if tools and any(m.get("images") for m in messages):
            rejected.append(messages)
            raise RequestError(400, "image input is not supported")
        return await complete(messages, tools, emit)

    agent.provider.complete = rejecting
    await agent.run("Continue")
    assert len(rejected) == 1
    assert agent.provider.requests and not agent.provider.requests[0][1]
    assert old in str(agent.provider.requests[0][0])
    assert agent.session.pending_rollback is None
    assert agent.session.messages[-1]["content"] == "Done"
    assert not any((m.get("content") or "").startswith(HEADER) for m in agent.session.messages)


async def test_manual_failure_and_no_progress_preserve_context(agent):
    add_history(agent.session, size=100, recent="recent answer; " * 3000)
    original = list(agent.session.messages)
    with pytest.raises(ValueError, match="did not reduce"):
        await agent.compact("snapcompact")
    assert agent.session.messages == original
    assert agent.session.pending_rollback is None
    assert not agent.provider.requests


async def test_context_edit_during_bitmap_rendering_wins(agent, monkeypatch):
    add_history(agent.session)
    real_build = build_archive

    def edit(messages, state_dir, **options):
        archive = real_build(messages, state_dir, **options)
        agent.session.context_path.write_text('[{"role":"user","content":"Edited task wins"}]')
        return archive

    monkeypatch.setattr("logician.compaction.build_archive", edit)
    await agent.run("Continue")
    assert len(agent.provider.requests) == 1
    assert agent.provider.requests[0][0][-1]["content"] == "Edited task wins"
    assert not any(name == "context_compacted" for name, _ in agent.events)


async def test_cancellation_during_bitmap_rendering_keeps_original_context(agent, monkeypatch):
    import threading

    entered, release, finished = threading.Event(), threading.Event(), threading.Event()
    add_history(agent.session)
    original = list(agent.session.messages)

    def blocked(messages, state_dir, **options):
        entered.set()
        release.wait(4)
        finished.set()
        return {"role": "user", "content": "not committed", "images": []}

    monkeypatch.setattr("logician.compaction.build_archive", blocked)
    task = asyncio.create_task(agent.compact("snapcompact"))
    try:
        assert await asyncio.to_thread(entered.wait, 2)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert agent.session.messages == original
        assert agent.session.pending_rollback is None
    finally:
        release.set()
        assert await asyncio.to_thread(finished.wait, 2)


def test_original_images_are_preserved_and_sources_detect_corruption(tmp_path):
    store = ImageStore(tmp_path)
    picture = io.BytesIO()
    Image.new("RGB", (4, 3), "red").save(picture, format="PNG")
    original = store.add_bytes(picture.getvalue(), name="original screenshot")
    messages = [{"role": "user", "content": "A screenshot of the problem", "images": [original]}]
    snapshot = build_archive(messages, tmp_path)
    assert snapshot["images"][-1] == original
    expanded = expand_archives([snapshot], tmp_path)
    assert expanded[0]["images"] == [original]
    path = next((tmp_path / "archives").glob("*.json"))
    path.write_text("corrupted")
    with pytest.raises(ValueError, match="corrupt"):
        read_archive(snapshot, tmp_path)


async def test_pending_edit_prevents_manual_bitmap_compaction(agent):
    add_history(agent.session)
    agent.session.set_context(agent.session.groups, rollback_groups=[])
    original = agent.session.messages[:]
    with pytest.raises(ValueError, match="pending context edit"):
        await agent.compact("snapcompact")
    assert agent.session.messages == original


async def test_short_history_is_a_noop_and_invalid_strategy_is_actionable(agent):
    agent.session.append([{"role": "user", "content": "current task"}])
    assert not (await agent.compact("snapcompact"))["changed"]
    with pytest.raises(ValueError, match="Usage"):
        await agent.compact("invalid")
    assert not agent.provider.requests


def test_bitmap_estimate_is_explicitly_conservative():
    text_only = [{"role": "user", "content": "archive"}]
    bitmap = [{**text_only[0], "images": [{"name": FRAME_NAME + "1/1"}]}]
    assert estimate(bitmap) - estimate(text_only) >= 4096


def test_strategy_config_defaults_and_validation(tmp_path):
    path = tmp_path / "config.json"
    args = parser().parse_args(["--config", str(path)])
    assert Config.load(args).compaction_strategy == "summary"
    Settings(path).update({"compaction_strategy": "snapcompact"})
    assert Config.load(args).compaction_strategy == "snapcompact"
    with pytest.raises(ValueError, match="compaction_strategy"):
        Settings(path).update({"compaction_strategy": "invalid"})


async def test_compaction_command_arguments_keep_draft_images_and_wait_for_active_task(tmp_path, monkeypatch):
    from prompt_toolkit.input import create_pipe_input
    from prompt_toolkit.output import DummyOutput

    from logician import ui
    from logician.composer import TerminalScreen
    from logician.ui import Display

    started, compactions, screens = [], [], []
    release = asyncio.Event()
    display = Display(interactive=True)
    picture = io.BytesIO()
    Image.new("RGB", (4, 3), "red").save(picture, format="PNG")
    image_path = tmp_path / "image.png"
    image_path.write_bytes(picture.getvalue())

    class FakeAgent:
        config = SimpleNamespace(state_dir=tmp_path, model="test-model", workspace=tmp_path,
                                 base_url="http://local/v1")
        session = SimpleNamespace(id="test", messages=[], path=tmp_path / "session.jsonl")
        ask = SimpleNamespace(handler=None)
        shell = SimpleNamespace(close=AsyncMock())

        def messages(self):
            return []

        async def run(self, text):
            started.append(text)
            await release.wait()

        async def compact(self, strategy=None):
            compactions.append(strategy)
            return {"strategy": strategy, "changed": True, "frames": 1}

    async def until(predicate):
        async with asyncio.timeout(4):
            while not predicate():
                await asyncio.sleep(.02)

    with create_pipe_input() as pipe:
        def factory(*args, **kwargs):
            screen = TerminalScreen(*args, **kwargs, terminal_input=pipe, terminal_output=DummyOutput())
            screens.append(screen)
            return screen

        monkeypatch.setattr(ui, "TerminalScreen", factory)
        task = asyncio.create_task(ui.interactive(FakeAgent(), display))
        try:
            await until(lambda: screens and screens[0].app.is_running)
            pipe.send_text("work\r")
            await until(lambda: started)
            pipe.send_text("image.png\r")
            await until(lambda: display.pending_images == 1)
            pipe.send_text("/compact snapcompact\r")
            await until(lambda: display.pending == 1)
            assert not compactions
            assert display.pending_images == 1
            release.set()
            await until(lambda: compactions)
            assert compactions == ["snapcompact"]
            assert display.pending_images == 1
            pipe.send_text("/exit\r")
            await asyncio.wait_for(task, 3)
        finally:
            if not task.done():
                screens[0].app.exit()
                await task


@pytest.mark.parametrize("vision", [True, False, "false", None])
async def test_served_vision_capability_is_explicit_and_resets_on_model_switch(agent, vision):
    import httpx2

    from logician.provider import Provider

    provider = Provider(agent.config)
    await provider.client.aclose()
    capability = {"vision": vision}

    def handler(request):
        return httpx2.Response(200, json={"modalities": capability,
                                         "default_generation_settings": {"n_ctx": 32768}})

    provider.client = httpx2.AsyncClient(transport=httpx2.MockTransport(handler))
    try:
        await provider.initialize()
        assert provider.supports_vision is (vision if type(vision) is bool else None)
        capability.clear()
        provider.context_limit = None
        provider.model = "different-model"
        await provider.initialize()
        assert provider.supports_vision is None
    finally:
        await provider.close()


async def test_bitmap_pass_respects_global_image_budget(agent):
    older = {"role": "user", "content": "historical result; " * 7000}
    agent.session.append([older])
    picture = io.BytesIO()
    Image.new("RGB", (4, 3), "red").save(picture, format="PNG")
    image = ImageStore(agent.config.state_dir).add_bytes(picture.getvalue())
    for count in [4, 4, 4, 2]:
        agent.session.append([{"role": "user", "content": "recent image observation", "images": [image] * count}])
    keep = {group["id"] for group in agent.session.groups[1:]}
    before = agent.session.messages[:]
    with pytest.raises(ValueError, match="context image limit"):
        await agent._snap_compact([older], keep)
    assert agent.session.messages == before
    assert agent.session.pending_rollback is None
