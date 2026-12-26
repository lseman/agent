from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

from logician.job_monitor import JobMonitor


async def test_session_change_discards_late_listing_and_old_controls():
    current = SimpleNamespace(directory="first", list=AsyncMock(), stop=AsyncMock())
    first = current
    display = Mock()
    jobs = JobMonitor(lambda: current, display)
    first.list.return_value = [{"job_id": "job", "state": "running"}]
    await jobs.refresh()
    assert jobs.remaining() == ["job"]

    async def switch():
        nonlocal current
        current = SimpleNamespace(directory="second", list=AsyncMock(return_value=[]))
        return [{"job_id": "job", "state": "exited"}]

    first.list.side_effect = switch
    await jobs.refresh()
    assert not jobs.remaining()
    assert jobs.rows() == []
    display.console.print.assert_not_called()
    jobs.launch("stop", "job", first)
    await jobs.close()
    first.stop.assert_not_called()


async def test_polling_redraws_only_changed_visible_rows():
    store = SimpleNamespace(directory="first", list=AsyncMock(return_value=[]))
    display = Mock()
    monitor = JobMonitor(lambda: store, display)
    redraw = display.screen.invalidate
    await monitor.refresh()
    redraw.assert_not_called()
    jobs = [{"job_id": str(i), "state": "running", "command": "test"} for i in range(4)]
    store.list.return_value = jobs
    await monitor.refresh()
    redraw.assert_called_once()
    jobs[0]["elapsed"] = 10
    jobs[3]["command"] = "hidden"
    await monitor.refresh()
    redraw.assert_called_once()
    jobs[0]["command"] = "new"
    await monitor.refresh()
    assert redraw.call_count == 2
    store.list.return_value = []
    await monitor.refresh()
    assert redraw.call_count == 3
