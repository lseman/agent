"""Pinned upstream fixtures, native PNG preservation, archive budgets and setup."""

import base64
import hashlib
import json
from pathlib import Path

import pytest

from logician import editable
from logician.config import validate
from logician.images import ARCHIVE_NAME, ImageStore
from logician.snapcompact import HEADER, build_archive, expand_archives, read_archive
from logician.snapcompact_native import binary, render
from logician.snapcompact_text import normalize, renderable, resolve_shape, serialize_conversation

ORACLE = json.loads((Path(__file__).parent / "fixtures/snapcompact_upstream.json").read_text())


@pytest.mark.parametrize("case", ORACLE["normalization"], ids=lambda c: c["name"])
def test_normalization_matches_pinned_upstream(case):
    assert normalize(case["text"]) == case["normalized"]


def test_conversation_scope_and_tool_caps_match_upstream():
    case = ORACLE["serialization"]
    assert serialize_conversation(case["logician_messages"]) == case["serialized"]
    assert "ch elided" in case["serialized"]


@pytest.mark.parametrize("case", ORACLE["data_urls"])
def test_atomic_data_url_elision_matches_upstream(case):
    assert serialize_conversation([{"role": "tool", "tool_call_id": "x", "content": case["text"]}]) == case["serialized"]


def test_shape_selection_uses_wire_default_and_cjk_grid():
    assert resolve_shape("plain text")["variant"] == "8on22-bw"
    assert resolve_shape("漢字" * 10)["variant"] == "cjk16-bw"
    shape = resolve_shape("漢字" * 10, "11on16-bw", 1024)
    assert shape["variant"] == "11on16-bw" and shape["frame_size"] == 1024
    assert shape["wide_cells"] and shape["detail"] == "original"


@pytest.mark.parametrize("setting", [{"snapcompact_shape": "invalid"}, {"snapcompact_frame_size": True},
                                      {"snapcompact_frame_size": 2577}, {"snapcompact_frame_size": 63}])
def test_invalid_render_settings_stop_startup(setting):
    with pytest.raises(ValueError):
        validate(setting)


def require_renderer(state_dir):
    try:
        return binary(state_dir)
    except ValueError:
        pytest.skip("Build optional renderer with make snapcompact")


def test_native_png_and_detail_hint_survive_storage_and_provider_conversion(tmp_path):
    require_renderer(tmp_path)
    geometry = resolve_shape("hello world", frame_size=2576)
    result = render(renderable(normalize("hello world")), geometry, tmp_path, 1)
    raw = base64.b64decode(result["frames"][0])
    store = ImageStore(tmp_path)
    reference = store.add_frame(raw, name="SnapCompact page 1/1", detail="original", estimated_tokens=100)
    assert reference["width"] == 2576  # No generic attachment downscaling to 2048.
    assert store.read(reference)[0] == raw
    normalized = store.normalize([reference], tmp_path)[0]
    assert normalized == reference
    converted = store.request_messages([{"role": "user", "content": "read", "images": [normalized]}])
    image_url = converted[0]["content"][-1]["image_url"]
    assert image_url["detail"] == "original"
    assert base64.b64decode(image_url["url"].split(",", 1)[1]) == raw


def test_generated_archive_budget_does_not_expand_ordinary_draft_limit(tmp_path):
    require_renderer(tmp_path)
    rendered = render("archive", resolve_shape("archive"), tmp_path, 1)
    store = ImageStore(tmp_path)
    image = store.add_frame(base64.b64decode(rendered["frames"][0]), name="SnapCompact page 1/1",
                            detail="original", estimated_tokens=100)
    with pytest.raises(ValueError, match="four images"):
        store.normalize([image] * 5, tmp_path)
    message = {"role": "user", "name": ARCHIVE_NAME, "content": "archive", "images": [image] * 5}
    assert len(editable.parse(json.dumps([message]).encode(), tmp_path, tmp_path)[0]["images"]) == 5
    message["images"] = [image] * 17
    with pytest.raises(ValueError, match="budget"):
        editable.parse(json.dumps([message]).encode(), tmp_path, tmp_path)


def test_v1_archive_migrates_to_original_text_without_needing_images(tmp_path):
    raw = json.dumps({"version": 1, "text": "old task", "images": []}).encode()
    digest = hashlib.sha256(raw).hexdigest()
    folder = tmp_path / "archives"
    folder.mkdir()
    (folder / (digest + ".json")).write_bytes(raw)
    legacy = {"role": "user", "content": f"{HEADER}{digest}]\nlegacy archive", "images": []}
    assert read_archive(legacy, tmp_path)["version"] == 1
    snapshot = build_archive([legacy, {"role": "user", "content": "new task"}], tmp_path)
    source = read_archive(snapshot, tmp_path)
    assert source["version"] == 2
    assert "old task" in source["text"] and "new task" in source["text"]
    assert len(expand_archives([snapshot], tmp_path)) == 2


def test_missing_renderer_is_explicit_and_plain_text_archive_still_works(tmp_path, monkeypatch):
    monkeypatch.setenv("LOGICIAN_SNAPCOMPACT_NATIVE", str(tmp_path / "missing"))
    with pytest.raises(ValueError, match="renderer binary"):
        build_archive([{"role": "user", "content": "archive data; " * 3000}], tmp_path)
    short = build_archive([{"role": "user", "content": "short archived context"}], tmp_path)
    assert not short["images"]
    assert read_archive(short, tmp_path)["text"]


@pytest.mark.parametrize("metadata", [{"detail": []}, {"estimated_tokens": -1},
                                       {"estimated_tokens": True}, {"detail": "unknown"}])
def test_untrusted_image_render_metadata_is_rejected(tmp_path, metadata):
    with pytest.raises(ValueError):
        ImageStore(tmp_path).normalize([{"id": "0" * 64 + ".png", **metadata}], tmp_path)
