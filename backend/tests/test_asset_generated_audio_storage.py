"""Mock provider/storage; real local FFprobe, memory and SQL repository coverage."""

import asyncio
import base64
import json
import logging
import shutil
import subprocess
import threading
from dataclasses import replace

import httpx
import pytest

from backend.app.core.logging import JsonStdoutFormatter
from backend.app.core.tls_logging import TlsLogHandler
from backend.app.repositories import InMemoryRepository
from backend.app.schemas import (
    AigcAssetDirection,
    AigcPipelineCreate,
    AigcPipelineDefinition,
    AigcPipelineRun,
    AigcPipelineRunNode,
    AigcPipelineTaskAttempt,
    AigcRunNodeStatus,
    AigcTaskType,
    AssetCreate,
    AssetType,
    Status,
    ToolAssetRole,
)
from backend.app.services.assets import (
    AigcGeneratedAudioAssetInput,
    AssetStorageService,
    DownloadedAsset,
    GeneratedAudioDownloader,
)
from backend.app.services.video_subtitle_grounding_media import RemoteVideoError
from backend.app.services.volc_audio import VolcAudioError, VolcAudioResult
from backend.tests.conftest import FakeObjectStorageClient
from backend.tests.test_volc_audio import wav_bytes


def seed(repository):
    definition = AigcPipelineDefinition.model_validate(
        {
            "nodes": [
                {
                    "id": "model",
                    "type": "audio_generation",
                    "position": {"x": 0, "y": 0},
                    "size": {"width": 280, "height": 200},
                    "config": {},
                }
            ],
            "edges": [],
        }
    )
    pipeline = repository.create_aigc_pipeline(
        AigcPipelineCreate(name="Audio", definition=definition)
    )
    run = repository.create_aigc_run(
        AigcPipelineRun(
            id="run-1",
            pipeline_id=pipeline.id,
            run_number=1,
            pipeline_revision=pipeline.revision,
            mode="full",
            definition_snapshot=definition,
        ),
        idempotency_key="audio-run-1",
        nodes=[
            AigcPipelineRunNode(
                node_id="model", included_in_plan=True, status=AigcRunNodeStatus.READY
            )
        ],
    )
    repository.create_aigc_task_attempt(
        AigcPipelineTaskAttempt(
            task_id="task-1",
            pipeline_id=pipeline.id,
            run_id=run.run.id,
            node_id="model",
            type=AigcTaskType.AUDIO_GENERATION,
            params={},
        ),
        idempotency_key="audio-task-1",
    )
    for asset_id in ("audio-1", "audio-2"):
        repository.create_asset(
            AssetCreate(
                id=asset_id,
                type=AssetType.UPLOADED_AUDIO,
                status=Status.SUCCEEDED,
                mime_type="audio/wav",
                tool_asset_role=ToolAssetRole.INPUT,
            )
        )
    return AigcGeneratedAudioAssetInput(
        result=VolcAudioResult(
            audio=base64.b64encode(wav_bytes()).decode(),
            url="https://temporary.example/a?signature=hidden",
            duration=1.5,
            original_duration=3.0,
            request_id="task-1",
            logid="log-1",
            generation_duration_ms=10,
        ),
        pipeline_id=pipeline.id,
        run_id=run.run.id,
        node_id="model",
        task_id="task-1",
        input_asset_ids={"reference_audios": ["audio-2", "audio-1"]},
    )


class FakeDownloader:
    def __init__(self, content=None):
        self.content = content if content is not None else wav_bytes()
        self.calls = []

    async def fetch(self, url, *, expected_mime_type=None):
        self.calls.append(url)
        return DownloadedAsset(
            self.content, "audio/mpeg"
        )  # Deliberately incorrect MIME.


def service(storage, downloader=None, **kwargs):
    return AssetStorageService(
        bucket="assets",
        public_endpoint="https://assets.example",
        client=storage,
        audio_downloader=downloader or FakeDownloader(),
        **kwargs,
    )


class _CapturingTlsSink:
    def __init__(self):
        self.events: list[dict] = []

    def emit(self, event):
        self.events.append(event)


def _install_capturing_tls(monkeypatch):
    # Route emit_tls_only_event through the real whitelist filter into a sink
    # double so the assertions cover exactly what would be shipped to TLS.
    sink = _CapturingTlsSink()
    monkeypatch.setattr(
        logging.getLogger(),
        "handlers",
        [
            TlsLogHandler(
                sink,
                JsonStdoutFormatter(service="audio-test", environment="test"),
            )
        ],
    )
    return sink


@pytest.fixture(params=["memory", "sql"])
def audio_repository(request):
    return (
        InMemoryRepository()
        if request.param == "memory"
        else request.getfixturevalue("mysql_repository")
    )


def test_durable_audio_and_atomic_trace(audio_repository, monkeypatch):
    repository = audio_repository
    data = seed(repository)
    storage = FakeObjectStorageClient()
    downloader = FakeDownloader()
    events = []
    monkeypatch.setattr(
        "backend.app.services.assets.audio_event",
        lambda *args, **kwargs: events.append(kwargs),
    )
    asset = asyncio.run(
        service(storage, downloader).store_aigc_generated_audio(repository, data)
    )
    assert asset.type == AssetType.GENERATED_AUDIO
    assert asset.mime_type == "audio/wav" and asset.object_key.endswith(".wav")
    assert asset.size_bytes == len(wav_bytes())
    assert storage.objects[asset.object_key] == wav_bytes()
    assert repository.get_asset(asset.id).id == asset.id
    assert asset.url.startswith("https://assets.example")
    assert not downloader.calls
    assert asset.metadata["duration_seconds"] == 0.1
    assert asset.metadata["duration"] == 1.5
    assert asset.metadata["original_duration"] == 3.0
    assert asset.metadata["provider_logid"] == "log-1"
    refs = repository.list_aigc_task_assets("task-1")
    assert [
        (ref.slot, ref.ordinal, ref.asset_id)
        for ref in refs
        if ref.direction.value == "input"
    ] == [
        ("reference_audios", 0, "audio-2"),
        ("reference_audios", 1, "audio-1"),
    ]
    assert any(ref.slot == "audio" and ref.asset_id == asset.id for ref in refs)
    combined = asset.model_dump_json() + json.dumps(events)
    assert "signature=hidden" not in combined
    assert data.result.audio not in combined
    assert events[-1]["outcome"] == "succeeded" and events[-1]["duration_ms"] >= 0


def test_url_fallback_uses_actual_content_and_missing_durations():
    repository = InMemoryRepository()
    data = seed(repository)
    downloader = FakeDownloader()
    data = replace(data, result=VolcAudioResult(url=data.result.url))
    asset = asyncio.run(
        service(FakeObjectStorageClient(), downloader).store_aigc_generated_audio(
            repository, data
        )
    )
    assert len(downloader.calls) == 1
    assert asset.mime_type == "audio/wav"
    assert (
        "duration" not in asset.metadata and "original_duration" not in asset.metadata
    )
    assert "temporary.example" not in asset.model_dump_json()


@pytest.mark.parametrize(
    "audio,expected",
    [
        ("bad", "invalid_audio_base64"),
        (base64.b64encode(b"not real media").decode(), "invalid_audio_media"),
    ],
)
def test_bad_audio_never_falls_back_or_creates_asset(audio, expected):
    repository = InMemoryRepository()
    data = seed(repository)
    storage = FakeObjectStorageClient()
    downloader = FakeDownloader()
    with pytest.raises(VolcAudioError) as captured:
        asyncio.run(
            service(storage, downloader).store_aigc_generated_audio(
                repository,
                replace(data, result=replace(data.result, audio=audio)),
            )
        )
    assert captured.value.code == expected
    assert not downloader.calls and not storage.puts
    assert not repository.list_aigc_task_assets("task-1")


@pytest.mark.parametrize("failure", ["upload", "database", "reference"])
def test_failure_cleans_objects_and_does_not_commit_success(
    audio_repository, monkeypatch, failure
):
    repository = audio_repository
    data = seed(repository)
    storage = FakeObjectStorageClient()
    if failure == "upload":

        def fail_put(**kwargs):
            storage.objects[kwargs["key"]] = kwargs["content"]
            raise RuntimeError("sensitive storage error")

        monkeypatch.setattr(storage, "put_object", fail_put)
    elif failure == "database":

        def fail_create(*args, **kwargs):
            raise RuntimeError("sensitive database error")

        monkeypatch.setattr(repository, "create_aigc_output_asset", fail_create)
    else:
        data = replace(data, input_asset_ids={"reference_audios": ["missing-asset"]})
    with pytest.raises(VolcAudioError) as captured:
        asyncio.run(service(storage).store_aigc_generated_audio(repository, data))
    assert captured.value.code == "audio_persist_failed"
    assert "sensitive" not in str(captured.value)
    assert not storage.objects and len(storage.deletes) == 1
    assert not repository.list_aigc_task_assets("task-1")


def test_upload_cancellation_waits_for_late_thread_then_cleans(monkeypatch):
    repository = InMemoryRepository()
    data = seed(repository)
    storage = FakeObjectStorageClient()
    entered = threading.Event()
    release = threading.Event()
    original = storage.put_object

    def blocked_put(**kwargs):
        entered.set()
        assert release.wait(5)
        original(**kwargs)

    monkeypatch.setattr(storage, "put_object", blocked_put)

    async def exercise():
        task = asyncio.create_task(
            service(storage).store_aigc_generated_audio(repository, data)
        )
        assert await asyncio.to_thread(entered.wait, 5)
        task.cancel()
        await asyncio.sleep(0)
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(exercise())
    assert not storage.objects and len(storage.deletes) == 1
    assert not repository.list_aigc_task_assets("task-1")


def test_transfer_size_timeout_and_config_errors():
    repository = InMemoryRepository()
    data = seed(repository)
    storage = FakeObjectStorageClient()
    data = replace(data, result=VolcAudioResult(url=data.result.url))
    with pytest.raises(VolcAudioError) as captured:
        asyncio.run(
            service(storage, download_max_bytes=2).store_aigc_generated_audio(
                repository, data
            )
        )
    assert captured.value.phase == "download"

    class SlowDownloader:
        async def fetch(self, *args, **kwargs):
            await asyncio.sleep(5)

    with pytest.raises(VolcAudioError) as captured:
        asyncio.run(
            service(
                storage, SlowDownloader(), download_timeout_seconds=0.01
            ).store_aigc_generated_audio(repository, data)
        )
    assert captured.value.phase == "download"
    with pytest.raises(VolcAudioError) as captured:
        asyncio.run(service(None).store_aigc_generated_audio(repository, data))
    assert captured.value.code == "audio_storage_unavailable"
    assert not storage.puts


@pytest.mark.parametrize(
    "url",
    [
        "http://example.com/a",
        "https://127.0.0.1/a",
        "https://[::1]/a",
        "https://169.254.169.254/a",
        "https://user@example.com/a",
        "file:///tmp/a",
        "https://metadata.google.internal/a",
    ],
)
def test_downloader_rejects_unsafe_url_before_network(url):
    calls = []
    downloader = GeneratedAudioDownloader(
        timeout_seconds=1,
        max_bytes=2000,
        transport=httpx.MockTransport(lambda request: calls.append(request)),
    )
    with pytest.raises(RemoteVideoError):
        asyncio.run(downloader.fetch(url))
    assert not calls


def test_download_validates_every_redirect_and_caps_size(monkeypatch):
    from backend.app.services import assets

    validated = []

    async def validate(url):
        validated.append(url)
        if "127.0.0.1" in url:
            raise ValueError("private destination")

    monkeypatch.setattr(assets, "validate_public_https_url", validate)
    calls = []

    def redirect(request):
        calls.append(request)
        return httpx.Response(302, headers={"location": "https://127.0.0.1/audio"})

    downloader = GeneratedAudioDownloader(
        timeout_seconds=1,
        max_bytes=2000,
        transport=httpx.MockTransport(redirect),
    )
    with pytest.raises(ValueError):
        asyncio.run(downloader.fetch("https://public.example/audio"))
    assert len(validated) == 2 and len(calls) == 1
    assert "X-Api-Key" not in calls[0].headers
    for headers, content in [
        ({"content-type": "text/html"}, b"oops"),
        ({"content-type": "audio/wav", "content-length": "9999"}, b"a"),
        ({"content-type": "audio/wav"}, b"x" * 2001),
        ({"content-type": "audio/wav"}, b""),
    ]:
        downloader.transport = httpx.MockTransport(
            lambda _, headers=headers, content=content: httpx.Response(
                200, headers=headers, content=content
            ),
        )
        with pytest.raises(ValueError):
            asyncio.run(downloader.fetch("https://public.example/audio"))


def test_valid_download_with_mocked_public_resolver(monkeypatch):
    from backend.app.services import assets

    async def validate(url):
        assert url.startswith("https://public.example")

    monkeypatch.setattr(assets, "validate_public_https_url", validate)
    downloader = GeneratedAudioDownloader(
        timeout_seconds=1,
        max_bytes=10000,
        transport=httpx.MockTransport(
            lambda _: httpx.Response(
                200,
                headers={"content-type": "audio/wav"},
                content=wav_bytes(),
            )
        ),
    )
    result = asyncio.run(downloader.fetch("https://public.example/audio"))
    assert result.content == wav_bytes()


def test_mp3_is_persisted_with_actual_extension_and_mime(tmp_path):
    if not shutil.which("ffmpeg"):
        pytest.skip("FFmpeg unavailable for local MP3 fixture")
    source = tmp_path / "source.wav"
    target = tmp_path / "target.mp3"
    source.write_bytes(wav_bytes())
    subprocess.run(
        ["ffmpeg", "-v", "error", "-i", str(source), str(target)],
        check=True,
        capture_output=True,
    )
    repository = InMemoryRepository()
    data = seed(repository)
    content = target.read_bytes()
    data = replace(
        data, result=VolcAudioResult(audio=base64.b64encode(content).decode())
    )
    storage = FakeObjectStorageClient()
    asset = asyncio.run(service(storage).store_aigc_generated_audio(repository, data))
    assert asset.mime_type == "audio/mpeg" and asset.object_key.endswith(".mp3")
    assert asset.metadata["format"] == "mp3"
    assert storage.objects[asset.object_key] == content


def test_text_mode_without_references_persists_output_only_trace(audio_repository):
    # Same zero-reference shape as the production gateway text path and the live
    # text acceptance sample: one output reference, no input asset references.
    repository = audio_repository
    data = replace(seed(repository), input_asset_ids={})
    storage = FakeObjectStorageClient()
    asset = asyncio.run(service(storage).store_aigc_generated_audio(repository, data))
    assert asset.type == AssetType.GENERATED_AUDIO
    assert storage.objects[asset.object_key] == wav_bytes()
    refs = repository.list_aigc_task_assets(data.task_id)
    assert len(refs) == 1
    trace = refs[0]
    assert trace.slot == "audio"
    assert trace.direction == AigcAssetDirection.OUTPUT
    assert trace.asset_id == asset.id


@pytest.mark.parametrize("failure", ["upload", "database"])
def test_persistence_failure_tls_event_records_inner_error_type(
    monkeypatch, capsys, failure
):
    sink = _install_capturing_tls(monkeypatch)
    repository = InMemoryRepository()
    data = seed(repository)
    storage = FakeObjectStorageClient()
    secret_marker = "https://secret.example/leak?token=audio-key"
    if failure == "upload":

        def fail_put(**kwargs):
            storage.objects[kwargs["key"]] = kwargs["content"]
            raise RuntimeError(f"sensitive storage error {secret_marker}")

        monkeypatch.setattr(storage, "put_object", fail_put)
    else:

        def fail_create(*args, **kwargs):
            raise RuntimeError(f"sensitive database error {secret_marker}")

        monkeypatch.setattr(repository, "create_aigc_output_asset", fail_create)

    with pytest.raises(VolcAudioError) as captured:
        asyncio.run(service(storage).store_aigc_generated_audio(repository, data))
    assert captured.value.code == "audio_persist_failed"

    failed_events = [
        event
        for event in sink.events
        if event.get("event") == "audio.persistence"
        and event.get("outcome") == "failed"
    ]
    assert len(failed_events) == 1
    event = failed_events[0]
    assert event["error_type"] == "RuntimeError"
    assert event["error_code"] == "audio_persist_failed"
    assert event["phase"] == "persist"
    assert event["task_id"] == data.task_id
    assert event["request_id"] == data.result.request_id
    assert event["provider_request_id"] == data.result.logid
    serialized = json.dumps(sink.events, ensure_ascii=False)
    assert secret_marker not in serialized
    assert "sensitive" not in serialized and "http" not in serialized
    assert data.result.audio not in serialized
    assert all("object_key" not in event and "prompt" not in event for event in sink.events)
    assert not capsys.readouterr().out


def test_persistence_native_error_keeps_volc_audio_error_type(monkeypatch):
    sink = _install_capturing_tls(monkeypatch)
    repository = InMemoryRepository()
    data = seed(repository)
    storage = FakeObjectStorageClient()
    with pytest.raises(VolcAudioError) as captured:
        asyncio.run(
            service(storage).store_aigc_generated_audio(
                repository,
                replace(data, result=replace(data.result, audio="bad")),
            )
        )
    assert captured.value.code == "invalid_audio_base64"
    failed_events = [
        event
        for event in sink.events
        if event.get("event") == "audio.persistence"
        and event.get("outcome") == "failed"
    ]
    assert len(failed_events) == 1
    event = failed_events[0]
    assert event["error_type"] == "VolcAudioError"
    assert event["error_code"] == "invalid_audio_base64"
    assert event["phase"] == "decode"
    assert not storage.puts


def test_persistence_cancellation_tls_event_records_cancelled_error_type(monkeypatch):
    sink = _install_capturing_tls(monkeypatch)
    repository = InMemoryRepository()
    data = seed(repository)
    storage = FakeObjectStorageClient()
    entered = threading.Event()
    release = threading.Event()
    original = storage.put_object

    def blocked_put(**kwargs):
        entered.set()
        assert release.wait(5)
        original(**kwargs)

    monkeypatch.setattr(storage, "put_object", blocked_put)

    async def exercise():
        task = asyncio.create_task(
            service(storage).store_aigc_generated_audio(repository, data)
        )
        assert await asyncio.to_thread(entered.wait, 5)
        task.cancel()
        await asyncio.sleep(0)
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(exercise())
    canceled_events = [
        event
        for event in sink.events
        if event.get("event") == "audio.persistence"
        and event.get("outcome") == "canceled"
    ]
    assert len(canceled_events) == 1
    event = canceled_events[0]
    assert event["error_type"] == "CancelledError"
    assert event["phase"] == "persist"
    assert event["error_code"] == "audio_persist_failed"
    assert "http" not in json.dumps(sink.events)
