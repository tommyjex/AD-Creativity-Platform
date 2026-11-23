from __future__ import annotations

import asyncio
import json
import logging

import httpx
import pytest
from byteplussdkarkruntime import Ark
from pydantic import ValidationError
from test_modelark import _settings

from backend.app.core.logging import JsonStdoutFormatter, log_context
from backend.app.core.tls_logging import TlsLogHandler
from backend.app.services.modelark import (
    BytePlusModelArkAdapter,
    MockModelArkAdapter,
    ModelArkProviderError,
    SeedanceVideoGenerationRequest,
)

FLASH = "doubao-seedance-2-5-flash-261115"


def flash_request(**changes):
    return SeedanceVideoGenerationRequest(
        **{
            "model": FLASH,
            "generation_mode": "multimodal_reference",
            "prompt": "private-prompt",
            "reference_image_urls": ["https://media.test/z.png?signature=private"],
            "reference_video_urls": ["https://media.test/z.mp4?signature=private"],
            "reference_audio_urls": ["https://media.test/z.mp3?signature=private"],
            "duration_seconds": 30,
            "resolution": "720p",
            "aspect_ratio": "16:9",
            "generate_audio": False,
            **changes,
        }
    )


@pytest.mark.parametrize(
    "mode,task_type",
    [
        ("text_to_video", "generate"),
        ("first_frame", "generate"),
        ("first_last_frame", "generate"),
        ("multimodal_reference", "generate"),
        ("multimodal_reference", "edit"),
        ("multimodal_reference", "extend"),
    ],
)
@pytest.mark.parametrize(
    "resolution,duration", [("480p", 4), ("720p", 30), ("720p", -1)]
)
def test_real_sdk_flash_request_body_roles_and_metadata(
    mode, task_type, resolution, duration
):
    captured = []

    def handler(request):
        captured.append(request)
        if request.method == "POST":
            return httpx.Response(200, json={"id": "offline-task"})
        return httpx.Response(
            200,
            json={
                "id": "offline-task",
                "status": "succeeded",
                "content": {
                    "video_url": "https://output.test/video.mp4",
                    "last_frame_url": "https://output.test/last.png",
                },
            },
        )

    references = {
        f"reference_{kind}_urls": [
            f"https://media.test/z.{ext}",
            f"https://media.test/a.{ext}",
        ]
        for kind, ext in [("image", "png"), ("video", "mp4"), ("audio", "mp3")]
    }
    changes = {
        "generation_mode": mode,
        "task_type": task_type,
        "resolution": resolution,
        "duration_seconds": duration,
        **references,
    }
    if mode != "multimodal_reference":
        changes.update({key: [] for key in references})
    if mode in {"first_frame", "first_last_frame"}:
        changes["first_frame_url"] = "https://media.test/first.png"
    if mode == "first_last_frame":
        changes["last_frame_url"] = "https://media.test/last.png"
    domain_request = flash_request(**changes)
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        ark = Ark(api_key="offline-only", http_client=client, max_retries=0)
        adapter = BytePlusModelArkAdapter(_settings(), client=ark)
        real = asyncio.run(adapter.generate_seedance_video(domain_request))
    mock = asyncio.run(
        MockModelArkAdapter(_settings()).generate_seedance_video(domain_request)
    )

    assert [(req.method, req.url.path) for req in captured] == [
        ("POST", "/api/v3/contents/generations/tasks"),
        ("GET", "/api/v3/contents/generations/tasks/offline-task"),
    ]
    body = json.loads(captured[0].content)
    assert body["model"] == FLASH
    assert body["resolution"] == resolution
    assert body["duration"] == (-1 if task_type != "generate" else duration)
    assert body["ratio"] == ("adaptive" if task_type != "generate" else "16:9")
    assert body["generate_audio"] is False
    assert body["return_last_frame"] is True
    assert body["watermark"] is False
    assert "draft" not in body
    assert "task_type" not in body
    expected = [{"type": "text", "text": "private-prompt"}]
    for url, role in [
        (domain_request.first_frame_url, "first_frame"),
        (domain_request.last_frame_url, "last_frame"),
    ]:
        if url:
            expected.append(
                {"type": "image_url", "image_url": {"url": url}, "role": role}
            )
    for kind in ("image", "video", "audio"):
        expected.extend(
            {
                "type": f"{kind}_url",
                f"{kind}_url": {"url": url},
                "role": f"reference_{kind}",
            }
            for url in getattr(domain_request, f"reference_{kind}_urls")
        )
    assert body["content"] == expected
    for key in (
        "model",
        "generation_mode",
        "task_type",
        "resolution",
        "duration_seconds",
        "aspect_ratio",
        "generate_audio",
        "uses_first_frame",
        "uses_last_frame",
        "reference_image_count",
        "reference_video_count",
        "reference_audio_count",
    ):
        assert real.metadata[key] == mock.metadata[key]
    assert real.metadata["task_type"] == task_type
    assert real.last_frame_url == "https://output.test/last.png"


@pytest.mark.parametrize("kind,limit", [("image", 10), ("video", 5), ("audio", 5)])
def test_provider_enforces_flash_counts_without_truncation(kind, limit):
    urls = [f"https://media.test/{index}" for index in range(limit)]
    request = flash_request(**{f"reference_{kind}_urls": urls})
    assert getattr(request, f"reference_{kind}_urls") == urls
    with pytest.raises(ValidationError, match=f"reference {kind}s"):
        flash_request(**{f"reference_{kind}_urls": [*urls, "https://media.test/extra"]})


@pytest.mark.parametrize(
    "changes",
    [
        {"resolution": "1080p"},
        {"resolution": "4k"},
        {"duration_seconds": 3},
        {"duration_seconds": 31},
        {"duration_seconds": True},
        {"model": "doubao-seedance-2-5-flash"},
    ],
)
def test_provider_rejects_invalid_flash_params(changes):
    with pytest.raises(ValidationError):
        flash_request(**changes)


def test_flash_pure_audio_is_supported_but_20_remains_restricted():
    request = flash_request(
        reference_image_urls=[], reference_video_urls=[], prompt=None
    )
    assert request.reference_audio_urls
    with pytest.raises(ValidationError, match="require an image or video"):
        flash_request(
            model="doubao-seedance-2-0-fast-260128",
            duration_seconds=15,
            reference_image_urls=[],
            reference_video_urls=[],
        )


def test_provider_accepts_all_twenty_flash_references_in_original_order():
    urls = {
        f"reference_{kind}_urls": [
            f"https://media.test/{limit - i}" for i in range(limit)
        ]
        for kind, limit in [("image", 10), ("video", 5), ("audio", 5)]
    }
    request = flash_request(**urls)
    assert sum(len(getattr(request, key)) for key in urls) == 20
    assert all(getattr(request, key) == value for key, value in urls.items())


@pytest.mark.parametrize("fail", [False, True])
def test_flash_safe_tls_request_and_local_json_logs(fail, caplog):
    class Sink:
        def __init__(self):
            self.events = []

        def emit(self, payload):
            self.events.append(payload)

    sink = Sink()
    formatter = JsonStdoutFormatter(service="offline-test", environment="test")
    handler = TlsLogHandler(sink, formatter)
    root = logging.getLogger()
    root.addHandler(handler)
    caplog.set_level(logging.INFO, logger="backend.app.services.modelark")

    def transport(request):
        if fail:
            return httpx.Response(
                400,
                json={
                    "error": {
                        "code": "InvalidParameter",
                        "message": "private-prompt https://media.test/z.mp3?signature=private",
                    }
                },
            )
        if request.method == "POST":
            return httpx.Response(200, json={"id": "offline-task"})
        return httpx.Response(
            200,
            json={
                "status": "succeeded",
                "content": {"video_url": "https://output.test/video.mp4"},
            },
        )

    try:
        with httpx.Client(transport=httpx.MockTransport(transport)) as client:
            adapter = BytePlusModelArkAdapter(
                _settings(),
                client=Ark(api_key="offline-only", http_client=client, max_retries=0),
            )
            with log_context(
                pipeline_id="pipeline-safe", run_id="run-safe", task_id="task-safe"
            ):
                if fail:
                    with pytest.raises(ModelArkProviderError):
                        asyncio.run(adapter.generate_seedance_video(flash_request()))
                else:
                    asyncio.run(adapter.generate_seedance_video(flash_request()))
    finally:
        root.removeHandler(handler)
    request_event = next(
        event for event in sink.events if event["event"] == "seedance.request"
    )
    parameters = json.loads(request_event["output_text"])
    assert parameters["model"] == FLASH
    assert parameters["task_type"] == "generate"
    assert parameters["duration_seconds"] == 30
    assert parameters["resolution"] == "720p"
    assert parameters["reference_audio_count"] == 1
    assert request_event["task_id"] == "task-safe"
    formatted = "\n".join(
        formatter.format(record)
        for record in caplog.records
        if record.name == "backend.app.services.modelark"
    )
    assert FLASH in formatted
    assert "private-prompt" not in formatted
    assert "signature=private" not in formatted
    assert "offline-only" not in formatted
    assert "private-prompt" not in json.dumps(request_event)
    assert "https://" not in json.dumps(request_event)
    outcomes = [
        record.structured_outcome
        for record in caplog.records
        if getattr(record, "structured_event", None) == "seedance.generation"
    ]
    assert outcomes == ["started", "failed" if fail else "succeeded"]
