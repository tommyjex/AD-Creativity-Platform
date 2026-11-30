from __future__ import annotations

import pytest
from test_aigc_executor import (
    FakeGateway,
    create_image_asset,
    create_media_asset,
    edge,
    node,
    run_runtime_scenario,
    v2_definition,
)

from backend.app.repositories import InMemoryRepository
from backend.app.schemas import (
    AigcPipelineCreate,
    AigcPipelineRunCreate,
    AigcPipelineUpdate,
    AigcRunNodeStatus,
    AssetType,
)
from backend.app.services.aigc_dag import AigcDagValidationError, validate_aigc_dag
from backend.app.services.aigc_executor import AigcPipelineRuntime
from backend.app.services.aigc_pipeline import canonicalize_aigc_definition


def assets(repository):
    for asset_id in ("i1", "i2"):
        create_image_asset(repository, asset_id)
    create_media_asset(repository, "v1", AssetType.UPLOADED_VIDEO)
    create_media_asset(repository, "a1", AssetType.UPLOADED_AUDIO)


@pytest.mark.parametrize(
    "node_type,config,expected",
    [
        (
            "llm",
            {"local_prompt": "local", "local_asset_ids": {"image": ["i1"]}},
            {"prompt": "local", "input_image_asset_id": "i1"},
        ),
        ("text_to_image", {"local_prompt": "local"}, {"prompt": "local"}),
        (
            "image_to_image",
            {"local_prompt": "local", "local_asset_ids": {"image": ["i2", "i1", "i2"]}},
            {"prompt": "local", "reference_asset_ids": ["i2", "i1", "i2"]},
        ),
        (
            "image_to_image",
            {
                "local_prompt": "保留手写@图1，结合封面.png和已删.png",
                "local_asset_ids": {"image": ["i2", "i1", "i2"]},
                "local_image_slots": ["a", "b", "c"],
                "local_prompt_parts": [
                    {"type": "text", "text": "保留手写@图1，结合"},
                    {"type": "reference", "key": "local:c", "name": "封面.png"},
                    {"type": "text", "text": "和"},
                    {"type": "reference", "key": "local:deleted", "name": "已删.png"},
                ],
            },
            {"prompt": "保留手写@图1，结合@图3和已删.png", "reference_asset_ids": ["i2", "i1", "i2"]},
        ),
        (
            "image_to_image",
            {
                "operation": "image_edit",
                "local_prompt": "edit",
                "local_asset_ids": {"edit_image": ["i1"]},
            },
            {"prompt": "edit", "edit_image_asset_id": "i1"},
        ),
        ("video_generation", {"local_prompt": "local"}, {"prompt": "local"}),
        (
            "video_generation",
            {
                "generation_mode": "first_last_frame",
                "local_asset_ids": {"first_frame": ["i2"], "last_frame": ["i1"]},
            },
            {"first_frame_asset_id": "i2", "last_frame_asset_id": "i1"},
        ),
        (
            "video_generation",
            {
                "generation_mode": "multimodal_reference",
                "local_asset_ids": {
                    "reference_images": ["i2", "i1"],
                    "reference_videos": ["v1"],
                    "reference_audios": ["a1"],
                },
            },
            {
                "reference_image_asset_ids": ["i2", "i1"],
                "reference_video_asset_ids": ["v1"],
                "reference_audio_asset_ids": ["a1"],
            },
        ),
        (
            "video_enhancement",
            {"local_asset_ids": {"video": ["v1"]}},
            {"input_asset_id": "v1"},
        ),
        (
            "video_face_blur",
            {"local_asset_ids": {"video": ["v1"]}},
            {"input_asset_id": "v1"},
        ),
        (
            "video_subtitle_extraction",
            {"local_asset_ids": {"video": ["v1"]}},
            {"input_asset_id": "v1"},
        ),
    ],
)
def test_local_inputs_resolve_and_planned_hash_matches_execution(
    node_type, config, expected
):
    repository = InMemoryRepository()
    assets(repository)
    definition = canonicalize_aigc_definition(
        v2_definition([node("model", node_type, 0, config=config)])
    )
    runtime = AigcPipelineRuntime(repository, FakeGateway())
    validate_aigc_dag(definition, available_asset_ids={"i1", "i2", "v1", "a1"})
    model = definition.nodes[0]
    params, upstream = runtime._resolve_task_params(model, [], {"model": model}, {})
    assert upstream == []
    assert all(params[key] == value for key, value in expected.items())
    assert "local_prompt" not in params and "local_asset_ids" not in params
    assert "local_image_slots" not in params and "local_prompt_parts" not in params
    assert runtime._expected_input_hashes(definition, {})["model"] == (
        runtime._hash_resolved_task(model, params, [], {"model": model}, {})
    )

    async def scenario():
        pipeline = repository.create_aigc_pipeline(
            AigcPipelineCreate(name="direct model", definition=definition)
        )
        try:
            run = await runtime.submit_run(
                pipeline.id,
                AigcPipelineRunCreate(mode="full", expected_revision=0),
                idempotency_key="direct",
            )
            await runtime.wait_until_idle()
            assert len(runtime.gateway.tasks) == 1
            assert runtime.gateway.tasks[0].params == params
            detail = repository.get_aigc_run(run.run.id)
            assert detail.nodes[0].status == AigcRunNodeStatus.SUCCEEDED
        finally:
            await runtime.stop()

    run_runtime_scenario(scenario)


def test_wired_ports_shadow_local_values_without_mixing_or_hash_changes():
    repository = InMemoryRepository()
    assets(repository)
    definition = v2_definition(
        [
            node("prompt", "text", 0, config={"text": "wired"}),
            node("image", "image", 0, config={"asset_id": "i1"}),
            node(
                "model",
                "image_to_image",
                300,
                config={
                    "local_prompt": "ignored",
                    "local_asset_ids": {"image": ["i2", "i2"]},
                },
            ),
        ],
        [
            edge("p", "prompt", "text", "model", "prompt"),
            edge("i", "image", "image", "model", "image"),
        ],
    )
    runtime = AigcPipelineRuntime(repository, FakeGateway())
    run_nodes = {
        n.id: type("RunNode", (), {"result": runtime._local_modality_result(n)})()
        for n in definition.nodes[:2]
    }
    model = definition.nodes[-1]
    params, upstream = runtime._resolve_task_params(
        model, definition.edges, {n.id: n for n in definition.nodes}, run_nodes
    )
    assert params["prompt"] == "wired"
    assert params["reference_asset_ids"] == ["i1"]
    assert upstream == ["prompt", "image"]
    original_hash = runtime._expected_input_hashes(definition, {})["model"]
    changed = definition.model_copy(deep=True)
    changed.nodes[-1].config.local_prompt = "still ignored"
    changed.nodes[-1].config.local_asset_ids = {"image": ["missing"]}
    assert runtime._expected_input_hashes(changed, {})["model"] == original_hash


def test_reference_mentions_follow_effective_wires_and_retry_keeps_frozen_order():
    async def scenario():
        repository = InMemoryRepository()
        assets(repository)
        definition = v2_definition(
            [
                node("first", "image", 0, config={"asset_id": "i1"}),
                node("second", "image", 0, config={"asset_id": "i2"}),
                node("model", "image_to_image", 300, config={
                    "local_prompt": "合并第一张.jpg和本地.jpg",
                    "local_asset_ids": {"image": ["i2"]},
                    "local_prompt_parts": [
                        {"type": "text", "text": "合并"},
                        {"type": "reference", "key": "edge:a", "name": "第一张.jpg"},
                        {"type": "text", "text": "和"},
                        {"type": "reference", "key": "local:legacy:0:i2", "name": "本地.jpg"},
                    ],
                }),
            ],
            [
                edge("b", "second", "image", "model", "image"),
                edge("a", "first", "image", "model", "image"),
            ],
        )
        pipeline = repository.create_aigc_pipeline(
            AigcPipelineCreate(name="wired mentions", definition=definition)
        )
        gateway = FakeGateway(fail_node="model")
        runtime = AigcPipelineRuntime(repository, gateway)
        try:
            first = await runtime.submit_run(pipeline.id, AigcPipelineRunCreate(
                expected_revision=0, mode="full",
            ), idempotency_key="initial-mentions")
            await runtime.wait_until_idle()
            assert gateway.tasks[0].params["prompt"] == "合并@图2和本地.jpg"
            assert gateway.tasks[0].params["reference_asset_ids"] == ["i2", "i1"]
            changed = definition.model_copy(deep=True)
            changed.edges.reverse()
            repository.update_aigc_pipeline(pipeline.id, AigcPipelineUpdate(
                expected_revision=0, name=pipeline.name, definition=changed,
            ))
            gateway.fail_node = None
            await runtime.retry_node(first.run.id, "model", idempotency_key="retry-mentions")
            await runtime.wait_until_idle()
            assert gateway.tasks[1].params == gateway.tasks[0].params
            await runtime.submit_run(pipeline.id, AigcPipelineRunCreate(
                expected_revision=1, mode="full",
            ), idempotency_key="reordered-mentions")
            await runtime.wait_until_idle()
            assert gateway.tasks[2].params["prompt"] == "合并@图1和本地.jpg"
            assert gateway.tasks[2].params["reference_asset_ids"] == ["i1", "i2"]
            disconnected = changed.model_copy(update={"edges": []})
            params, _ = runtime._resolve_task_params(
                disconnected.nodes[-1], [], {n.id: n for n in disconnected.nodes}, {}
            )
            assert params["prompt"] == "合并第一张.jpg和@图1"
            assert params["reference_asset_ids"] == ["i2"]
        finally:
            await runtime.stop()

    run_runtime_scenario(scenario)


def test_local_prompt_order_replacement_and_metadata_invalidate_hash():
    repository = InMemoryRepository()
    assets(repository)
    runtime = AigcPipelineRuntime(repository, FakeGateway())
    definition = v2_definition(
        [
            node(
                "model",
                "image_to_image",
                0,
                config={
                    "local_prompt": "local",
                    "local_asset_ids": {"image": ["i1", "i2"]},
                },
            )
        ]
    )
    original_hash = runtime._expected_input_hashes(definition, {})["model"]
    for prompt, ids in [
        ("changed", ["i1", "i2"]),
        ("local", ["i2", "i1"]),
        ("local", ["i1"]),
    ]:
        changed = definition.model_copy(deep=True)
        changed.nodes[0].config.local_prompt = prompt
        changed.nodes[0].config.local_asset_ids = {"image": ids}
        assert runtime._expected_input_hashes(changed, {})["model"] != original_hash
    # Content metadata changes without changing the persisted asset ID.
    repository._assets["i1"].size_bytes += 1
    assert runtime._expected_input_hashes(definition, {})["model"] != original_hash


def test_local_asset_type_is_checked_before_gateway_execution():
    repository = InMemoryRepository()
    assets(repository)
    definition = v2_definition(
        [
            node(
                "model",
                "llm",
                0,
                config={"local_prompt": "local", "local_asset_ids": {"image": ["v1"]}},
            )
        ]
    )
    runtime = AigcPipelineRuntime(repository, FakeGateway())
    with pytest.raises(ValueError, match="incompatible"):
        runtime._resolve_task_params(
            definition.nodes[0], [], {"model": definition.nodes[0]}, {}
        )
    assert runtime.gateway.tasks == []


@pytest.mark.parametrize(
    "config,code",
    [
        (
            {
                "generation_mode": "multimodal_reference",
                "model": "doubao-seedance-2-0-260128",
                "local_asset_ids": {"reference_audios": ["a1"]},
            },
            "audio_only_not_supported",
        ),
        (
            {
                "generation_mode": "multimodal_reference",
                "task_type": "edit",
                "local_prompt": "edit",
            },
            "reference_video_required",
        ),
        (
            {
                "generation_mode": "first_frame",
                "local_asset_ids": {"first_frame": ["missing"]},
            },
            "asset_unavailable",
        ),
    ],
)
def test_local_video_inputs_retain_mode_and_availability_rules(config, code):
    definition = v2_definition([node("model", "video_generation", 0, config=config)])
    with pytest.raises(AigcDagValidationError) as raised:
        validate_aigc_dag(definition, available_asset_ids={"i1", "a1"})
    assert raised.value.code == code
    assert raised.value.node_id == "model"


def test_inactive_local_video_input_neither_blocks_execution_nor_satisfies_active_inputs():
    definition = v2_definition([node(
        "model", "video_generation", 0,
        config={"local_prompt": "ok", "local_asset_ids": {"first_frame": ["missing"]}},
    )])
    assert validate_aigc_dag(definition, available_asset_ids=set()) == ("model",)
    definition.nodes[0].config.local_prompt = None
    with pytest.raises(AigcDagValidationError) as raised:
        validate_aigc_dag(definition, available_asset_ids=set())
    assert raised.value.code == "required_input_missing"


def test_single_local_model_executes_reuses_cache_and_isolates_invalid_branch():
    async def scenario():
        repository = InMemoryRepository()
        definition = v2_definition(
            [
                node("model", "llm", 0, config={"local_prompt": "first"}),
                node("consumer", "llm", 300),
                node("other", "video_enhancement", 600),
            ],
            [edge("consume", "model", "text", "consumer", "prompt")],
        )
        pipeline = repository.create_aigc_pipeline(
            AigcPipelineCreate(name="local branch", definition=definition)
        )
        gateway = FakeGateway()
        runtime = AigcPipelineRuntime(repository, gateway)
        try:
            for index in range(2):
                run = await runtime.submit_run(
                    pipeline.id,
                    AigcPipelineRunCreate(
                        mode="from_node",
                        start_node_id="consumer",
                        expected_revision=repository.get_aigc_pipeline(
                            pipeline.id
                        ).revision,
                    ),
                    idempotency_key=f"local-{index}",
                )
                await runtime.wait_until_idle()
            detail = repository.get_aigc_run(run.run.id)
            assert gateway.calls == {"model": 1, "consumer": 2}
            assert gateway.tasks[0].params["prompt"] == "first"
            assert detail.run.input_snapshot["model"]["local_prompt"] == "first"
            statuses = {n.node_id: n.status for n in detail.nodes}
            assert statuses["model"] == AigcRunNodeStatus.REUSED
            assert statuses["other"] == AigcRunNodeStatus.IDLE
            current = repository.get_aigc_pipeline(pipeline.id)
            changed = current.definition.model_copy(deep=True)
            changed.nodes[0].config.local_prompt = "second"
            repository.update_aigc_pipeline(
                pipeline.id,
                AigcPipelineUpdate(
                    name=current.name,
                    definition=changed,
                    expected_revision=current.revision,
                ),
            )
            await runtime.submit_run(
                pipeline.id,
                AigcPipelineRunCreate(
                    mode="from_node",
                    start_node_id="consumer",
                    expected_revision=repository.get_aigc_pipeline(
                        pipeline.id
                    ).revision,
                ),
                idempotency_key="local-changed",
            )
            await runtime.wait_until_idle()
            assert [
                task.params["prompt"]
                for task in gateway.tasks
                if task.node_id == "model"
            ] == ["first", "second"]
        finally:
            await runtime.stop()

    run_runtime_scenario(scenario)
