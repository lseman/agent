import pytest

from logician.images import MAX_BATCH_IMAGES
from logician.message_queue import MessageQueue


def test_steering_stops_at_explicit_follow_up_and_preserves_order():
    queue = MessageQueue()
    queue.running = True
    queue.submit("first", [])
    queue.submit("/queue second", [])
    queue.submit("third", [])
    assert queue.delivery(True) == "Queue"
    assert [item.text for item in queue.consume_steering(lambda item: None)] == ["first"]
    assert queue.take_back([]) == "third"
    assert queue.take_back([]) == "/queue second"
    assert queue.delivery(True) == "Steer"


def test_failed_journal_preserves_input():
    queue = MessageQueue()
    queue.running = True
    queue.submit("first", [])

    def fail(item):
        raise OSError("disk full")

    with pytest.raises(OSError):
        list(queue.consume_steering(fail))
    assert queue.next_message().text == "first"


def test_take_back_preserves_images_on_overflow_and_rejects_stale_clicks():
    queue = MessageQueue()
    queue.running = True
    images = [{"name": "photo"}]
    queue.submit("/compact", images)
    assert images and not queue.can_interrupt(queue.next_message())
    queue.submit("describe", images)
    first = next(queue.preview())
    assert queue.can_interrupt(first) and not images
    with pytest.raises(ValueError):
        queue.take_back([{}] * MAX_BATCH_IMAGES)
    assert queue.take_back(images) == "describe"
    assert images == [{"name": "photo"}]
    queue.submit("describe", images)
    assert not queue.can_interrupt(first)
