"""Offline Seed3D contract/state-machine tests. No paid requests."""
import asyncio
from copy import deepcopy
from types import SimpleNamespace

import httpx
import pytest

from backend.app.core.config import Settings
from backend.app.schemas.seed3d import (
    SEED3D_DEFAULT_CONFIG, SEED3D_REFERENCE_ROLES, SEED3D_FILE_FORMATS, SEED3D_FACE_RANGES,
)
from backend.app.services.seed3d import (
    Seed3DClient, Seed3DError, build_seed3d_request, validate_reference_metadata,
)


def params(count=1):
    return {**SEED3D_DEFAULT_CONFIG, "reference_image_roles": list(SEED3D_REFERENCE_ROLES[:count])}


def settings():
    return Settings(ark_api_key="offline-secret", ark_seed3d_poll_interval_seconds=1)


@pytest.mark.parametrize("count", [1, 6])
@pytest.mark.parametrize("file_format", SEED3D_FILE_FORMATS)
@pytest.mark.parametrize("quality", ["low", "medium", "high", "xhigh", "ultra"])
def test_wire_contract(count, file_format, quality):
    value = {**params(count), "file_format": file_format, "geometry_quality": quality, "texture_resolution": "8K"}
    payload = build_seed3d_request(value, [f"https://images.example/{i}" for i in range(count)])
    assert payload["texture"] is True
    assert payload["texture_resolution"] == "8k"
    assert payload["geometry_quality"] == quality
    assert payload["file_format"] == file_format
    assert "subdivision_level" not in payload
    assert payload["content"][0] == {
        "type": "image_url", "image_url": {"url": "https://images.example/0"},
        "role": "front_view",
    }


def test_white_and_transfer_send_only_mode_specific_fields():
    image = "https://images.example/x"
    mesh = "https://assets.example/mesh.glb?temporary=true"
    content = [{"type": "image_url", "image_url": {"url": image}, "role": "front_view"}]
    options = {
        **params(), "geometry_quality": "high", "geometry_detail": "smooth", "face": 30000,
        "preserve_uv": True, "subdivision_level": 2,
    }
    assert build_seed3d_request({**options, "task_mode": "image_to_mesh", "file_format": "stl"}, [image]) == {
        "model": options["model"], "content": content, "file_format": "stl", "texture": False,
        "geometry_quality": "high", "geometry_detail": "smooth", "face": 30000,
    }
    assert build_seed3d_request({**options, "task_mode": "mesh_to_texture"}, [image], mesh_url=mesh) == {
        "model": options["model"], "content": [
            {"type": "file_url", "file_url": {"url": mesh}, "role": "mesh_to_texture"}, *content,
        ],
        "file_format": "glb", "texture_resolution": "4k", "preserve_uv": True,
    }
    transfer = {**params(), "task_mode": "mesh_to_texture"}
    assert build_seed3d_request(transfer, [image], mesh_url=mesh)["preserve_uv"] is False
    with pytest.raises(Seed3DError, match="requires a GLB"):
        build_seed3d_request(transfer, [image])
    with pytest.raises(Seed3DError, match="STL"):
        build_seed3d_request({**transfer, "file_format": "stl"}, [image], mesh_url=mesh)


@pytest.mark.parametrize(("quality", "range_"), SEED3D_FACE_RANGES.items())
def test_face_boundaries_and_detail_availability(quality, range_):
    low, high = range_
    value = {**params(), "geometry_quality": quality, "geometry_detail": "smooth"}
    image = ["https://images.example/x"]
    for face in (low, high):
        built = build_seed3d_request({**value, "face": face}, image)
        assert built["face"] == face
        assert ("geometry_detail" in built) == (quality in {"high", "xhigh", "ultra"})
    for face in (low - 1, high + 1):
        with pytest.raises(Seed3DError, match="目标面数"):
            build_seed3d_request({**value, "face": face}, image)


@pytest.mark.parametrize("roles", [[], ["back_view"], ["front_view", "front_view"], ["front_view", None]])
def test_roles_invalid_at_wire_boundary(roles):
    with pytest.raises(Seed3DError):
        build_seed3d_request({**params(), "reference_image_roles": roles}, ["https://images.example/x"] * len(roles))


@pytest.mark.parametrize("changes", [
    {"file_format": "stl"}, {"geometry_quality": "extreme"},
    {"model": "old-model"}, {"texture_resolution": "8k"},
])
def test_unsupported_options_rejected(changes):
    with pytest.raises(Seed3DError):
        build_seed3d_request({**params(), **changes}, ["https://images.example/x"])


@pytest.mark.parametrize("metadata,size,mime,valid", [
    ({"width": 300, "height": 300}, 100, "image/png", True),
    ({"width": 6000, "height": 2400}, 30 * 1024 * 1024 - 1, "image/tiff", True),
    ({"width": 6001, "height": 3000}, 100, "image/png", False),
    ({"width": 300, "height": 1000}, 100, "image/png", False),
    ({"width": 300, "height": 300}, 30 * 1024 * 1024, "image/png", False),
    ({}, 100, "image/png", False),
    ({"width": 300, "height": 300}, None, "image/png", False),
    ({"width": 300, "height": 300}, 100, "video/mp4", False),
])
def test_image_metadata_constraints(metadata, size, mime, valid):
    asset = SimpleNamespace(metadata=metadata, size_bytes=size, mime_type=mime)
    if valid:
        validate_reference_metadata(asset)
    else:
        with pytest.raises(Seed3DError):
            validate_reference_metadata(asset)


def run_adapter(handler, *, monkeypatch, cancel=lambda: False):
    states, sleeps = [], []

    async def sleep(seconds):
        sleeps.append(seconds)

    monkeypatch.setattr("backend.app.services.seed3d.asyncio.sleep", sleep)

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
            return await Seed3DClient(settings(), client=http).generate(
                params(), ["https://images.example/private?signature=secret"],
                save_state=lambda value: states.append(deepcopy(value)), canceled=cancel,
            )
    return run, states, sleeps


def test_submission_once_polling_usage_and_sanitized_state(monkeypatch):
    calls = []
    statuses = iter(["queued", "running", "succeeded"])

    def handler(request):
        calls.append(request.method)
        if request.method == "POST":
            return httpx.Response(200, json={"id": "provider-1"})
        return httpx.Response(200, json={
            "status": next(statuses),
            "content": {"file_url": "https://files.example/result.zip?signature=secret"},
            "usage": {"total_tokens": 30, "completion_tokens_details": {
                "geometry_tokens": 10, "texture_tokens": 20, "secret": "no",
            }, "raw": "private"},
        })
    run, states, sleeps = run_adapter(handler, monkeypatch=monkeypatch)
    result = asyncio.run(run())
    assert calls == ["POST", "GET", "GET", "GET"]
    assert result.usage == {"total_tokens": 30, "completion_tokens_details": {"geometry_tokens": 10, "texture_tokens": 20}}
    assert states[0] == {"submission_status": "submitting"}
    assert states[-1]["provider_task_id"] == "provider-1"
    assert "secret" not in repr(states)
    assert sleeps == [1, 1]


@pytest.mark.parametrize("kind", ["timeout", "missing_id", "invalid_json", "server_error"])
def test_unknown_submission_is_durable_and_never_retried(monkeypatch, kind):
    calls = []

    def handler(request):
        calls.append(request.method)
        if kind == "timeout":
            raise httpx.ReadTimeout("https://private?secret=key", request=request)
        if kind == "invalid_json":
            return httpx.Response(200, text="secret invalid")
        return httpx.Response(500 if kind == "server_error" else 200, json={})
    run, states, _ = run_adapter(handler, monkeypatch=monkeypatch)
    with pytest.raises(Seed3DError) as caught:
        asyncio.run(run())
    assert caught.value.code == "submission_unknown"
    assert "secret" not in str(caught.value)
    assert states[-1]["submission_status"] == "unknown"
    assert calls == ["POST"]


@pytest.mark.parametrize("status,code", [
    ("failed", "provider_failed"), ("cancelled", "provider_cancelled"),
    ("expired", "timeout"), ("unrecognized", "unknown_status"), ("succeeded", "missing_output"),
])
def test_terminal_and_unknown_states(monkeypatch, status, code):
    def handler(request):
        return httpx.Response(200, json={"id": "task-1"} if request.method == "POST" else {"status": status})
    run, states, _ = run_adapter(handler, monkeypatch=monkeypatch)
    with pytest.raises(Seed3DError) as caught:
        asyncio.run(run())
    assert caught.value.code == code
    assert states[-1]["provider_task_id"] == "task-1"


@pytest.mark.parametrize("code", [401, 403, 404])
def test_polling_authorization_errors_stop_immediately(monkeypatch, code):
    calls = []
    def handler(request):
        calls.append(request.method)
        return httpx.Response(200, json={"id": "task-1"}) if request.method == "POST" else httpx.Response(code)
    run, _, sleeps = run_adapter(handler, monkeypatch=monkeypatch)
    with pytest.raises(Seed3DError, match="status query failed"):
        asyncio.run(run())
    assert calls == ["POST", "GET"] and not sleeps


def test_get_retries_bounded_and_retry_after_honored(monkeypatch):
    calls = []
    def handler(request):
        calls.append(request.method)
        if request.method == "POST":
            return httpx.Response(200, json={"id": "task-1"})
        return httpx.Response(429, headers={"Retry-After": "9"})
    run, _, sleeps = run_adapter(handler, monkeypatch=monkeypatch)
    with pytest.raises(Seed3DError, match="retry limit"):
        asyncio.run(run())
    assert calls.count("POST") == 1 and calls.count("GET") == 6
    assert sleeps == [9] * 5


def test_cancellation_after_post_retains_id_without_get(monkeypatch):
    calls = []
    def handler(request):
        calls.append(request.method)
        return httpx.Response(200, json={"id": "task-1"})
    run, states, _ = run_adapter(handler, monkeypatch=monkeypatch, cancel=lambda: bool(calls))
    with pytest.raises(Seed3DError) as caught:
        asyncio.run(run())
    assert caught.value.code == "canceled"
    assert calls == ["POST"] and states[-1]["provider_task_id"] == "task-1"


def test_explicit_creation_rejection_is_not_unknown_and_logs_safe_identifiers(monkeypatch, caplog):
    def handler(request):
        return httpx.Response(400, headers={"x-request-id": "request-safe"}, json={
            "error": {"code": "InvalidParameter", "message": "https://private?secret=key"},
        })
    run, states, _ = run_adapter(handler, monkeypatch=monkeypatch)
    with caplog.at_level("INFO"), pytest.raises(Seed3DError) as caught:
        asyncio.run(run())
    assert caught.value.code == "submission_rejected"
    assert caught.value.request_id == "request-safe"
    assert states[-1]["submission_status"] == "rejected"
    assert states[-1]["provider_error_code"] == "InvalidParameter"
    events = [getattr(record, "structured_context", {}) for record in caplog.records]
    assert any(event.get("provider_error_code") == "InvalidParameter" for event in events)
    assert "https://private" not in repr(events)
    assert "offline-secret" not in repr(events)


def test_network_get_retry_does_not_resubmit(monkeypatch):
    calls = []
    def handler(request):
        calls.append(request.method)
        if request.method == "POST":
            return httpx.Response(200, json={"id": "task-1"})
        if calls.count("GET") == 1:
            raise httpx.ConnectError("private network failure", request=request)
        return httpx.Response(200, json={"status": "succeeded", "content": {"file_url": "https://files.example/model.zip"}})
    run, _, sleeps = run_adapter(handler, monkeypatch=monkeypatch)
    asyncio.run(run())
    assert calls == ["POST", "GET", "GET"] and sleeps == [1]


def test_submission_timeout_and_poll_timeout_are_distinct(monkeypatch):
    async def scenario(during_post):
        states = []
        async def handler(request):
            if during_post or request.method == "GET":
                await asyncio.sleep(1)
            return httpx.Response(200, json={"id": "task-1"})
        config = settings().model_copy(update={"ark_seed3d_timeout_seconds": 0.01})
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
            with pytest.raises(Seed3DError) as caught:
                await Seed3DClient(config, client=http).generate(
                    params(), ["https://images.example/reference"],
                    save_state=states.append, canceled=lambda: False,
                )
        assert caught.value.code == ("submission_unknown" if during_post else "timeout")
        assert states[-1]["submission_status"] == ("unknown" if during_post else "submitted")
    asyncio.run(scenario(True))
    asyncio.run(scenario(False))
