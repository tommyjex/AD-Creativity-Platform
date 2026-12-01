"""Offline audio integration tests. No provider calls or generation quality claims."""
from __future__ import annotations

import asyncio
import base64
import shutil
import subprocess
from datetime import timedelta
from types import SimpleNamespace

import pytest

from backend.app.repositories import InMemoryRepository
from backend.app.schemas import (
    AigcAssetDirection,
    AigcPipelineCreate,
    AigcPipelineDefinitionV2,
    AigcPipelineRunCreate,
    AigcPipelineRunNode,
    AigcPipelineTaskAssetReference,
    AigcPipelineTaskAttempt,
    AigcResultAsset,
    AigcTaskResult,
    AssetCreate,
    AssetType,
)
from backend.app.services.aigc_dag import validate_aigc_dag
from backend.app.services.aigc_executor import (
    AigcPipelineRuntime,
    AigcResolvedInputError,
)
from backend.app.services.aigc_gateway import AigcGatewayError, AigcModelGateway
from backend.app.services.aigc_pipeline import canonicalize_aigc_definition
from backend.app.services.volc_audio import VolcAudioError, VolcAudioResult
from backend.app.services.assets import AssetStorageService
from backend.tests.conftest import FakeObjectStorageClient
from backend.tests.test_aigc_executor import FakeGateway, edge, node
from backend.tests.test_volc_audio import wav_bytes


def definition(config=None, *, extra=(), edges=()):
    return AigcPipelineDefinitionV2.model_validate({
        "schemaVersion": 2,
        "nodes": [node("model", "audio_generation", 300, config={
            "local_prompt": "hello", **(config or {}),
        }), *extra],
        "edges": list(edges),
    })


def asset(repository, asset_id="a1", *, kind=AssetType.GENERATED_AUDIO, **kwargs):
    return repository.create_asset(AssetCreate(
        id=asset_id, type=kind, status="succeeded", tool_asset_role="input",
        mime_type="image/png" if "image" in kind.value else "audio/mpeg",
        object_key=f"audio-test/{asset_id}", size_bytes=100, **kwargs,
    ))


def result(asset_id="a1"):
    return AigcTaskResult(kind="assets", assets=[
        AigcResultAsset(asset_id=asset_id, ordinal=0, mime_type="audio/mpeg"),
    ])


def slot(slot_id="s1", asset_id="a1"):
    return {"id": slot_id, "type": "asset", "asset_id": asset_id}


def speaker(slot_id="voice", voice="speaker-a"):
    return {"id": slot_id, "type": "speaker", "speaker": voice}


def resolve(runtime, graph, run_nodes=None):
    model = graph.nodes[0]
    by_id = {item.id: item for item in graph.nodes}
    params, _ = runtime._resolve_task_params(model, graph.edges, by_id, run_nodes or {})
    hashed = runtime._hash_resolved_task(model, params, graph.edges, by_id, run_nodes or {})
    return params, hashed


def test_ordered_slots_compile_and_hash_effective_versions(monkeypatch):
    repository = InMemoryRepository()
    original = asset(repository)
    runtime = AigcPipelineRuntime(repository, FakeGateway())
    config = {
        "local_audio_slots": [speaker(), slot(), slot("duplicate")],
        "local_prompt": "voice/file/missing/@音频3",
        "local_prompt_parts": [
            {"type": "reference", "key": "local:voice", "name": "voice"},
            {"type": "text", "text": "/"},
            {"type": "reference", "key": "local:duplicate", "name": "file"},
            {"type": "text", "text": "/"},
            {"type": "reference", "key": "local:gone", "name": "missing"},
            {"type": "text", "text": "/@音频3"},
        ],
    }
    graph = definition(config)
    params, hashed = resolve(runtime, graph)
    assert params["prompt"] == "@音频1/@音频3/missing/@音频3"
    assert params["audio_references"] == [
        {"type": "speaker", "speaker": "speaker-a"},
        {"type": "asset", "asset_id": "a1"},
        {"type": "asset", "asset_id": "a1"},
    ]
    assert runtime._expected_input_hashes(graph, {})["model"] == hashed
    reordered = definition({**config, "local_audio_slots": list(reversed(config["local_audio_slots"]))})
    assert resolve(runtime, reordered)[0]["prompt"] == "@音频3/@音频1/missing/@音频3"
    assert resolve(runtime, reordered)[1] != hashed
    renamed_slots = definition({"local_audio_slots": [speaker("renamed")]})
    assert resolve(runtime, renamed_slots)[1] == resolve(runtime, definition({
        "local_audio_slots": [speaker()],
    }))[1]
    getter = repository.get_asset
    monkeypatch.setattr(repository, "get_asset", lambda aid: (
        original.model_copy(update={"updated_at": original.updated_at + timedelta(seconds=1)})
        if aid == "a1" else getter(aid)
    ))
    assert resolve(runtime, graph)[1] != hashed
    assert runtime._expected_input_hashes(graph, {})["model"] == resolve(runtime, graph)[1]


def test_upstream_overrides_same_port_and_keeps_asset_version_hash(monkeypatch):
    repository = InMemoryRepository()
    original = asset(repository)
    runtime = AigcPipelineRuntime(repository, FakeGateway())
    edges = [edge("audio-edge", "input", "audio", "model", "reference_audios"),
             edge("prompt-edge", "text", "text", "model", "prompt")]
    graph = definition(
        {"local_audio_slots": [slot("missing", "missing"), speaker()],
         "local_prompt": "local"},
        extra=[node("input", "audio", 0, config={"asset_id": "a1"}),
               node("text", "text", 0, config={"text": "upstream"})],
        edges=edges,
    )
    nodes = {
        "input": AigcPipelineRunNode(node_id="input", included_in_plan=True, result=result()),
        "text": AigcPipelineRunNode(node_id="text", included_in_plan=True, result=AigcTaskResult(kind="text", text="upstream")),
    }
    params, hashed = resolve(runtime, graph, nodes)
    assert params["prompt"] == "upstream"
    assert params["audio_references"] == [{"type": "asset", "asset_id": "a1"}]
    assert runtime._expected_input_hashes(graph, {})["model"] == hashed
    graph.nodes[0].config.local_audio_slots.reverse()
    graph.nodes[0].config.local_prompt = "changed backup"
    assert resolve(runtime, graph, nodes)[1] == hashed
    monkeypatch.setattr(repository, "get_asset", lambda _: original.model_copy(update={
        "object_key": "new-content-version",
    }))
    assert resolve(runtime, graph, nodes)[1] != hashed
    assert runtime._expected_input_hashes(graph, {})["model"] == resolve(runtime, graph, nodes)[1]
    restored = graph.model_copy(update={"edges": []})
    assert runtime._local_input_digests(restored.nodes[0], []) != runtime._local_input_digests(graph.nodes[0], graph.edges)


def test_upstream_stable_reference_compiles_by_edge_order():
    repository = InMemoryRepository()
    asset(repository)
    runtime = AigcPipelineRuntime(repository, FakeGateway())
    graph = definition({
        "local_prompt": "voice / local",
        "local_audio_slots": [speaker()],
        "local_prompt_parts": [
            {"type": "reference", "key": "edge:e", "name": "voice"},
            {"type": "text", "text": " / "},
            {"type": "reference", "key": "local:voice", "name": "local"},
        ],
    }, extra=[node("input", "audio", 0, config={"asset_id": "a1"})],
        edges=[edge("e", "input", "audio", "model", "reference_audios")])
    nodes = {"input": AigcPipelineRunNode(node_id="input", included_in_plan=True, result=result())}
    assert resolve(runtime, graph, nodes)[0]["prompt"] == "@音频1 / local"


@pytest.mark.parametrize("config,code", [
    ({"local_prompt": " "}, "missing_prompt"),
    ({"local_prompt": "x" * 3001}, "prompt_too_long"),
    ({"local_audio_slots": [speaker(str(i)) for i in range(4)]}, "too_many_references"),
    ({"local_audio_slots": [speaker()], "local_asset_ids": {"reference_images": ["image"]}}, "mixed_references"),
    ({"local_asset_ids": {"reference_images": ["image", "image"]}}, "mixed_references"),
])
def test_official_limits_apply_at_execution_not_draft(config, code):
    repository = InMemoryRepository()
    asset(repository, "image", kind=AssetType.GENERATED_IMAGE)
    graph = canonicalize_aigc_definition(definition(config))
    validate_aigc_dag(graph, require_complete=False)
    repository.create_aigc_pipeline(AigcPipelineCreate(name="repairable", definition=graph))
    with pytest.raises(AigcResolvedInputError) as caught:
        resolve(AigcPipelineRuntime(repository, FakeGateway()), graph)
    assert caught.value.code == code


def test_template_clears_assets_and_retains_speaker_bindings():
    graph = definition({
        "local_audio_slots": [slot(), speaker()],
        "local_asset_ids": {"reference_images": ["image"]},
        "local_prompt": "file voice",
        "local_prompt_parts": [
            {"type": "reference", "key": "local:s1", "name": "file"},
            {"type": "text", "text": " "},
            {"type": "reference", "key": "local:voice", "name": "voice"},
        ],
    })
    template = canonicalize_aigc_definition(graph, for_template=True)
    config = template.nodes[0].config
    assert [item.type for item in config.local_audio_slots] == ["speaker"]
    assert config.local_asset_ids == {}
    assert config.local_prompt_parts[0].type == "text"
    runtime = AigcPipelineRuntime(InMemoryRepository(), FakeGateway())
    assert resolve(runtime, template)[0]["prompt"] == "file @音频1"


def test_excess_image_wires_are_repairable_drafts_and_fail_at_execution():
    repository = InMemoryRepository()
    asset(repository, "image", kind=AssetType.GENERATED_IMAGE)
    graph = definition(extra=[
        node("left", "image", 0, config={"asset_id": "image"}),
        node("right", "image", 0, config={"asset_id": "image"}),
    ], edges=[
        edge("left", "left", "image", "model", "reference_images"),
        edge("right", "right", "image", "model", "reference_images"),
    ])
    validate_aigc_dag(graph, require_complete=False)
    nodes = {
        node_id: AigcPipelineRunNode(
            node_id=node_id, included_in_plan=True, result=AigcTaskResult(
                kind="assets", assets=[AigcResultAsset(asset_id="image", ordinal=0, mime_type="image/png")],
            ),
        ) for node_id in ("left", "right")
    }
    with pytest.raises(AigcResolvedInputError, match="one image"):
        resolve(AigcPipelineRuntime(repository, FakeGateway()), graph, nodes)


def test_generated_audio_is_accepted_by_existing_asset_filters():
    from backend.app.api.routes import (
        _tool_asset_matches_kind,
        _validate_reference_asset,
    )
    from backend.app.schemas import ReferenceAssetKind

    repository = InMemoryRepository()
    generated = asset(repository)
    runtime = AigcPipelineRuntime(repository, FakeGateway())
    assert runtime._require_multi_track_asset("a1", kind="audio").id == "a1"
    assert _tool_asset_matches_kind(generated, ReferenceAssetKind.AUDIO)
    _validate_reference_asset(
        generated, project_id=generated.project_id, kind=ReferenceAssetKind.AUDIO,
    )


class AudioClient:
    def __init__(self, error=None, gate=False):
        self.requests = []
        self.error = error
        self.started = asyncio.Event()
        self.release = asyncio.Event()
        if not gate:
            self.release.set()

    async def generate(self, request, *, request_id):
        self.requests.append(request)
        self.started.set()
        await self.release.wait()
        if self.error:
            raise self.error
        return VolcAudioResult(audio="mock", request_id=request_id, logid="provider-test")


class AudioStorage:
    def __init__(self, error=None):
        self.error = error
        self.reads = []
        self.saved = []
        self.deleted = []

    async def read_asset_content(self, media):
        self.reads.append(media.id)
        return b"mock-media"

    async def store_aigc_generated_audio(self, repository, data):
        if self.error:
            raise self.error
        self.saved.append(data)
        output = AssetCreate(
            id=f"out-{data.task_id}", tool_asset_role="output", type="generated_audio",
            status="succeeded", object_key=f"audio-test/{data.task_id}", mime_type="audio/mpeg",
            metadata={"provider_logid": data.result.logid},
        )
        return repository.create_aigc_output_asset(output, references=[
            AigcPipelineTaskAssetReference(
                task_id=data.task_id, direction=AigcAssetDirection.OUTPUT, slot="audio",
                ordinal=0, asset_id=output.id,
            ),
        ])

    def with_access_url(self, media):
        return media

    def delete_asset_objects(self, media):
        self.deleted.append(media.id)


def gateway(repository, client, storage):
    return AigcModelGateway(
        repository, SimpleNamespace(), storage, audio_client_factory=lambda: client,
    )


def test_gateway_preserves_order_uses_authorized_bytes_and_persists_before_success():
    async def scenario():
        repository = InMemoryRepository()
        asset(repository)
        client, storage = AudioClient(), AudioStorage()
        service = gateway(repository, client, storage)
        runtime = AigcPipelineRuntime(repository, service)
        pipeline = repository.create_aigc_pipeline(AigcPipelineCreate(
            name="audio", definition=definition({"local_audio_slots": [speaker(), slot()]}),
        ))
        try:
            run = await runtime.submit_run(pipeline.id, AigcPipelineRunCreate(mode="full", expected_revision=0), idempotency_key="one")
            await runtime.wait_until_idle()
            detail = repository.get_aigc_run(run.run.id)
            assert detail.run.status.value == "succeeded"
            request = client.requests[0]
            assert [item.kind for item in request.references] == ["speaker", "audio"]
            assert request.references[1].content == b"mock-media"
            assert storage.reads == ["a1"]
            refs = repository.list_aigc_task_assets(storage.saved[0].task_id)
            assert [(ref.ordinal, ref.asset_id) for ref in refs if ref.direction.value == "input"] == [(1, "a1")]
            current = repository.get_aigc_pipeline(pipeline.id)
            output = next(item for item in current.definition.nodes if item.type.value == "audio")
            assert output.config.asset_id == detail.nodes[0].result.assets[0].asset_id
            repeated = await runtime.submit_run(
                pipeline.id, AigcPipelineRunCreate(mode="from_node", start_node_id=output.id, expected_revision=current.revision), idempotency_key="two",
            )
            await runtime.wait_until_idle()
            assert len(client.requests) == 1
            assert repository.get_aigc_run(repeated.run.id).nodes[0].status.value == "reused"
        finally:
            await runtime.stop()
    asyncio.run(scenario())


@pytest.mark.parametrize("repository_kind", ["memory", "sql"])
@pytest.mark.parametrize("audio_format", ["mp3", "wav"])
def test_runtime_persists_named_audio_through_real_storage(
    request, tmp_path, repository_kind, audio_format,
):
    """Only provider and object storage are mocked; preserve the real naming path."""
    repository = (
        InMemoryRepository() if repository_kind == "memory"
        else request.getfixturevalue("mysql_repository")
    )
    content = wav_bytes()
    if audio_format == "mp3":
        if not shutil.which("ffmpeg"):
            pytest.skip("ffmpeg is required")
        source, target = tmp_path / "source.wav", tmp_path / "output.mp3"
        source.write_bytes(content)
        subprocess.run(
            ["ffmpeg", "-v", "error", "-i", str(source), str(target)],
            check=True, capture_output=True,
        )
        content = target.read_bytes()

    class ValidAudioClient(AudioClient):
        async def generate(self, request, *, request_id):
            self.requests.append(request)
            return VolcAudioResult(
                audio=base64.b64encode(content).decode(),
                request_id=request_id, logid="offline-named-audio",
            )

    async def scenario():
        client = ValidAudioClient()
        objects = FakeObjectStorageClient()
        storage = AssetStorageService(
            bucket="test", public_endpoint="https://assets.example", client=objects,
        )
        runtime = AigcPipelineRuntime(repository, gateway(repository, client, storage))
        pipeline = repository.create_aigc_pipeline(AigcPipelineCreate(
            name="配音画布", definition=definition({"format": audio_format}),
        ))
        try:
            run = await runtime.submit_run(
                pipeline.id,
                AigcPipelineRunCreate(mode="full", expected_revision=pipeline.revision),
                idempotency_key="named-audio",
            )
            await runtime.wait_until_idle()
            detail = repository.get_aigc_run(run.run.id)
            assert detail.run.status.value == "succeeded"
            assert len(client.requests) == 1
            output_id = detail.nodes[0].result.assets[0].asset_id
            output = repository.get_asset(output_id)
            assert output.type == AssetType.GENERATED_AUDIO
            assert output.metadata["name"] == f"配音画布-音频生成-音频1.{audio_format}"
            assert output.mime_type == (
                "audio/mpeg" if audio_format == "mp3" else "audio/wav"
            )
            assert objects.objects[output.object_key] == content
            refs = repository.list_aigc_task_assets(detail.nodes[0].current_task_id)
            assert any(
                ref.direction == AigcAssetDirection.OUTPUT
                and ref.slot == "audio" and ref.asset_id == output_id for ref in refs
            )
            current = repository.get_aigc_pipeline(pipeline.id)
            audio_node = next(n for n in current.definition.nodes if n.type.value == "audio")
            assert audio_node.config.asset_id == output_id
        finally:
            await runtime.stop()

    asyncio.run(scenario())


@pytest.mark.parametrize("phase", ["generate", "persist"])
def test_failure_is_not_success_or_automatic_regeneration(phase):
    async def scenario():
        repository = InMemoryRepository()
        error = VolcAudioError("audio_failure", "Safe failure", phase=phase)
        client = AudioClient(error=error if phase == "generate" else None)
        storage = AudioStorage(error=error if phase == "persist" else None)
        runtime = AigcPipelineRuntime(repository, gateway(repository, client, storage))
        pipeline = repository.create_aigc_pipeline(AigcPipelineCreate(name="audio", definition=definition()))
        try:
            run = await runtime.submit_run(pipeline.id, AigcPipelineRunCreate(mode="full", expected_revision=0), idempotency_key="failure")
            await runtime.wait_until_idle()
            detail = repository.get_aigc_run(run.run.id)
            assert detail.run.status.value == "failed"
            assert detail.nodes[0].error.stage == phase
            assert len(client.requests) == 1
            assert len(repository.get_aigc_pipeline(pipeline.id).definition.nodes) == 1
        finally:
            await runtime.stop()
    asyncio.run(scenario())


def test_canceled_late_result_is_cleaned_and_never_materialized():
    async def scenario():
        repository = InMemoryRepository()
        client, storage = AudioClient(gate=True), AudioStorage()
        runtime = AigcPipelineRuntime(repository, gateway(repository, client, storage))
        pipeline = repository.create_aigc_pipeline(AigcPipelineCreate(name="audio", definition=definition()))
        try:
            run = await runtime.submit_run(pipeline.id, AigcPipelineRunCreate(mode="full", expected_revision=0), idempotency_key="cancel")
            await asyncio.wait_for(client.started.wait(), timeout=3)
            await runtime.cancel_run(run.run.id)
            client.release.set()
            await runtime.wait_until_idle()
            detail = repository.get_aigc_run(run.run.id)
            assert detail.run.status.value == "canceled"
            assert len(repository.get_aigc_pipeline(pipeline.id).definition.nodes) == 1
            assert storage.deleted
        finally:
            client.release.set()
            await runtime.stop()
    asyncio.run(scenario())


def test_audio_worker_never_automatically_retries_retryable_errors():
    async def scenario():
        repository = InMemoryRepository()
        fake = FakeGateway(retry_first=True)
        runtime = AigcPipelineRuntime(repository, fake)
        pipeline = repository.create_aigc_pipeline(AigcPipelineCreate(name="audio", definition=definition()))
        try:
            run = await runtime.submit_run(pipeline.id, AigcPipelineRunCreate(
                mode="full", expected_revision=0,
            ), idempotency_key="no-auto-retry")
            await runtime.wait_until_idle()
            assert repository.get_aigc_run(run.run.id).run.status.value == "failed"
            assert len(fake.tasks) == 1
        finally:
            await runtime.stop()
    asyncio.run(scenario())


@pytest.mark.parametrize("kind,status,role", [
    ("uploaded_video", "succeeded", "public"),
    ("generated_audio", "failed", "public"),
    ("generated_audio", "succeeded", "internal_base"),
])
def test_reference_authorization_precedes_read_and_provider_call(kind, status, role):
    async def scenario():
        repository = InMemoryRepository()
        repository.create_asset(AssetCreate(
            id="input", type=kind, status=status, asset_role=role,
            tool_asset_role="input", mime_type="audio/mpeg",
        ))
        client, storage = AudioClient(), AudioStorage()
        service = gateway(repository, client, storage)
        task = AigcPipelineTaskAttempt(
            task_id="task", pipeline_id="pipeline", run_id="run", node_id="model",
            type="audio_generation", params={
                "model": "seed-audio-1.0", "prompt": "hello",
                "audio_references": [{"type": "asset", "asset_id": "input"}],
            },
        )
        with pytest.raises(AigcGatewayError):
            await service.execute(task)
        assert not storage.reads and not client.requests
    asyncio.run(scenario())
