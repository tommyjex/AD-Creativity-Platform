from __future__ import annotations

import pytest
from test_aigc_executor import (
    FakeGateway,
    create_image_asset,
    edge,
    node,
    run_runtime_scenario,
    v2_definition,
)

import backend.app.services.aigc_executor as executor_module
from backend.app.repositories import InMemoryRepository
from backend.app.schemas import (
    AigcPipelineCreate,
    AigcPipelineRun,
    AigcPipelineRunCreate,
    AigcPipelineRunNode,
    AigcPipelineRunStatus,
    AigcPipelineTaskAttempt,
    AigcPipelineUpdate,
    AigcResultAsset,
    AigcRunNodeStatus,
    AigcTaskType,
)
from backend.app.services.aigc_dag import (
    AigcDagValidationError,
    validate_aigc_dag,
)
from backend.app.services.aigc_executor import (
    AigcPipelineRuntime,
    _normalized_node_config,
    _task_type,
    _validate_resolved_image_params,
)

MODEL_55 = "doubao-seedream-5-5-261028"
MODEL_50 = "doubao-seedream-5-0-pro-260628"


def generation_definition(
    *,
    operation="text_to_image",
    mode=None,
    model=MODEL_55,
    image_count=0,
    downstream=False,
    image_format="jpeg",
    auto_route=False,
    local_reference=None,
):
    config = {"operation": operation, "model": model, "format": image_format}
    if auto_route:
        config["auto_route"] = True
    if local_reference:
        config["local_asset_ids"] = {"image": [local_reference]}
    if mode is not None:
        config["generation_mode"] = mode
    nodes = [
        node("prompt", "text", 0, config={"text": "a glass bottle"}),
        node("generate", "image_to_image", 300, config=config),
    ]
    edges = [edge("prompt-generate", "prompt", "text", "generate", "prompt")]
    for index in range(image_count):
        source_id = f"reference-{index}"
        nodes.append(node(source_id, "image", 0, config={"asset_id": source_id}))
        edges.append(edge(f"ref-{index}", source_id, "image", "generate", "image"))
    if downstream:
        nodes.extend(
            [
                node("relay", "image", 600),
                node("consumer", "image_to_image", 900),
                node("other", "llm", 300),
            ]
        )
        edges.extend(
            [
                edge("generate-relay", "generate", "image", "relay", "image"),
                edge("relay-consumer", "relay", "image", "consumer", "image"),
                edge("prompt-consumer", "prompt", "text", "consumer", "prompt"),
                edge("prompt-other", "prompt", "text", "other", "prompt"),
            ]
        )
    return v2_definition(nodes, edges)


@pytest.mark.parametrize(
    "wired,local_reference,expected",
    [
        (False, None, []),
        (False, "local-reference", ["local-reference"]),
        (True, "local-reference", ["reference-0"]),
    ],
)
def test_auto_image_route_uses_effective_image_inputs(wired, local_reference, expected):
    async def scenario():
        repository = InMemoryRepository()
        for asset_id in ["local-reference", "reference-0"]:
            create_image_asset(repository, asset_id)
        definition = generation_definition(
            operation="image_to_image", auto_route=True,
            image_count=int(wired), local_reference=local_reference,
        )
        pipeline = repository.create_aigc_pipeline(
            AigcPipelineCreate(name="automatic image route", definition=definition)
        )
        gateway = FakeGateway()
        runtime = AigcPipelineRuntime(repository, gateway)
        try:
            await runtime.submit_run(
                pipeline.id,
                AigcPipelineRunCreate(expected_revision=0, mode="full"),
                idempotency_key="automatic-image-route",
            )
            await runtime.wait_until_idle()
            return gateway.tasks[0]
        finally:
            await runtime.stop()

    task = run_runtime_scenario(scenario)
    assert task.type == (AigcTaskType.IMAGE_TO_IMAGE if expected else AigcTaskType.TEXT_TO_IMAGE)
    assert task.params["operation"] == task.type.value
    assert task.params.get("reference_asset_ids", []) == expected
    assert "auto_route" not in task.params


@pytest.mark.parametrize(
    "mode,background", [("basic", "opaque"), ("rgba", "transparent")]
)
def test_unified_text_generation_freezes_mode_without_image(mode, background):
    async def scenario():
        repository = InMemoryRepository()
        definition = generation_definition(mode=mode)
        pipeline = repository.create_aigc_pipeline(
            AigcPipelineCreate(name="unified text", definition=definition)
        )
        gateway = FakeGateway()
        runtime = AigcPipelineRuntime(repository, gateway)
        expected_hash = runtime._expected_input_hashes(definition, {})["generate"]
        try:
            run = await runtime.submit_run(
                pipeline.id,
                AigcPipelineRunCreate(expected_revision=0, mode="full"),
                idempotency_key=f"text-{mode}",
            )
            await runtime.wait_until_idle()
            return repository.get_aigc_run(run.run.id), gateway.tasks, expected_hash
        finally:
            await runtime.stop()

    detail, tasks, expected_hash = run_runtime_scenario(scenario)
    task = tasks[0]
    assert task.type == AigcTaskType.TEXT_TO_IMAGE
    assert task.params["operation"] == "text_to_image"
    assert task.params["generation_mode"] == mode
    assert task.params["background"] == background
    assert task.params["format"] == ("png" if mode == "rgba" else "jpeg")
    assert task.params["prompt"] == "a glass bottle"
    assert not {"image", "reference_asset_ids", "source_asset_id"} & task.params.keys()
    assert detail.nodes[-1].input_hash == expected_hash


@pytest.mark.parametrize("image_count", [1, 10])
@pytest.mark.parametrize("mode", ["basic", "rgba"])
def test_unified_image_generation_preserves_reference_order(image_count, mode):
    async def scenario():
        repository = InMemoryRepository()
        for index in range(image_count):
            create_image_asset(repository, f"reference-{index}")
        definition = generation_definition(
            operation="image_to_image", image_count=image_count, mode=mode
        )
        # Definition order, not lexical source IDs or edge IDs, defines image numbering.
        definition = definition.model_copy(
            update={"edges": list(reversed(definition.edges))}
        )
        pipeline = repository.create_aigc_pipeline(
            AigcPipelineCreate(name="unified references", definition=definition)
        )
        gateway = FakeGateway()
        runtime = AigcPipelineRuntime(repository, gateway)
        expected_hash = runtime._expected_input_hashes(definition, {})["generate"]
        try:
            run = await runtime.submit_run(
                pipeline.id,
                AigcPipelineRunCreate(expected_revision=0, mode="full"),
                idempotency_key=f"references-{image_count}-{mode}",
            )
            await runtime.wait_until_idle()
            return gateway.tasks[0], repository.get_aigc_run(run.run.id), expected_hash
        finally:
            await runtime.stop()

    task, detail, expected_hash = run_runtime_scenario(scenario)
    assert task.type == AigcTaskType.IMAGE_TO_IMAGE
    assert task.params["reference_asset_ids"] == [
        f"reference-{index}" for index in reversed(range(image_count))
    ]
    assert task.params["generation_mode"] == mode
    assert task.params["background"] == ("transparent" if mode == "rgba" else "opaque")
    assert detail.nodes[1].input_hash == expected_hash


def test_switch_to_text_keeps_image_edge_and_reports_locatable_error():
    definition = generation_definition(image_count=1)
    before = definition.model_dump(mode="json")
    with pytest.raises(AigcDagValidationError) as raised:
        validate_aigc_dag(definition)
    assert raised.value.code == "input_not_allowed_for_operation"
    assert raised.value.node_id == "generate"
    assert raised.value.edge_id == "ref-0"
    assert definition.model_dump(mode="json") == before


@pytest.mark.parametrize("operation", ["text_to_image", "image_to_image"])
def test_unified_generation_requires_prompt(operation):
    definition = generation_definition(
        operation=operation, image_count=int(operation == "image_to_image")
    )
    definition = definition.model_copy(
        update={
            "edges": [
                item for item in definition.edges if item.target_handle != "prompt"
            ]
        }
    )
    with pytest.raises(AigcDagValidationError) as raised:
        validate_aigc_dag(definition)
    assert raised.value.code == "required_input_missing"
    assert raised.value.node_id == "generate"


def test_generation_hash_missing_mode_equals_basic_but_not_rgba():
    runtime = AigcPipelineRuntime(InMemoryRepository(), FakeGateway())
    missing = generation_definition()
    basic = generation_definition(mode="basic")
    rgba = generation_definition(mode="rgba")
    assert runtime._expected_input_hashes(
        missing, {}
    ) == runtime._expected_input_hashes(basic, {})
    assert runtime._expected_input_hashes(basic, {}) != runtime._expected_input_hashes(
        rgba, {}
    )
    assert _normalized_node_config(missing.nodes[1])["generation_mode"] == "basic"
    assert "generation_mode" not in runtime._hashable_node_config(basic.nodes[1])


def test_generation_mode_invalidates_cached_downstream_only():
    async def scenario():
        repository = InMemoryRepository()
        create_image_asset(repository, "basic-result")
        create_image_asset(repository, "rgba-result")
        gateway = FakeGateway(
            result_assets_by_node={
                "generate": [
                    AigcResultAsset(
                        asset_id="basic-result", ordinal=0, mime_type="image/png"
                    )
                ]
            }
        )
        runtime = AigcPipelineRuntime(repository, gateway)
        pipeline = repository.create_aigc_pipeline(
            AigcPipelineCreate(
                name="mode cache",
                definition=generation_definition(mode="basic", downstream=True),
            )
        )
        try:
            first = await runtime.submit_run(
                pipeline.id,
                AigcPipelineRunCreate(expected_revision=0, mode="full"),
                idempotency_key="cache-basic",
            )
            await runtime.wait_until_idle()
            basic = repository.get_aigc_run(first.run.id)
            cached = await runtime.submit_run(
                pipeline.id,
                AigcPipelineRunCreate(
                    expected_revision=repository.get_aigc_pipeline(pipeline.id).revision,
                    mode="from_node", start_node_id="consumer",
                ),
                idempotency_key="cache-reuse",
            )
            await runtime.wait_until_idle()
            reused = repository.get_aigc_run(cached.run.id)
            pipeline = repository.update_aigc_pipeline(
                pipeline.id,
                AigcPipelineUpdate(
                    expected_revision=repository.get_aigc_pipeline(pipeline.id).revision,
                    name=pipeline.name,
                    definition=generation_definition(mode="rgba", downstream=True),
                ),
            )
            gateway.result_assets_by_node["generate"] = [
                AigcResultAsset(
                    asset_id="rgba-result", ordinal=0, mime_type="image/png"
                )
            ]
            changed = await runtime.submit_run(
                pipeline.id,
                AigcPipelineRunCreate(
                    expected_revision=pipeline.revision,
                    mode="from_node",
                    start_node_id="consumer",
                ),
                idempotency_key="cache-rgba",
            )
            await runtime.wait_until_idle()
            return basic, reused, repository.get_aigc_run(changed.run.id), gateway.calls
        finally:
            await runtime.stop()

    basic, reused, changed, calls = run_runtime_scenario(scenario)
    before = {item.node_id: item for item in basic.nodes}
    after = {item.node_id: item for item in changed.nodes}
    assert (
        next(item for item in reused.nodes if item.node_id == "generate").status
        == AigcRunNodeStatus.REUSED
    )
    assert after["generate"].status == AigcRunNodeStatus.SUCCEEDED
    assert after["generate"].input_hash != before["generate"].input_hash
    assert after["consumer"].input_hash != before["consumer"].input_hash
    assert after["other"].input_hash == before["other"].input_hash
    assert calls == {"generate": 2, "consumer": 3, "other": 1}


@pytest.mark.parametrize("automatic", [False, True])
@pytest.mark.parametrize("downstream", [False, True])
def test_generation_retry_uses_frozen_rgba_after_draft_change(automatic, downstream):
    async def scenario():
        repository = InMemoryRepository()
        original = generation_definition(mode="rgba", downstream=downstream)
        pipeline = repository.create_aigc_pipeline(
            AigcPipelineCreate(name="mode retry", definition=original)
        )
        gateway = FakeGateway(
            retry_first=automatic, fail_node=None if automatic else "generate"
        )
        runtime = AigcPipelineRuntime(repository, gateway)
        try:
            first = await runtime.submit_run(
                pipeline.id,
                AigcPipelineRunCreate(expected_revision=0, mode="full"),
                idempotency_key=f"retry-first-{automatic}",
            )
            snapshot = first.run.definition_snapshot.model_dump(mode="json")
            repository.update_aigc_pipeline(
                pipeline.id,
                AigcPipelineUpdate(
                    expected_revision=0,
                    name=pipeline.name,
                    definition=generation_definition(
                        mode="basic", model=MODEL_50, downstream=downstream
                    ),
                ),
            )
            await runtime.wait_until_idle()
            failed = repository.get_aigc_run(first.run.id)
            frozen = failed.nodes[1].attempts[0].params.copy()
            retry_id = first.run.id
            if not automatic:
                gateway.fail_node = None
                retry = await runtime.retry_node(
                    first.run.id, "generate", idempotency_key="manual-mode-retry"
                )
                retry_id = retry.run.id
                await runtime.wait_until_idle()
            assert (
                repository.get_aigc_run(
                    first.run.id
                ).run.definition_snapshot.model_dump(mode="json")
                == snapshot
            )
            assert (
                repository.get_aigc_run(first.run.id).nodes[1].attempts[0].params
                == frozen
            )
            final = repository.get_aigc_run(retry_id)
            assert final.run.status == AigcPipelineRunStatus.SUCCEEDED
            assert final.run.definition_snapshot.model_dump(mode="json") == snapshot
            if downstream:
                final_nodes = {item.node_id: item for item in final.nodes}
                assert final_nodes["consumer"].status == AigcRunNodeStatus.SUCCEEDED
                if not automatic:
                    assert final_nodes["other"].status == AigcRunNodeStatus.IDLE
            tasks = [task for task in gateway.tasks if task.node_id == "generate"]
            return tasks, failed.nodes[1].input_hash, final.nodes[1].input_hash
        finally:
            await runtime.stop()

    tasks, first_hash, final_hash = run_runtime_scenario(scenario)
    assert len(tasks) == 2
    assert tasks[0].params == tasks[1].params
    assert tasks[1].params["generation_mode"] == "rgba"
    assert tasks[1].params["background"] == "transparent"
    assert tasks[1].params["format"] == "png"
    assert tasks[1].params["model"] == MODEL_55
    assert first_hash == final_hash


@pytest.mark.parametrize(
    "config",
    [
        {"model": MODEL_50, "generation_mode": "rgba"},
        {"model": MODEL_55, "operation": "image_edit"},
        {"model": MODEL_55, "generation_mode": "invalid"},
    ],
)
def test_resolved_generation_maintains_contract_validation(config):
    params = {"operation": "text_to_image", "prompt": "bottle", **config}
    with pytest.raises(ValueError):
        _validate_resolved_image_params(params)


def test_legacy_text_node_still_resolves_text_task_type():
    definition = v2_definition([node("legacy", "text_to_image", 0)])
    assert _task_type(definition.nodes[0]) == AigcTaskType.TEXT_TO_IMAGE


def test_basic_50_does_not_add_background():
    definition = generation_definition(mode="basic", model=MODEL_50)
    assert "background" not in _normalized_node_config(definition.nodes[1])


def create_legacy_frozen_task(repository, params):
    definition = v2_definition([node("legacy", "text_to_image", 0)])
    pipeline = repository.create_aigc_pipeline(
        AigcPipelineCreate(name="historical text task", definition=definition)
    )
    run = repository.create_aigc_run(
        AigcPipelineRun(
            pipeline_id=pipeline.id,
            pipeline_revision=pipeline.revision,
            run_number=1,
            mode="full",
            definition_snapshot=definition,
        ),
        idempotency_key="historical-run",
        nodes=[
            AigcPipelineRunNode(
                node_id="legacy",
                included_in_plan=True,
                status=AigcRunNodeStatus.QUEUED,
                input_hash="a" * 64,
            )
        ],
    )
    task = repository.create_aigc_task_attempt(
        AigcPipelineTaskAttempt(
            pipeline_id=pipeline.id,
            run_id=run.run.id,
            node_id="legacy",
            type=AigcTaskType.TEXT_TO_IMAGE,
            params=params,
        ),
        idempotency_key="historical-attempt",
    )
    return pipeline, run, task


@pytest.mark.parametrize("automatic_retry", [False, True])
def test_queued_legacy_text_task_executes_unchanged(automatic_retry, monkeypatch):
    async def scenario():
        repository = InMemoryRepository()
        params = {
            "model": MODEL_50,
            "prompt": "historical",
            "format": "jpeg",
            "size": "2K",
        }
        _, original, task = create_legacy_frozen_task(repository, params)
        snapshot = original.run.definition_snapshot.model_dump(mode="json")
        gateway = FakeGateway(retry_first=automatic_retry)
        runtime = AigcPipelineRuntime(repository, gateway)
        try:
            monkeypatch.setattr(
                executor_module,
                "_normalized_node_config",
                lambda *_: pytest.fail(
                    "frozen tasks must not use current config validation"
                ),
            )
            await runtime.start()
            await runtime.wait_until_idle()
            detail = repository.get_aigc_run(original.run.id)
            assert detail.run.status == AigcPipelineRunStatus.SUCCEEDED
            assert detail.run.definition_snapshot.model_dump(mode="json") == snapshot
            assert repository.get_aigc_task_attempt(task.task_id).params == params
            return gateway.tasks, params
        finally:
            await runtime.stop()

    tasks, params = run_runtime_scenario(scenario)
    assert len(tasks) == (2 if automatic_retry else 1)
    assert all(
        task.type == AigcTaskType.TEXT_TO_IMAGE and task.params == params
        for task in tasks
    )
    assert "generation_mode" not in tasks[-1].params
    assert "operation" not in tasks[-1].params


@pytest.mark.parametrize("invalid_historical_mode", [False, True])
def test_manual_legacy_retry_replays_frozen_params_without_current_schema(
    invalid_historical_mode, monkeypatch
):
    async def scenario():
        repository = InMemoryRepository()
        params = {
            "model": MODEL_50,
            "prompt": "historical",
            "format": "jpeg",
            "size": "2K",
        }
        if invalid_historical_mode:
            # An opaque historical params bag is not today's editable config.
            params.update(generation_mode="rgba", operation="text_to_image")
        pipeline, original, task = create_legacy_frozen_task(repository, params)
        gateway = FakeGateway(fail_node="legacy")
        runtime = AigcPipelineRuntime(repository, gateway)
        try:
            await runtime.start()
            await runtime.wait_until_idle()
            failed = repository.get_aigc_run(original.run.id)
            snapshot = failed.run.definition_snapshot.model_dump(mode="json")
            repository.update_aigc_pipeline(
                pipeline.id,
                AigcPipelineUpdate(
                    expected_revision=0,
                    name=pipeline.name,
                    definition=generation_definition(mode="rgba"),
                ),
            )
            gateway.fail_node = None
            monkeypatch.setattr(
                executor_module,
                "canonicalize_aigc_definition",
                lambda *_: pytest.fail(
                    "historical retry must not canonicalize the frozen definition"
                ),
            )
            monkeypatch.setattr(
                executor_module,
                "_normalized_node_config",
                lambda *_: pytest.fail(
                    "historical retry must not normalize frozen params"
                ),
            )
            retry = await runtime.retry_node(
                original.run.id, "legacy", idempotency_key="historical-retry"
            )
            await runtime.wait_until_idle()
            final = repository.get_aigc_run(retry.run.id)
            assert final.run.status == AigcPipelineRunStatus.SUCCEEDED
            assert final.run.definition_snapshot.model_dump(mode="json") == snapshot
            assert (
                repository.get_aigc_run(
                    original.run.id
                ).run.definition_snapshot.model_dump(mode="json")
                == snapshot
            )
            assert repository.get_aigc_task_attempt(task.task_id).params == params
            assert final.nodes[0].input_hash == failed.nodes[0].input_hash
            return gateway.tasks, params
        finally:
            await runtime.stop()

    tasks, params = run_runtime_scenario(scenario)
    assert len(tasks) == 2
    assert tasks[1].params == params
    assert tasks[1].type == AigcTaskType.TEXT_TO_IMAGE
    assert tasks[1].task_id != tasks[0].task_id


def test_rgba_image_generation_compiles_bbox_and_hashes_effective_prompt():
    async def scenario():
        repository = InMemoryRepository()
        create_image_asset(repository, "reference-0")
        definition = generation_definition(
            operation="image_to_image", mode="rgba", image_count=1
        )
        payload = definition.model_dump(mode="json", by_alias=True)
        payload["nodes"][0]["config"] = {
            "text": "replace",
            "bbox_references": [
                {"source_node_id": "reference-0", "instruction": "red"}
            ],
        }
        payload["nodes"][2]["config"].update(
            bbox_asset_id="reference-0",
            bbox={"type": "bbox", "x1": 10, "y1": 20, "x2": 300, "y2": 400},
        )
        definition = type(definition).model_validate(payload)
        gateway = FakeGateway()
        runtime = AigcPipelineRuntime(repository, gateway)
        expected_hash = runtime._expected_input_hashes(definition, {})["generate"]
        payload["nodes"][2]["config"]["bbox"]["x1"] = 11
        changed_hash = runtime._expected_input_hashes(
            type(definition).model_validate(payload), {}
        )["generate"]
        pipeline = repository.create_aigc_pipeline(
            AigcPipelineCreate(name="rgba bbox", definition=definition)
        )
        try:
            run = await runtime.submit_run(
                pipeline.id,
                AigcPipelineRunCreate(expected_revision=0, mode="full"),
                idempotency_key="rgba-bbox",
            )
            await runtime.wait_until_idle()
            return (
                gateway.tasks[0],
                repository.get_aigc_run(run.run.id),
                expected_hash,
                changed_hash,
            )
        finally:
            await runtime.stop()

    task, detail, expected_hash, changed_hash = run_runtime_scenario(scenario)
    assert task.params["prompt"] == "replace \u56fe1<bbox>10 20 300 400</bbox> red"
    assert task.params["reference_asset_ids"] == ["reference-0"]
    assert task.params["generation_mode"] == "rgba"
    assert detail.nodes[1].input_hash == expected_hash
    assert changed_hash != expected_hash


@pytest.mark.parametrize(
    "image_count,code",
    [(0, "required_input_missing"), (11, "input_connection_limit_exceeded")],
)
def test_unified_image_generation_rejects_out_of_range_references(image_count, code):
    definition = generation_definition(
        operation="image_to_image", image_count=image_count
    )
    with pytest.raises(AigcDagValidationError) as raised:
        validate_aigc_dag(definition)
    assert raised.value.code == code
    assert raised.value.node_id == "generate"


def test_resolver_rejects_inactive_edge_before_consuming_source():
    definition = generation_definition(image_count=1)
    runtime = AigcPipelineRuntime(InMemoryRepository(), FakeGateway())
    by_id = {item.id: item for item in definition.nodes}
    with pytest.raises(executor_module.AigcResolvedInputError) as raised:
        runtime._resolve_task_params(
            by_id["generate"], [definition.edges[1]], by_id, {}
        )
    assert raised.value.code == "input_not_allowed_for_operation"
