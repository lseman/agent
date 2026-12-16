import base64
import io
import json
from types import SimpleNamespace

import httpx2
import pytest
from PIL import Image

from logician.agent import Agent
from logician.images import ImageStore
from logician.provider import Provider
from logician.session import Session
from logician.shell import Shell


def png(color="red", size=(16, 12)):
    output = io.BytesIO()
    Image.new("RGB", size, color).save(output, format="PNG")
    return output.getvalue()


def test_image_is_validated_normalized_deduplicated_and_survives_source_deletion(tmp_path):
    source = tmp_path / "source.png"
    source.write_bytes(png(size=(3000, 1500)))
    store = ImageStore(tmp_path / "state")
    image = store.add_file(source, tmp_path)
    assert (image["width"], image["height"]) == (2048, 1024)
    assert image["mime_type"] == "image/png"
    same = store.add_file(source, tmp_path)
    assert same["id"] == image["id"]
    source.unlink()
    assert store.read(image)[1] == "image/png"
    assert len(list(store.directory.iterdir())) == 1


def test_image_orientation_is_applied(tmp_path):
    output = io.BytesIO()
    exif = Image.Exif()
    exif[274] = 6
    Image.new("RGB", (20, 10), "blue").save(output, format="JPEG", exif=exif)
    image = ImageStore(tmp_path).add_bytes(output.getvalue())
    assert (image["width"], image["height"]) == (10, 20)


def test_invalid_images_ids_and_missing_assets_are_rejected(tmp_path):
    store = ImageStore(tmp_path)
    with pytest.raises(ValueError):
        store.add_bytes(b"not an image")
    with pytest.raises(ValueError):
        store.add_base64("not base64", "image/png")
    with pytest.raises(ValueError):
        store.read({"id": "../../secret"})
    image = store.add_bytes(png())
    (store.directory / image["id"]).write_bytes(b"corrupt")
    with pytest.raises(ValueError, match="corrupt"):
        store.read(image)


async def test_provider_sends_pixels_as_image_parts_without_polluting_the_journal_metadata(tmp_path):
    store = ImageStore(tmp_path)
    image = store.add_bytes(png(), name="example.png")
    provider = Provider(SimpleNamespace(base_url="http://local/v1", api_key="local", model="vision",
                                        state_dir=tmp_path))
    requests = []

    def handler(request):
        requests.append(json.loads(request.content))
        data = {"choices": [{"delta": {"content": "red"}, "finish_reason": "stop"}]}
        return httpx2.Response(200, headers={"content-type": "text/event-stream"},
                               content=f"data: {json.dumps(data)}\n\ndata: [DONE]\n\n".encode())

    await provider.client.aclose()
    provider.client = httpx2.AsyncClient(transport=httpx2.MockTransport(handler))
    original = {"role": "user", "content": "Describe", "images": [image]}
    try:
        result = await provider.complete([original], [], lambda *args, **kwargs: None)
        assert result["content"] == "red"
        message = requests[0]["messages"][0]
        assert "images" not in message
        part = next(part for part in message["content"] if part["type"] == "image_url")
        encoded = part["image_url"]["url"].split(",", 1)[1]
        assert base64.b64decode(encoded) == store.read(image)[0]
        assert original["images"] == [image]
    finally:
        await provider.close()


async def test_user_images_are_journaled_and_recoverable_on_fork(tmp_path):
    store = ImageStore(tmp_path)
    image = store.add_bytes(png())
    session = Session(tmp_path, tmp_path)
    shell = Shell(tmp_path, lambda *args, **kwargs: None)

    class Provider:
        async def complete(self, messages, tools, emit):
            assert messages[-1]["images"][0]["id"] == image["id"]
            return {"role": "assistant", "content": "A red image."}

    agent = Agent(SimpleNamespace(workspace=tmp_path, state_dir=tmp_path, max_turns=1),
                  session, Provider(), shell, lambda *args, **kwargs: None)
    try:
        await agent.run("Describe it", images=[image])
        assert "data:image" not in session.path.read_text()
        branch = session.fork("images")
        try:
            assert branch.messages[0]["images"] == [image]
            assert store.read(branch.messages[0]["images"][0])
        finally:
            branch.close()
    finally:
        await shell.close()
        session.close()


async def test_reasoning_effort_is_sent_only_when_configured(tmp_path):
    provider = Provider(SimpleNamespace(base_url="http://local/v1", api_key="local", model="test",
                                        reasoning_effort="none", state_dir=tmp_path))
    requests = []

    def handler(request):
        requests.append(json.loads(request.content))
        data = {"choices": [{"delta": {"content": "ok"}, "finish_reason": "stop"}]}
        return httpx2.Response(200, headers={"content-type": "text/event-stream"},
                               content=f"data: {json.dumps(data)}\n\ndata: [DONE]\n\n".encode())

    await provider.client.aclose()
    provider.client = httpx2.AsyncClient(transport=httpx2.MockTransport(handler))
    try:
        await provider.complete([], [], lambda *args, **kwargs: None)
        assert requests[-1]["reasoning_effort"] == "none"
        provider.reasoning_effort = "default"
        await provider.complete([], [], lambda *args, **kwargs: None)
        assert "reasoning_effort" not in requests[-1]
    finally:
        await provider.close()
