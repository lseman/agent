from unittest.mock import AsyncMock, Mock

from logician.attachments import Attachments
from logician.images import MAX_BATCH_IMAGES


def test_prose_with_apostrophe_is_not_an_image_error(tmp_path):
    display = Mock()
    attachments = Attachments(tmp_path, display)
    assert not attachments.drop("What's next?", tmp_path)
    display.console.print.assert_not_called()


async def test_full_draft_does_not_read_clipboard(tmp_path):
    attachments = Attachments(tmp_path, Mock())
    attachments.items.extend([{}] * MAX_BATCH_IMAGES)
    read = AsyncMock()
    await attachments.paste(read)
    read.assert_not_awaited()
