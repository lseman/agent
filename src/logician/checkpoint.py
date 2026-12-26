"""Coordinate file snapshots with tool execution and cancellation."""

import asyncio
import time
from contextlib import asynccontextmanager


class Checkpoints:
    def __init__(self):
        self._task = None

    @property
    def active(self) -> bool:
        return self._task is not None

    @asynccontextmanager
    async def capture(self, title, review, trace):
        if review is None:
            yield
            return
        if self._task is not None:
            raise RuntimeError("A file checkpoint is already active")

        async def start():
            began = time.monotonic()
            checkpoint = await asyncio.to_thread(review.start, title)
            if trace:
                trace.record("checkpoint", phase="start", elapsed_seconds=time.monotonic() - began)
            return checkpoint

        self._task = asyncio.create_task(start())
        try:
            yield
        finally:
            async def finish():
                # A cancelled coroutine cannot stop a filesystem worker. Drain it before
                # finishing the snapshot or allowing another task/session to start.
                checkpoint = await self._task
                began = time.monotonic()
                await asyncio.to_thread(review.finish, checkpoint)
                if trace:
                    trace.record("checkpoint", phase="finish", elapsed_seconds=time.monotonic() - began)

            cleanup = asyncio.create_task(finish())
            cancelled = False
            try:
                while not cleanup.done():
                    try:
                        await asyncio.shield(cleanup)
                    except asyncio.CancelledError:
                        cancelled = True
                cleanup.result()
                if cancelled:
                    raise asyncio.CancelledError
            finally:
                self._task = None

    async def wait(self):
        if self._task is not None:
            await asyncio.shield(self._task)
