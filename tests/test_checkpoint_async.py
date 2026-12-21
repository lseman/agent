"""Snapshots overlap inference, gate writes, and finish before cancellation exits."""

import asyncio
import threading

import pytest
from test_runtime import ScriptedProvider, make_agent, tool_call


class BlockingReview:
    available = False  # These tests exercise task checkpoints, not per-command diff snapshots.

    def __init__(self):
        self.started = threading.Event()
        self.release = threading.Event()
        self.finished = threading.Event()
        self.fail = False

    def start(self, title):
        self.started.set()
        if not self.release.wait(4):
            raise RuntimeError('Test did not release the snapshot')
        if self.fail:
            raise OSError('snapshot failed')
        return {'title': title}

    def finish(self, checkpoint):
        self.finished.set()


async def test_snapshot_does_not_block_inference_or_loop_but_first_tool_waits(tmp_path):
    requested, executed = asyncio.Event(), asyncio.Event()

    class Provider(ScriptedProvider):
        async def complete(self, *args):
            requested.set()
            return await super().complete(*args)

    agent = make_agent(tmp_path, Provider(tool_call('true'), {'role': 'assistant', 'content': 'Done'}))
    review = agent.review = BlockingReview()
    original = agent.shell.execute

    async def execute(arguments):
        assert review.release.is_set()
        executed.set()
        return await original(arguments)

    agent.shell.execute = execute
    task = asyncio.create_task(agent.run('work'))
    try:
        await asyncio.wait_for(requested.wait(), 1)
        assert await asyncio.to_thread(review.started.wait, 1)
        # An event-loop callback can still run while the filesystem worker waits.
        await asyncio.sleep(0)
        assert not executed.is_set() and not task.done()
        review.release.set()
        await asyncio.wait_for(task, 3)
        assert executed.is_set() and review.finished.is_set()
        assert agent._checkpoint_task is None
    finally:
        review.release.set()
        await asyncio.gather(task, return_exceptions=True)
        await agent.shell.close()
        agent.session.close()


async def test_repeated_cancellation_drains_snapshot_without_running_tools(tmp_path):
    requested = asyncio.Event()

    class Provider:
        async def complete(self, *args):
            requested.set()
            return tool_call('touch should-not-exist')

    agent = make_agent(tmp_path, Provider())
    review = agent.review = BlockingReview()
    task = asyncio.create_task(agent.run('work'))
    try:
        await asyncio.wait_for(requested.wait(), 1)
        assert await asyncio.to_thread(review.started.wait, 1)
        task.cancel()
        await asyncio.sleep(0.02)
        assert not task.done()
        task.cancel()
        review.release.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, 2)
        assert review.finished.is_set()
        assert not (tmp_path / 'should-not-exist').exists()
        assert agent._checkpoint_task is None
    finally:
        review.release.set()
        await asyncio.gather(task, return_exceptions=True)
        await agent.shell.close()
        agent.session.close()


async def test_failed_snapshot_prevents_first_command(tmp_path):
    agent = make_agent(tmp_path, ScriptedProvider(tool_call('touch should-not-exist')))
    review = agent.review = BlockingReview()
    review.fail = True
    review.release.set()
    try:
        with pytest.raises(OSError, match='snapshot failed'):
            await agent.run('work')
        assert not (tmp_path / 'should-not-exist').exists()
        assert agent._checkpoint_task is None
    finally:
        await agent.shell.close()
        agent.session.close()


async def test_final_snapshot_is_responsive_and_done_is_emitted_only_after_it_finishes(tmp_path):
    class FinishingReview(BlockingReview):
        def __init__(self):
            super().__init__()
            self.release.set()
            self.finishing = threading.Event()
            self.finish_release = threading.Event()

        def finish(self, checkpoint):
            self.finishing.set()
            if not self.finish_release.wait(4):
                raise RuntimeError('Test did not release the final snapshot')
            super().finish(checkpoint)

    agent = make_agent(tmp_path, ScriptedProvider({'role': 'assistant', 'content': 'Done'}))
    review = agent.review = FinishingReview()
    observed = []
    agent._emit_output = lambda event, **data: observed.append(event)
    task = asyncio.create_task(agent.run('work'))
    try:
        assert await asyncio.to_thread(review.finishing.wait, 1)
        await asyncio.sleep(0)
        assert not task.done() and 'done' not in observed
        review.finish_release.set()
        await asyncio.wait_for(task, 2)
        assert review.finished.is_set() and observed[-1] == 'done'
    finally:
        review.finish_release.set()
        await asyncio.gather(task, return_exceptions=True)
        await agent.shell.close()
        agent.session.close()
