from __future__ import annotations

import pytest
from test_aigc_executor import (
    FakeGateway,
    create_media_asset,
    edge,
    node,
    run_runtime_scenario,
    v2_definition,
)

import backend.app.services.aigc_executor as executor_module
from backend.app.repositories import InMemoryRepository
from backend.app.schemas import (
    AigcPipelineCreate,
    AigcPipelineDefinitionV2,
    AigcPipelineRunCreate,
    AigcPipelineRunStatus,
    AigcPipelineUpdate,
    AigcResultAsset,
    AigcRunNodeStatus,
    AigcTaskType,
    AssetType,
)
from backend.app.services.aigc_executor import AigcPipelineRuntime
from backend.app.services.aigc_gateway import AIGC_VIDEO_EXECUTOR_VERSION

FLASH = "doubao-seedance-2-5-flash-261115"
STANDARD = "doubao-seedance-2-5-260628"


def flash_definition(
    model=FLASH, task_type="generate", downstream=False, audio_only=False
):
    nodes = [
        node("prompt", "text", 0, config={"text": "frozen motion"}),
        node("audio-z", "audio", 0, config={"asset_id": "audio-z"}),
        node("audio-a", "audio", 0, config={"asset_id": "audio-a"}),
        node(
            "generate",
            "video_generation",
            300,
            config={
                "model": model,
                "generation_mode": "multimodal_reference",
                "task_type": task_type,
                "resolution": "720p",
                "duration_seconds": 30,
                "aspect_ratio": "16:9",
                "generate_audio": False,
            },
        ),
    ]
    edges = [
        edge("audio-z-edge", "audio-z", "audio", "generate", "reference_audios"),
        edge("audio-a-edge", "audio-a", "audio", "generate", "reference_audios"),
    ]
    if not audio_only:
        nodes.extend(
            [
                node("video-z", "video", 0, config={"asset_id": "video-z"}),
                node("video-a", "video", 0, config={"asset_id": "video-a"}),
            ]
        )
        edges.extend(
            [
                edge(
                    "video-z-edge", "video-z", "video", "generate", "reference_videos"
                ),
                edge(
                    "video-a-edge", "video-a", "video", "generate", "reference_videos"
                ),
                edge("prompt-edge", "prompt", "text", "generate", "prompt"),
            ]
        )
    if downstream:
        nodes.extend(
            [
                node("relay", "video", 600),
                node("consumer", "video_enhancement", 900),
                node("other", "llm", 300),
            ]
        )
        edges.extend(
            [
                edge("generate-relay", "generate", "video", "relay", "video"),
                edge("relay-consumer", "relay", "video", "consumer", "video"),
                edge("prompt-other", "prompt", "text", "other", "prompt"),
            ]
        )
    return v2_definition(nodes, edges)


def setup_runtime(definition, **gateway_options):
    repository = InMemoryRepository()
    for asset_id, asset_type in [
        ("audio-z", AssetType.UPLOADED_AUDIO),
        ("audio-a", AssetType.UPLOADED_AUDIO),
        ("video-z", AssetType.UPLOADED_VIDEO),
        ("video-a", AssetType.UPLOADED_VIDEO),
        ("flash-output", AssetType.UPLOADED_VIDEO),
        ("standard-output", AssetType.UPLOADED_VIDEO),
    ]:
        create_media_asset(repository, asset_id, asset_type)
    pipeline = repository.create_aigc_pipeline(
        AigcPipelineCreate(name="Flash execution", definition=definition),
    )
    gateway = FakeGateway(
        result_assets_by_node={
            "generate": [
                AigcResultAsset(
                    asset_id="flash-output", ordinal=0, mime_type="video/mp4"
                ),
            ]
        },
        **gateway_options,
    )
    return repository, pipeline, gateway, AigcPipelineRuntime(repository, gateway)


@pytest.mark.parametrize("task_type", ["generate", "edit", "extend"])
@pytest.mark.parametrize("automatic", [False, True])
def test_flash_frozen_automatic_and_manual_retries_with_downstream_isolation(
    task_type,
    automatic,
    monkeypatch,
):
    async def scenario():
        original = flash_definition(task_type=task_type, downstream=True)
        repository, pipeline, gateway, runtime = setup_runtime(
            original,
            retry_first=automatic,
            fail_node=None if automatic else "generate",
        )
        try:
            first = await runtime.submit_run(
                pipeline.id,
                AigcPipelineRunCreate(expected_revision=0, mode="full"),
                idempotency_key="frozen-first",
            )
            snapshot = first.run.definition_snapshot.model_dump(mode="json")
            repository.update_aigc_pipeline(
                pipeline.id,
                AigcPipelineUpdate(
                    expected_revision=0,
                    name=pipeline.name,
                    definition=flash_definition(STANDARD, downstream=True),
                ),
            )
            await runtime.wait_until_idle()
            initial = repository.get_aigc_run(first.run.id)
            source_node = next(
                item for item in initial.nodes if item.node_id == "generate"
            )
            params = source_node.attempts[0].params.copy()
            final_id = first.run.id
            if not automatic:
                gateway.fail_node = None
                normalize = executor_module._normalized_node_config

                def guarded_normalize(node):
                    if node.id == "generate":
                        pytest.fail("frozen video retry must not normalize config")
                    return normalize(node)

                monkeypatch.setattr(
                    executor_module, "_normalized_node_config", guarded_normalize
                )
                monkeypatch.setattr(
                    executor_module,
                    "canonicalize_aigc_definition",
                    lambda *_: pytest.fail(
                        "frozen video retry must not migrate definition"
                    ),
                )
                retry = await runtime.retry_node(
                    first.run.id,
                    "generate",
                    idempotency_key="frozen-manual",
                )
                final_id = retry.run.id
                await runtime.wait_until_idle()
            final = repository.get_aigc_run(final_id)
            assert final.run.status == AigcPipelineRunStatus.SUCCEEDED
            assert final.run.definition_snapshot.model_dump(mode="json") == snapshot
            assert (
                repository.get_aigc_run(
                    first.run.id
                ).run.definition_snapshot.model_dump(mode="json")
                == snapshot
            )
            assert source_node.attempts[0].params == params
            final_nodes = {item.node_id: item for item in final.nodes}
            assert final_nodes["generate"].input_hash == source_node.input_hash
            assert final_nodes["consumer"].status == AigcRunNodeStatus.SUCCEEDED
            if not automatic:
                assert final_nodes["other"].status == AigcRunNodeStatus.IDLE
                assert not final_nodes["other"].included_in_plan
                assert gateway.calls["other"] == 1
            return [task for task in gateway.tasks if task.node_id == "generate"]
        finally:
            await runtime.stop()

    tasks = run_runtime_scenario(scenario)
    assert len(tasks) == 2
    assert tasks[0].task_id != tasks[1].task_id
    assert tasks[0].params == tasks[1].params
    assert tasks[1].type == AigcTaskType.VIDEO_GENERATION
    assert tasks[1].params["model"] == FLASH
    assert tasks[1].params["task_type"] == task_type
    assert tasks[1].params["duration_seconds"] == (
        30 if task_type == "generate" else -1
    )
    assert tasks[1].params["aspect_ratio"] == (
        "16:9" if task_type == "generate" else "adaptive"
    )
    assert tasks[1].params["generate_audio"] is False
    assert tasks[1].params["reference_video_asset_ids"] == ["video-z", "video-a"]
    assert tasks[1].params["reference_audio_asset_ids"] == ["audio-z", "audio-a"]


def test_flash_audio_only_dag_resolves_and_freezes_without_prompt():
    async def scenario():
        definition = flash_definition(audio_only=True)
        repository, pipeline, gateway, runtime = setup_runtime(definition)
        try:
            run = await runtime.submit_run(
                pipeline.id,
                AigcPipelineRunCreate(expected_revision=0, mode="full"),
                idempotency_key="audio-only",
            )
            await runtime.wait_until_idle()
            assert (
                repository.get_aigc_run(run.run.id).run.status
                == AigcPipelineRunStatus.SUCCEEDED
            )
            return gateway.tasks[0]
        finally:
            await runtime.stop()

    task = run_runtime_scenario(scenario)
    assert task.params["model"] == FLASH
    assert task.params["prompt"] == ""
    assert task.params["reference_audio_asset_ids"] == ["audio-z", "audio-a"]
    assert task.params["reference_video_asset_ids"] == []


def test_model_switch_invalidates_only_generation_and_downstream_cache():
    async def scenario():
        original = flash_definition(downstream=True)
        repository, pipeline, gateway, runtime = setup_runtime(original)
        try:
            first = await runtime.submit_run(
                pipeline.id,
                AigcPipelineRunCreate(expected_revision=pipeline.revision, mode="full"),
                idempotency_key="flash-first",
            )
            await runtime.wait_until_idle()
            first = repository.get_aigc_run(first.run.id)
            pipeline = repository.get_aigc_pipeline(pipeline.id)
            assert pipeline.revision > first.run.pipeline_revision
            managed = {
                item.id
                for item in pipeline.definition.nodes
                if getattr(item.config, "generated_by_model_node_id", None)
            }
            assert managed
            cached = await runtime.submit_run(
                pipeline.id,
                AigcPipelineRunCreate(
                    expected_revision=pipeline.revision,
                    mode="from_node",
                    start_node_id="consumer",
                ),
                idempotency_key="flash-cached",
            )
            await runtime.wait_until_idle()
            cached = repository.get_aigc_run(cached.run.id)
            pipeline = repository.get_aigc_pipeline(pipeline.id)
            payload = pipeline.definition.model_dump(mode="json", by_alias=True)
            next(item for item in payload["nodes"] if item["id"] == "generate")[
                "config"
            ]["model"] = STANDARD
            pipeline = repository.update_aigc_pipeline(
                pipeline.id,
                AigcPipelineUpdate(
                    expected_revision=pipeline.revision,
                    name=pipeline.name,
                    definition=AigcPipelineDefinitionV2.model_validate(payload),
                ),
            )
            gateway.result_assets_by_node["generate"] = [
                AigcResultAsset(
                    asset_id="standard-output", ordinal=0, mime_type="video/mp4"
                ),
            ]
            changed = await runtime.submit_run(
                pipeline.id,
                AigcPipelineRunCreate(
                    expected_revision=pipeline.revision,
                    mode="from_node",
                    start_node_id="consumer",
                ),
                idempotency_key="standard-changed",
            )
            await runtime.wait_until_idle()
            current = repository.get_aigc_pipeline(pipeline.id)
            assert managed <= {item.id for item in current.definition.nodes}
            generated = next(
                item for item in current.definition.nodes
                if getattr(item.config, "generated_by_model_node_id", None) == "generate"
            )
            assert generated.config.asset_id == "standard-output"
            return first, cached, repository.get_aigc_run(changed.run.id), gateway
        finally:
            await runtime.stop()

    first, cached, changed, gateway = run_runtime_scenario(scenario)
    before = {item.node_id: item for item in first.nodes}
    reused = {item.node_id: item for item in cached.nodes}
    after = {item.node_id: item for item in changed.nodes}
    assert reused["generate"].status == AigcRunNodeStatus.REUSED
    assert reused["generate"].attempts == []
    assert reused["generate"].result == before["generate"].result
    assert reused["generate"].input_hash == before["generate"].input_hash
    assert reused["other"].status == AigcRunNodeStatus.IDLE
    assert before["generate"].result.assets[0].asset_id == "flash-output"
    assert after["generate"].result.assets[0].asset_id == "standard-output"
    assert (
        after["generate"].status
        == after["consumer"].status
        == AigcRunNodeStatus.SUCCEEDED
    )
    assert before["generate"].input_hash != after["generate"].input_hash
    assert before["consumer"].input_hash != after["consumer"].input_hash
    assert before["other"].input_hash == after["other"].input_hash
    assert after["other"].status == AigcRunNodeStatus.IDLE
    assert gateway.calls == {"generate": 2, "consumer": 3, "other": 1}
    assert [
        task.params["model"] for task in gateway.tasks if task.node_id == "generate"
    ] == [FLASH, STANDARD]
    assert before["generate"].attempts[0].params["model"] == FLASH
    assert AIGC_VIDEO_EXECUTOR_VERSION == "aigc-video-v3"


def test_invalid_flash_draft_branch_does_not_block_independent_node():
    async def scenario():
        definition = v2_definition(
            [
                node(
                    "invalid-flash",
                    "video_generation",
                    300,
                    config={
                        "model": FLASH,
                        "generation_mode": "first_frame",
                    },
                ),
                node("prompt", "text", 0, config={"text": "independent"}),
                node("other", "llm", 300),
            ],
            [edge("other-prompt", "prompt", "text", "other", "prompt")],
        )
        repository, pipeline, gateway, runtime = setup_runtime(definition)
        try:
            run = await runtime.submit_run(
                pipeline.id,
                AigcPipelineRunCreate(
                    expected_revision=0,
                    mode="from_node",
                    start_node_id="other",
                ),
                idempotency_key="isolated-draft",
            )
            await runtime.wait_until_idle()
            detail = repository.get_aigc_run(run.run.id)
            assert detail.run.status == AigcPipelineRunStatus.SUCCEEDED
            assert gateway.calls == {"other": 1}
            invalid = next(
                item for item in detail.nodes if item.node_id == "invalid-flash"
            )
            assert not invalid.included_in_plan
            assert invalid.status == AigcRunNodeStatus.IDLE
        finally:
            await runtime.stop()

    run_runtime_scenario(scenario)
