from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from threading import Barrier, Event
from typing import Protocol
from uuid import uuid4

import pytest

from backend.app.repositories import (
    InMemoryRepository,
    MySQLRepository,
    RevisionConflictError,
)
from backend.app.schemas import (
    AigcLayerSet,
    AigcPipelineCreate,
    AigcPipelineDefinitionV2,
    AigcPipelineRun,
    AigcPipelineRunNode,
    AigcPipelineUpdate,
    AigcResultAsset,
    AigcResultKind,
    AigcRunNodeStatus,
    AigcTaskResult,
    AssetCreate,
    AssetType,
    Status,
    ToolAssetRole,
)

from backend.tests.test_aigc_executor import edge, layer_set_payload, node


class ModelOutputRepository(Protocol):
    def create_asset(self, data): ...

    def create_aigc_pipeline(self, data): ...

    def get_aigc_pipeline(self, pipeline_id: str): ...

    def update_aigc_pipeline(self, pipeline_id: str, data): ...

    def patch_aigc_pipeline_node_custom_name(self, pipeline_id, node_id, name): ...

    def list_aigc_pipeline_assets(self, pipeline_id: str): ...

    def create_aigc_run(self, run, *, idempotency_key: str, nodes): ...

    def get_aigc_run(self, run_id: str): ...

    def update_aigc_run(self, run_id: str, **changes): ...

    def update_aigc_run_node(self, run_id: str, node_id: str, **changes): ...

    def materialize_aigc_model_output(
        self,
        pipeline_id: str,
        *,
        source_node_id: str,
        run_id: str,
        result: AigcTaskResult,
    ): ...


@pytest.fixture(params=["memory", "mysql"])
def model_output_repository(
    request: pytest.FixtureRequest,
    repository: InMemoryRepository,
    mysql_repository: MySQLRepository,
) -> ModelOutputRepository:
    return repository if request.param == "memory" else mysql_repository


def _definition() -> AigcPipelineDefinitionV2:
    return AigcPipelineDefinitionV2.model_validate(
        {
            "schemaVersion": 2,
            "nodes": [
                {
                    "id": "model",
                    "type": "text_to_image",
                    "position": {"x": 300, "y": 0},
                    "size": {"width": 240, "height": 160},
                    "config": {},
                }
            ],
            "edges": [],
        }
    )


def _result(asset_id: str) -> AigcTaskResult:
    return AigcTaskResult(
        kind=AigcResultKind.ASSETS,
        assets=[
            AigcResultAsset(
                asset_id=asset_id,
                ordinal=0,
                mime_type="image/png",
            )
        ],
    )


def _asset(asset_id: str) -> AssetCreate:
    return AssetCreate(
        id=asset_id,
        tool_asset_role=ToolAssetRole.OUTPUT,
        type=AssetType.GENERATED_IMAGE,
        status=Status.SUCCEEDED,
        object_key=f"aigc/{asset_id}.png",
        mime_type="image/png",
        size_bytes=100,
    )


def _create_run(
    repository: ModelOutputRepository,
    pipeline_id: str,
    result: AigcTaskResult,
    *,
    run_id: str = "run-1",
    status: AigcRunNodeStatus = AigcRunNodeStatus.SUCCEEDED,
):
    pipeline = repository.get_aigc_pipeline(pipeline_id)
    return repository.create_aigc_run(
        AigcPipelineRun(
            id=run_id,
            pipeline_id=pipeline_id,
            run_number=1,
            pipeline_revision=pipeline.revision,
            mode="full",
            status="succeeded",
            definition_snapshot=pipeline.definition,
        ),
        idempotency_key=run_id,
        nodes=[
            AigcPipelineRunNode(
                node_id=node.id,
                included_in_plan=node.id == "model",
                status=status if node.id == "model" else AigcRunNodeStatus.IDLE,
                result=result if node.id == "model" else AigcTaskResult(),
            )
            for node in pipeline.definition.nodes
        ],
    )


def test_layer_output_respects_canvas_and_current_operation(model_output_repository) -> None:
    repository = model_output_repository
    layer_set = AigcLayerSet.model_validate(layer_set_payload())
    result = AigcTaskResult(kind="layer_set", layer_set=layer_set)
    source = node("model", "image_to_image", 0, config={"operation": "layer_decomposition"})
    canvas = node("manual-canvas", "layer_canvas", 600, config={
        "source_layer_set": {
            "id": layer_set.id, "version": layer_set.version, "digest": layer_set.digest,
        },
        "selected_layer_id": "layer-1",
        "transform_patches": [{"layer_id": "layer-1", "x": 150}],
    })
    definition = AigcPipelineDefinitionV2.model_validate({
        "schemaVersion": 2,
        "nodes": [source, canvas],
        "edges": [edge("manual-link", "model", "layers", "manual-canvas", "layers")],
    })
    pipeline = repository.create_aigc_pipeline(
        AigcPipelineCreate(name="existing canvas", definition=definition)
    )
    _create_run(repository, pipeline.id, result)
    reused = repository.materialize_aigc_model_output(
        pipeline.id, source_node_id="model", run_id="run-1", result=result,
    )
    assert not reused.changed
    assert reused.node_id == "manual-canvas"
    assert repository.get_aigc_pipeline(pipeline.id).definition == definition

    switched = repository.update_aigc_pipeline(pipeline.id, AigcPipelineUpdate(
        name=pipeline.name,
        definition=AigcPipelineDefinitionV2.model_validate({
            "schemaVersion": 2,
            "nodes": [node("model", "image_to_image", 0), canvas],
            "edges": [],
        }),
        expected_revision=pipeline.revision,
    ))
    late = repository.materialize_aigc_model_output(
        pipeline.id, source_node_id="model", run_id="run-1", result=result,
    )
    assert not late.changed
    assert late.reason == "source_changed"
    assert repository.get_aigc_pipeline(pipeline.id).revision == switched.revision


def test_repository_materializes_latest_revision_and_backup_reference(
    model_output_repository: ModelOutputRepository,
) -> None:
    model_output_repository.create_asset(_asset("primary"))
    pipeline = model_output_repository.create_aigc_pipeline(
        AigcPipelineCreate(name="materialize", definition=_definition())
    )
    payload = pipeline.definition.model_dump(mode="json", by_alias=True)
    payload["nodes"][0]["position"] = {"x": 444, "y": 123}
    latest = model_output_repository.update_aigc_pipeline(
        pipeline.id,
        AigcPipelineUpdate(
            name="latest name",
            definition=AigcPipelineDefinitionV2.model_validate(payload),
            expected_revision=pipeline.revision,
        ),
    )

    _create_run(model_output_repository, pipeline.id, _result("primary"))
    first = model_output_repository.materialize_aigc_model_output(
        pipeline.id,
        source_node_id="model",
        run_id="run-1",
        result=_result("primary"),
    )
    materialized = model_output_repository.get_aigc_pipeline(pipeline.id)
    duplicate = model_output_repository.materialize_aigc_model_output(
        pipeline.id,
        source_node_id="model",
        run_id="run-1",
        result=_result("primary"),
    )
    unchanged = model_output_repository.get_aigc_pipeline(pipeline.id)

    assert first.reason == "created"
    assert materialized.revision == latest.revision + 1
    assert materialized.name == "latest name"
    assert materialized.definition.nodes[0].position.x == 444
    generated = next(
        node
        for node in materialized.definition.nodes
        if node.id == first.node_id
    )
    assert generated.config.asset_id == "primary"
    assert duplicate.changed is False
    assert unchanged.revision == materialized.revision
    assert [
        (reference.node_id, reference.slot, reference.asset_id)
        for reference in model_output_repository.list_aigc_pipeline_assets(
            pipeline.id
        )
    ] == [(generated.id, "image", "primary")]


def test_repository_detaches_deleted_edge_but_keeps_backup_asset(
    model_output_repository: ModelOutputRepository,
) -> None:
    model_output_repository.create_asset(_asset("primary"))
    pipeline = model_output_repository.create_aigc_pipeline(
        AigcPipelineCreate(name="detach", definition=_definition())
    )
    _create_run(model_output_repository, pipeline.id, _result("primary"))
    created = model_output_repository.materialize_aigc_model_output(
        pipeline.id,
        source_node_id="model",
        run_id="run-1",
        result=_result("primary"),
    )
    materialized = model_output_repository.get_aigc_pipeline(pipeline.id)
    payload = materialized.definition.model_dump(mode="json", by_alias=True)
    payload["edges"] = []

    detached = model_output_repository.update_aigc_pipeline(
        pipeline.id,
        AigcPipelineUpdate(
            name=materialized.name,
            definition=AigcPipelineDefinitionV2.model_validate(payload),
            expected_revision=materialized.revision,
        ),
    )

    old = next(node for node in detached.definition.nodes if node.id == created.node_id)
    assert old.config.asset_id == "primary"
    assert old.config.generated_by_model_node_id is None
    assert old.config.generated_output_handle is None
    assert old.config.generated_from_run_id is None
    assert [
        reference.asset_id
        for reference in model_output_repository.list_aigc_pipeline_assets(
            pipeline.id
        )
    ] == ["primary"]


def test_repository_materialization_advances_revision_without_losing_updates(
    model_output_repository: ModelOutputRepository,
) -> None:
    model_output_repository.create_asset(_asset("primary"))
    pipeline = model_output_repository.create_aigc_pipeline(
        AigcPipelineCreate(name="concurrent revision", definition=_definition())
    )
    _create_run(model_output_repository, pipeline.id, _result("primary"))
    materialized = model_output_repository.materialize_aigc_model_output(
        pipeline.id,
        source_node_id="model",
        run_id="run-1",
        result=_result("primary"),
    )

    stale_payload = pipeline.definition.model_dump(mode="json", by_alias=True)
    stale_payload["nodes"][0]["position"] = {"x": 999, "y": 999}
    with pytest.raises(RevisionConflictError):
        model_output_repository.update_aigc_pipeline(
            pipeline.id,
            AigcPipelineUpdate(
                name=pipeline.name,
                definition=AigcPipelineDefinitionV2.model_validate(
                    stale_payload
                ),
                expected_revision=pipeline.revision,
            ),
        )

    current = model_output_repository.get_aigc_pipeline(pipeline.id)
    assert current.revision == pipeline.revision + 1
    assert current.definition.nodes[0].position.x == 300
    assert any(node.id == materialized.node_id for node in current.definition.nodes)


def test_repository_materialization_write_rolls_back_atomically(
    model_output_repository: ModelOutputRepository,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    model_output_repository.create_asset(_asset("primary"))
    pipeline = model_output_repository.create_aigc_pipeline(
        AigcPipelineCreate(name="rollback", definition=_definition())
    )
    _create_run(model_output_repository, pipeline.id, _result("primary"))

    replace = model_output_repository._replace_aigc_pipeline_assets

    def fail_write(*args, **kwargs):
        replace(*args, **kwargs)
        raise RuntimeError("forced materialization failure")

    monkeypatch.setattr(
        model_output_repository,
        "_replace_aigc_pipeline_assets",
        fail_write,
    )
    with pytest.raises(RuntimeError, match="forced materialization failure"):
        model_output_repository.materialize_aigc_model_output(
            pipeline.id,
            source_node_id="model",
            run_id="run-1",
            result=_result("primary"),
        )

    after = model_output_repository.get_aigc_pipeline(pipeline.id)
    assert after.revision == pipeline.revision
    assert after.definition == pipeline.definition
    assert model_output_repository.list_aigc_pipeline_assets(pipeline.id) == []


@pytest.mark.parametrize("source_type", ["llm", "video_subtitle_extraction"])
def test_repository_text_subtitle_rerun_preserves_user_edits_and_edges(
    model_output_repository, source_type,
) -> None:
    repository = model_output_repository
    is_text = source_type == "llm"
    if not is_text:
        for asset_id in ("first", "second"):
            repository.create_asset(AssetCreate(
                id=asset_id, type=AssetType.SUBTITLE, status=Status.SUCCEEDED,
                tool_asset_role=ToolAssetRole.OUTPUT,
                object_key=f"aigc/{asset_id}.srt",
                mime_type="application/x-subrip", size_bytes=100,
            ))
    def result(value):
        return (
            AigcTaskResult(kind="text", text=value) if is_text else
            AigcTaskResult(kind="assets", assets=[
                AigcResultAsset(asset_id=value, ordinal=0, mime_type="application/x-subrip")
            ])
        )
    payload = _definition().model_dump(mode="json", by_alias=True)
    payload["nodes"][0]["type"] = source_type
    payload["nodes"][0]["config"] = {}
    handle = "text" if is_text else "subtitle"
    payload["nodes"].append({
        "id": "manual", "type": handle, "position": {"x": 620, "y": 0},
        "size": {"width": 240, "height": 160}, "config": {},
    })
    payload["edges"].append({
        "id": "manual-edge", "sourceNodeId": "model", "sourceHandle": handle,
        "targetNodeId": "manual", "targetHandle": handle,
    })
    pipeline = repository.create_aigc_pipeline(AigcPipelineCreate(
        name="modalities", definition=AigcPipelineDefinitionV2.model_validate(payload),
    ))
    old_run = _create_run(repository, pipeline.id, result("first"))
    first = repository.materialize_aigc_model_output(
        pipeline.id, source_node_id="model", run_id="run-1", result=result("first"),
    )
    current = repository.get_aigc_pipeline(pipeline.id)
    payload = current.definition.model_dump(mode="json", by_alias=True)
    generated = next(n for n in payload["nodes"] if n["id"] == first.node_id)
    generated.update({
        "position": {"x": 1234, "y": 567}, "size": {"width": 321, "height": 234},
        "custom_name": "user name",
    })
    payload["viewport"] = {"x": 456, "y": 789, "zoom": 0.6}
    payload["nodes"].append({
        "id": "consumer", "type": handle, "position": {"x": 1800, "y": 0},
        "size": {"width": 240, "height": 160}, "config": {},
    })
    payload["edges"].append({
        "id": "extra", "sourceNodeId": first.node_id, "sourceHandle": handle,
        "targetNodeId": "consumer", "targetHandle": handle,
    })
    edited = repository.update_aigc_pipeline(pipeline.id, AigcPipelineUpdate(
        name="edited", definition=AigcPipelineDefinitionV2.model_validate(payload),
        expected_revision=current.revision,
    ))
    new_run = _create_run(
        repository, pipeline.id, result("second"), run_id="run-2",
        status=AigcRunNodeStatus.REUSED,
    )
    rerun = repository.materialize_aigc_model_output(
        pipeline.id, source_node_id="model", run_id="run-2", result=result("second"),
    )
    restored = repository.get_aigc_pipeline(pipeline.id)
    node = next(n for n in restored.definition.nodes if n.id == first.node_id)
    assert rerun.node_id == first.node_id
    assert node.custom_name == "user name"
    assert node.position.x == 1234 and node.position.y == 567
    assert node.size.width == 321 and node.size.height == 234
    assert getattr(node.config, "text" if is_text else "asset_id") == "second"
    assert node.config.generated_from_run_id == new_run.run.id
    assert restored.definition.edges == edited.definition.edges
    assert restored.definition.viewport == edited.definition.viewport
    assert restored.revision == edited.revision + 1
    assert repository.get_aigc_run(old_run.run.id).run.definition_snapshot == old_run.run.definition_snapshot
    assert repository.get_aigc_run(new_run.run.id).run.definition_snapshot == new_run.run.definition_snapshot
    refs = repository.list_aigc_pipeline_assets(pipeline.id)
    assert [ref.asset_id for ref in refs] == ([] if is_text else ["second"])


@pytest.mark.parametrize(
    ("status", "changes", "reason"),
    [
        (AigcRunNodeStatus.FAILED, {}, "result_not_committed"),
        (AigcRunNodeStatus.CANCELED, {}, "result_not_committed"),
        (AigcRunNodeStatus.RUNNING, {}, "result_not_committed"),
        (AigcRunNodeStatus.SUCCEEDED, {"cancellation_requested": True}, "run_canceled"),
        (AigcRunNodeStatus.SUCCEEDED, {"status": "canceled"}, "run_canceled"),
    ],
)
def test_repository_rejects_failed_canceled_or_uncommitted(
    model_output_repository, status, changes, reason,
) -> None:
    repository = model_output_repository
    pipeline = repository.create_aigc_pipeline(
        AigcPipelineCreate(name="guard", definition=_definition())
    )
    _create_run(repository, pipeline.id, _result("missing"), status=status)
    if changes:
        repository.update_aigc_run("run-1", **changes)
    before = repository.get_aigc_pipeline(pipeline.id)
    skipped = repository.materialize_aigc_model_output(
        pipeline.id, source_node_id="model", run_id="run-1", result=_result("missing"),
    )
    assert skipped.reason == reason
    assert repository.get_aigc_pipeline(pipeline.id) == before


def test_repository_rejects_old_run_even_before_newer_hook_and_wrong_result(
    model_output_repository,
) -> None:
    repository = model_output_repository
    repository.create_asset(_asset("primary"))
    pipeline = repository.create_aigc_pipeline(
        AigcPipelineCreate(name="ordering", definition=_definition())
    )
    _create_run(repository, pipeline.id, _result("primary"))
    _create_run(repository, pipeline.id, _result("primary"), run_id="run-2")
    before = repository.get_aigc_pipeline(pipeline.id)
    for run_id, result, reason in [
        ("run-1", _result("primary"), "stale_run"),
        ("run-2", _result("different"), "result_not_committed"),
        ("nonexistent", _result("primary"), "run_unavailable"),
    ]:
        skipped = repository.materialize_aigc_model_output(
            pipeline.id, source_node_id="model", run_id=run_id, result=result,
        )
        assert skipped.reason == reason
        assert not skipped.changed
    created = repository.materialize_aigc_model_output(
        pipeline.id, source_node_id="model", run_id="run-2", result=_result("primary"),
    )
    stale = repository.materialize_aigc_model_output(
        pipeline.id, source_node_id="model", run_id="run-1", result=_result("primary"),
    )
    assert created.changed and stale.reason == "stale_run"
    assert repository.get_aigc_pipeline(pipeline.id).revision == before.revision + 1
    repository.update_aigc_run("run-2", status="canceled", cancellation_requested=True)
    before = repository.get_aigc_pipeline(pipeline.id)
    stale = repository.materialize_aigc_model_output(
        pipeline.id, source_node_id="model", run_id="run-1", result=_result("primary"),
    )
    assert stale.reason == "stale_run"
    assert repository.get_aigc_pipeline(pipeline.id) == before


@pytest.mark.parametrize("source_type", ["llm", "video_subtitle_extraction"])
def test_repository_detach_preserves_content_and_rebuilds_new_node(
    model_output_repository, source_type,
) -> None:
    repository = model_output_repository
    payload = _definition().model_dump(mode="json", by_alias=True)
    payload["nodes"][0]["type"] = source_type
    payload["nodes"][0]["config"] = {}
    is_text = source_type == "llm"
    if not is_text:
        repository.create_asset(AssetCreate(
            id="srt", type=AssetType.SUBTITLE, status=Status.SUCCEEDED,
            tool_asset_role=ToolAssetRole.OUTPUT,
            object_key="aigc/srt.srt", mime_type="application/x-subrip", size_bytes=100,
        ))
    result = (
        AigcTaskResult(kind="text", text="kept") if is_text else
        AigcTaskResult(kind="assets", assets=[
            AigcResultAsset(asset_id="srt", ordinal=0, mime_type="application/x-subrip")
        ])
    )
    pipeline = repository.create_aigc_pipeline(AigcPipelineCreate(
        name="detach modalities", definition=AigcPipelineDefinitionV2.model_validate(payload),
    ))
    _create_run(repository, pipeline.id, result)
    first = repository.materialize_aigc_model_output(
        pipeline.id, source_node_id="model", run_id="run-1", result=result,
    )
    current = repository.get_aigc_pipeline(pipeline.id)
    payload = current.definition.model_dump(mode="json", by_alias=True)
    payload["edges"] = []
    repository.update_aigc_pipeline(pipeline.id, AigcPipelineUpdate(
        name=current.name, definition=AigcPipelineDefinitionV2.model_validate(payload),
        expected_revision=current.revision,
    ))
    _create_run(repository, pipeline.id, result, run_id="run-2")
    second = repository.materialize_aigc_model_output(
        pipeline.id, source_node_id="model", run_id="run-2", result=result,
    )
    assert second.node_id != first.node_id
    current = repository.get_aigc_pipeline(pipeline.id)
    old = next(n for n in current.definition.nodes if n.id == first.node_id)
    assert old.config.generated_by_model_node_id is None
    assert getattr(old.config, "text" if is_text else "asset_id") == ("kept" if is_text else "srt")
    assert len(current.definition.edges) == 1


@pytest.mark.parametrize("change", ["deleted", "different_model", "ordinary_node"])
def test_repository_rejects_source_changes_from_run_snapshot(
    model_output_repository, change,
) -> None:
    repository = model_output_repository
    pipeline = repository.create_aigc_pipeline(
        AigcPipelineCreate(name="source changes", definition=_definition())
    )
    _create_run(repository, pipeline.id, _result("missing"))
    payload = pipeline.definition.model_dump(mode="json", by_alias=True)
    if change == "deleted":
        payload["nodes"] = []
    else:
        payload["nodes"][0]["type"] = "video_generation" if change == "different_model" else "text"
        payload["nodes"][0]["config"] = {}
    updated = repository.update_aigc_pipeline(pipeline.id, AigcPipelineUpdate(
        name=pipeline.name, definition=AigcPipelineDefinitionV2.model_validate(payload),
        expected_revision=pipeline.revision,
    ))
    skipped = repository.materialize_aigc_model_output(
        pipeline.id, source_node_id="model", run_id="run-1", result=_result("missing"),
    )
    assert skipped.reason == "source_changed"
    assert repository.get_aigc_pipeline(pipeline.id) == updated


def test_repository_concurrent_duplicate_materialization_is_atomic(
    model_output_repository,
) -> None:
    repository = model_output_repository
    repository.create_asset(_asset("primary"))
    pipeline = repository.create_aigc_pipeline(
        AigcPipelineCreate(name="parallel", definition=_definition())
    )
    _create_run(repository, pipeline.id, _result("primary"), run_id=str(uuid4()))
    run_id = repository.list_aigc_runs(pipeline.id)[0].id
    barrier = Barrier(4)
    def materialize(_):
        barrier.wait(timeout=5)
        return repository.materialize_aigc_model_output(
            pipeline.id, source_node_id="model", run_id=run_id, result=_result("primary"),
        )
    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(materialize, range(4)))
    current = repository.get_aigc_pipeline(pipeline.id)
    assert sum(item.changed for item in results) == 1
    assert len(current.definition.nodes) == 2
    assert len(current.definition.edges) == 1
    assert current.revision == 1
    assert [ref.asset_id for ref in repository.list_aigc_pipeline_assets(pipeline.id)] == [
        "primary",
    ]


@pytest.mark.parametrize("fail_write", [False, True])
def test_repository_concurrent_edit_survives_materialization_commit_or_rollback(
    model_output_repository,
    monkeypatch: pytest.MonkeyPatch,
    fail_write: bool,
) -> None:
    repository = model_output_repository
    for asset_id in ("first", "second"):
        repository.create_asset(_asset(asset_id))
    pipeline = repository.create_aigc_pipeline(
        AigcPipelineCreate(name="concurrent output", definition=_definition())
    )
    old_run = _create_run(repository, pipeline.id, _result("first"))
    created = repository.materialize_aigc_model_output(
        pipeline.id, source_node_id="model", run_id=old_run.run.id,
        result=_result("first"),
    )
    new_run = _create_run(repository, pipeline.id, _result("second"), run_id="run-2")
    current = repository.get_aigc_pipeline(pipeline.id)
    payload = current.definition.model_dump(mode="json", by_alias=True)
    output = next(node for node in payload["nodes"] if node["id"] == created.node_id)
    output["position"] = {"x": 1234, "y": 567}
    output["size"] = {"width": 321, "height": 234}
    payload["viewport"] = {"x": 456, "y": 789, "zoom": 0.6}
    edited = repository.update_aigc_pipeline(pipeline.id, AigcPipelineUpdate(
        name="latest edit", definition=AigcPipelineDefinitionV2.model_validate(payload),
        expected_revision=current.revision,
    ))
    refs_before = repository.list_aigc_pipeline_assets(pipeline.id)
    replacing = Event()
    edit_started = Event()
    replace = repository._replace_aigc_pipeline_assets

    def observed_replace(*args, **kwargs):
        replace(*args, **kwargs)
        replacing.set()
        assert edit_started.wait(timeout=5)
        if fail_write:
            raise RuntimeError("forced concurrent materialization failure")

    monkeypatch.setattr(repository, "_replace_aigc_pipeline_assets", observed_replace)

    def edit_name():
        edit_started.set()
        return repository.patch_aigc_pipeline_node_custom_name(
            pipeline.id, created.node_id, "concurrent user name",
        )

    with ThreadPoolExecutor(max_workers=2) as pool:
        materialize = pool.submit(
            repository.materialize_aigc_model_output,
            pipeline.id, source_node_id="model", run_id=new_run.run.id,
            result=_result("second"),
        )
        assert replacing.wait(timeout=5)
        edit = pool.submit(edit_name)
        if fail_write:
            with pytest.raises(RuntimeError, match="forced concurrent materialization"):
                materialize.result(timeout=10)
        else:
            assert materialize.result(timeout=10).node_id == created.node_id
        edit.result(timeout=10)

    restored = repository.get_aigc_pipeline(pipeline.id)
    output = next(node for node in restored.definition.nodes if node.id == created.node_id)
    assert restored.revision == edited.revision + (1 if fail_write else 2)
    assert restored.name == edited.name
    assert restored.definition.viewport == edited.definition.viewport
    assert restored.definition.edges == edited.definition.edges
    assert len(restored.definition.nodes) == len(edited.definition.nodes)
    assert output.position.x == 1234 and output.position.y == 567
    assert output.size.width == 321 and output.size.height == 234
    assert output.custom_name == "concurrent user name"
    assert output.config.asset_id == ("first" if fail_write else "second")
    assert output.config.generated_from_run_id == (
        old_run.run.id if fail_write else new_run.run.id
    )
    refs = repository.list_aigc_pipeline_assets(pipeline.id)
    if fail_write:
        assert refs == refs_before
    else:
        assert [(ref.node_id, ref.asset_id) for ref in refs] == [
            (created.node_id, "second"),
        ]
    for run in (old_run, new_run):
        assert repository.get_aigc_run(run.run.id).run.definition_snapshot == (
            run.run.definition_snapshot
        )
