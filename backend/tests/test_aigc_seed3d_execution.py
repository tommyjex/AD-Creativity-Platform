"""Seed3D runtime and repository contracts with deterministic offline assets."""
import asyncio
import io
from datetime import timedelta
from types import SimpleNamespace

import pytest
from PIL import Image

from backend.app.repositories import InMemoryRepository, AssetReferenceConflictError
from backend.app.aigc_run_scope import AigcDagValidationError, effective_aigc_edges, aigc_projection_node_ids
from backend.app.schemas import (
    AigcPipelineCreate, AigcPipelineDefinitionV2, AigcPipelineRunCreate,
    AigcPipelineRunNode, AigcPipelineTaskAssetReference, AigcPipelineUpdate,
    AigcTaskResult, AigcResultAsset, AssetCreate,
)
from backend.app.services.aigc_dag import validate_aigc_dag
from backend.app.services.aigc_executor import AigcPipelineRuntime
from backend.app.services.aigc_gateway import AigcModelGateway
from backend.app.services.aigc_pipeline import canonicalize_aigc_definition
from backend.app.services.seed3d import Seed3DResult
from backend.tests.test_aigc_executor import FakeGateway, node, edge
from backend.tests.test_aigc_model_output_repository import _create_run


def definition(config=None, *, extra=(), edges=()):
    return AigcPipelineDefinitionV2.model_validate({
        "schemaVersion": 2,
        "nodes": [node("model", "model3d_generation", 300, config={
            "local_asset_ids": {"reference_images": ["image"]}, **(config or {}),
        }), *extra], "edges": list(edges),
    })


def asset(repo, asset_id="image", *, model=False):
    return repo.create_asset(AssetCreate(
        id=asset_id, type="generated_model3d" if model else "generated_image",
        status="succeeded", tool_asset_role="input", size_bytes=100,
        mime_type="application/zip" if model else "image/png",
        object_key=f"offline/{asset_id}",
        metadata={"width": 512, "height": 512, **({"model_format": "obj"} if model else {})},
    ))


def result(asset_id="output", file_format="obj"):
    return AigcTaskResult(kind="assets", assets=[AigcResultAsset(
        asset_id=asset_id, ordinal=0, mime_type="application/zip",
        metadata={"model_format": file_format, "asset_type": "generated_model3d"},
    )])


def resolve(runtime, graph, nodes=None):
    model = graph.nodes[0]
    by_id = {n.id: n for n in graph.nodes}
    params, _ = runtime._resolve_task_params(model, graph.edges, by_id, nodes or {})
    return params, runtime._hash_resolved_task(model, params, graph.edges, by_id, nodes or {})


def test_order_roles_versions_and_parameters_are_hashed(monkeypatch):
    repo = InMemoryRepository()
    original = asset(repo)
    asset(repo, "back")
    runtime = AigcPipelineRuntime(repo, FakeGateway())
    graph = definition({"local_asset_ids": {"reference_images": ["image", "back"]},
                        "reference_image_roles": {"local:image": "front_view", "local:back": "back_view"}})
    params, hashed = resolve(runtime, graph)
    assert params["reference_image_roles"] == ["front_view", "back_view"]
    assert runtime._expected_input_hashes(graph, {})["model"] == hashed
    for field, value in [("geometry_quality", "ultra"), ("texture_resolution", "8K"), ("file_format", "obj")]:
        modified = graph.model_copy(deep=True)
        setattr(modified.nodes[0].config, field, value)
        assert resolve(runtime, modified)[1] != hashed
    graph.nodes[0].config.local_asset_ids["reference_images"].reverse()
    assert resolve(runtime, graph)[0]["reference_image_roles"] == ["back_view", "front_view"]
    assert resolve(runtime, graph)[1] != hashed
    getter = repo.get_asset
    monkeypatch.setattr(repo, "get_asset", lambda aid: original.model_copy(update={
        "updated_at": original.updated_at + timedelta(seconds=1),
    }) if aid == "image" else getter(aid))
    graph.nodes[0].config.local_asset_ids["reference_images"].reverse()
    assert resolve(runtime, graph)[1] != hashed


def test_mesh_mode_changes_scope_and_hash_uses_active_glb_version(monkeypatch):
    repo = InMemoryRepository()
    asset(repo)
    original = asset(repo, "mesh", model=True)
    asset(repo, "backup", model=True)
    runtime = AigcPipelineRuntime(repo, FakeGateway())
    graph = definition({
        "task_mode": "mesh_to_texture", "local_asset_ids": {"reference_images": ["image"], "mesh_to_texture": ["backup"]},
        "geometry_quality": "ultra", "face": 42, "geometry_detail": "smooth",
    }, extra=[node("white", "model3d", 0, config={"asset_id": "mesh"})],
        edges=[edge("mesh-wire", "white", "model3d", "model", "mesh_to_texture")])
    assert aigc_projection_node_ids(graph, "model") == {"model", "white"}
    digest = runtime._expected_input_hashes(graph, {})["model"]
    graph.nodes[0].config.local_asset_ids["mesh_to_texture"] = ["unavailable"]
    graph.nodes[0].config.face = 43
    assert runtime._expected_input_hashes(graph, {})["model"] == digest
    getter = repo.get_asset
    monkeypatch.setattr(repo, "get_asset", lambda aid: original.model_copy(update={
        "metadata": {**original.metadata, "content_version": "version-2"},
    }) if aid == "mesh" else getter(aid))
    assert runtime._expected_input_hashes(graph, {})["model"] != digest
    graph.nodes[0].config.task_mode = "image_to_mesh"
    graph.nodes[0].config.face = None
    assert effective_aigc_edges(graph) == []
    assert aigc_projection_node_ids(graph, "model") == {"model"}
    first = runtime._expected_input_hashes(graph, {})["model"]
    graph.edges.clear()
    assert runtime._expected_input_hashes(graph, {})["model"] == first


def test_white_mesh_chain_executes_before_transfer():
    async def scenario():
        repo = InMemoryRepository()
        asset(repo)
        asset(repo, "white-asset", model=True)
        asset(repo, "textured-asset", model=True)
        asset(repo, "backup-unused", model=True)
        graph = definition({"task_mode": "image_to_mesh"}, extra=[
            node("white", "model3d", 600),
            node("transfer", "model3d_generation", 900, config={
                "task_mode": "mesh_to_texture",
                "local_asset_ids": {"reference_images": ["image"], "mesh_to_texture": ["backup-unused"]},
            }),
        ], edges=[
            edge("white-wire", "model", "model3d", "white", "model3d"),
            edge("transfer-wire", "white", "model3d", "transfer", "mesh_to_texture"),
        ])
        gateway = FakeGateway(results_by_node={
            "model": result("white-asset", "glb"), "transfer": result("textured-asset", "glb"),
        })
        runtime = AigcPipelineRuntime(repo, gateway)
        pipe = repo.create_aigc_pipeline(AigcPipelineCreate(name="chain", definition=graph))
        try:
            run = await runtime.submit_run(pipe.id, AigcPipelineRunCreate(
                mode="full", expected_revision=pipe.revision,
            ), idempotency_key="mesh-chain")
            await runtime.wait_until_idle()
            detail = repo.get_aigc_run(run.run.id)
            assert detail.run.status.value == "succeeded"
            white, transfer = gateway.tasks
            assert white.params["task_mode"] == "image_to_mesh"
            assert "texture_resolution" not in white.params
            assert transfer.params["mesh_asset_id"] == "white-asset"
            assert "geometry_quality" not in transfer.params
            assert "mesh_to_texture" not in detail.run.input_snapshot["transfer"]["local_asset_ids"]
        finally:
            await runtime.stop()
    asyncio.run(scenario())


def test_dormant_mesh_wire_can_close_a_cycle_only_after_activation():
    graph = definition({"task_mode": "image_to_mesh"}, extra=[node("white", "model3d", 600)], edges=[
        edge("output", "model", "model3d", "white", "model3d"),
        edge("dormant", "white", "model3d", "model", "mesh_to_texture"),
    ])
    assert validate_aigc_dag(graph) == ("model", "white")
    assert [wire.id for wire in graph.edges] == ["output", "dormant"]
    graph.nodes[0].config.task_mode = "mesh_to_texture"
    with pytest.raises(AigcDagValidationError) as caught:
        validate_aigc_dag(graph)
    assert caught.value.code == "cycle_detected"


def test_upstream_order_and_roles_are_stable_and_backup_excluded():
    repo = InMemoryRepository()
    asset(repo)
    asset(repo, "back")
    runtime = AigcPipelineRuntime(repo, FakeGateway())
    graph = definition({
        "local_asset_ids": {"reference_images": ["missing"]},
        "reference_image_order": ["b", "a"],
        "reference_image_roles": {"edge:a": "front_view", "edge:b": "back_view", "local:missing": "top_view"},
    }, extra=[node("a", "image", 0, config={"asset_id": "image"}), node("b", "image", 0, config={"asset_id": "back"})],
        edges=[edge("a", "a", "image", "model", "reference_images"), edge("b", "b", "image", "model", "reference_images")])
    nodes = {
        name: AigcPipelineRunNode(node_id=name, included_in_plan=True, result=AigcTaskResult(kind="assets", assets=[
            AigcResultAsset(asset_id=aid, ordinal=0, mime_type="image/png"),
        ])) for name, aid in [("a", "image"), ("b", "back")]
    }
    params, hashed = resolve(runtime, graph, nodes)
    assert params["reference_image_asset_ids"] == ["back", "image"]
    assert params["reference_image_roles"] == ["back_view", "front_view"]
    assert runtime._expected_input_hashes(graph, {})["model"] == hashed
    graph.nodes[0].config.local_asset_ids["reference_images"] = ["other"]
    graph.nodes[0].config.reference_image_roles["local:missing"] = "bottom_view"
    assert resolve(runtime, graph, nodes)[1] == hashed
    graph.nodes[0].config.reference_image_order.reverse()
    assert resolve(runtime, graph, nodes)[1] != hashed
    assert resolve(runtime, graph, nodes)[0]["reference_image_roles"] == ["front_view", "back_view"]


@pytest.mark.parametrize("count,roles", [
    (0, {}), (7, {}), (2, {}), (2, {"local:0": "front_view", "local:1": "front_view"}),
    (1, {"local:0": "back_view"}),
])
def test_invalid_drafts_save_but_run_rejects(count, roles):
    repo = InMemoryRepository()
    for i in range(count):
        asset(repo, str(i))
    graph = definition({"local_asset_ids": {"reference_images": [str(i) for i in range(count)]},
                        "reference_image_roles": roles})
    validate_aigc_dag(graph, require_complete=False)
    repo.create_aigc_pipeline(AigcPipelineCreate(name="draft", definition=graph))
    with pytest.raises(ValueError):
        resolve(AigcPipelineRuntime(repo, FakeGateway()), graph)


def test_template_cleans_bindings_preserves_parameters():
    graph = definition({"geometry_quality": "ultra", "file_format": "obj",
                        "reference_image_roles": {"local:image": "front_view"}},
                       extra=[node("output", "model3d", 600, config={"asset_id": "output"})])
    clean = canonicalize_aigc_definition(graph, for_template=True)
    assert clean.nodes[0].config.local_asset_ids == {}
    assert clean.nodes[0].config.reference_image_roles == {}
    assert clean.nodes[0].config.geometry_quality == "ultra"
    assert clean.nodes[1].config.asset_id is None


@pytest.fixture(params=["memory", "sql"])
def seed_repository(request, repository, mysql_repository):
    return repository if request.param == "memory" else mysql_repository


def test_materialization_protection_and_detach(seed_repository):
    repo = seed_repository
    asset(repo)
    asset(repo, "output", model=True)
    asset(repo, "new", model=True)
    pipe = repo.create_aigc_pipeline(AigcPipelineCreate(name="3D", definition=definition()))
    run = _create_run(repo, pipe.id, result())
    created = repo.materialize_aigc_model_output(pipe.id, source_node_id="model", run_id=run.run.id, result=result())
    assert created.changed
    current = repo.get_aigc_pipeline(pipe.id)
    output = next(n for n in current.definition.nodes if n.id == created.node_id)
    assert output.type.value == "model3d" and output.config.asset_id == "output"
    with pytest.raises(AssetReferenceConflictError):
        repo.delete_tool_asset("image")
    with pytest.raises(AssetReferenceConflictError):
        repo.delete_tool_asset("output")
    output.position.x = 999
    repo.update_aigc_pipeline(pipe.id, AigcPipelineUpdate(name="3D", definition=current.definition, expected_revision=current.revision))
    second = _create_run(repo, pipe.id, result("new", "glb"), run_id="run-2")
    changed = repo.materialize_aigc_model_output(pipe.id, source_node_id="model", run_id=second.run.id, result=result("new", "glb"))
    assert changed.node_id == created.node_id
    current = repo.get_aigc_pipeline(pipe.id)
    output = next(n for n in current.definition.nodes if n.id == created.node_id)
    assert output.position.x == 999 and output.config.asset_id == "new"
    current.definition.edges.clear()
    detached = repo.update_aigc_pipeline(pipe.id, AigcPipelineUpdate(name="3D", definition=current.definition, expected_revision=current.revision))
    output = next(n for n in detached.definition.nodes if n.id == created.node_id)
    assert output.config.generated_by_model_node_id is None and output.config.asset_id == "new"


class Client:
    settings = SimpleNamespace(ark_seed3d_timeout_seconds=3600)

    def __init__(self):
        self.calls = []

    async def generate(self, params, urls, *, save_state, canceled, context):
        self.calls.append((params, urls))
        save_state({"submission_status": "submitted", "provider_task_id": "provider-offline", "last_observed_status": "succeeded"})
        return Seed3DResult("provider-offline", "https://files.example/test.zip", {})


class Storage:
    def __init__(self, fail=False):
        self.client = self
        self.expires = []
        self.fail = fail

    def signed_url(self, *, key, expires):
        self.expires.append(expires)
        return "https://images.example/private?signature=test"

    async def persist_generated_model3d_asset(self, repo, **data):
        if self.fail:
            raise ValueError("https://private?signature=secret")
        output = AssetCreate(
            id="output", type="generated_model3d", tool_asset_role="output",
            status="succeeded", mime_type="application/zip", metadata={"model_format": "obj"},
        )
        return repo.create_aigc_output_asset(output, references=[AigcPipelineTaskAssetReference(
            task_id=data["task_id"], direction="output", slot="model3d", ordinal=0, asset_id=output.id,
        )])

    def with_access_url(self, value):
        return value

    def delete_asset_objects(self, value):
        pass


@pytest.mark.parametrize("fail", [False, True])
def test_runtime_gateway_provider_state_and_no_automatic_retry(seed_repository, fail):
    async def scenario():
        repo = seed_repository
        asset(repo)
        client, storage = Client(), Storage(fail)
        gateway = AigcModelGateway(repo, SimpleNamespace(), storage, seed3d_client_factory=lambda: client)
        runtime = AigcPipelineRuntime(repo, gateway)
        pipe = repo.create_aigc_pipeline(AigcPipelineCreate(name="3D", definition=definition()))
        try:
            run = await runtime.submit_run(pipe.id, AigcPipelineRunCreate(mode="full", expected_revision=pipe.revision), idempotency_key="one")
            await runtime.wait_until_idle()
            detail = repo.get_aigc_run(run.run.id)
            assert detail.run.status.value == ("failed" if fail else "succeeded")
            task = detail.nodes[0].attempts[0]
            assert task.provider_state["provider_task_id"] == "provider-offline"
            assert len(client.calls) == 1 and min(storage.expires) > 3600
            assert "signature" not in repr(task.params)
            if fail:
                assert task.error.stage == "persistence" and "signature" not in task.error.message
            else:
                current = repo.get_aigc_pipeline(pipe.id)
                output = next(n for n in current.definition.nodes if n.type.value == "model3d")
                assert output.config.asset_id == "output"
                reused = await runtime.submit_run(pipe.id, AigcPipelineRunCreate(
                    mode="from_node", start_node_id=output.id, expected_revision=current.revision,
                ), idempotency_key="reuse")
                await runtime.wait_until_idle()
                assert repo.get_aigc_run(reused.run.id).run.status.value == "succeeded"
                assert len(client.calls) == 1
        finally:
            await runtime.stop()
    asyncio.run(scenario())


def test_legacy_image_metadata_inspected_before_generation():
    async def scenario():
        repo = InMemoryRepository()
        original = asset(repo)
        repo.update_asset(original.id, metadata={}, size_bytes=None)
        content = io.BytesIO()
        Image.new("RGB", (512, 384)).save(content, format="PNG")
        storage, client = Storage(), Client()
        reads = []
        async def read(value):
            reads.append(value.id)
            return content.getvalue()
        storage.read_asset_content = read
        runtime = AigcPipelineRuntime(repo, AigcModelGateway(
            repo, SimpleNamespace(), storage, seed3d_client_factory=lambda: client,
        ))
        pipe = repo.create_aigc_pipeline(AigcPipelineCreate(name="legacy", definition=definition()))
        try:
            run = await runtime.submit_run(pipe.id, AigcPipelineRunCreate(mode="full", expected_revision=0), idempotency_key="legacy")
            await runtime.wait_until_idle()
            assert repo.get_aigc_run(run.run.id).run.status.value == "succeeded"
            assert reads == ["image"] and len(client.calls) == 1
        finally:
            await runtime.stop()
    asyncio.run(scenario())


def test_canceled_late_result_preserves_provider_id_and_never_materializes(seed_repository):
    async def scenario():
        repo = seed_repository
        asset(repo)
        client, storage = Client(), Storage()
        started, release = asyncio.Event(), asyncio.Event()
        async def generate(params, urls, *, save_state, **kwargs):
            save_state({"submission_status": "submitted", "provider_task_id": "late-task", "last_observed_status": "running"})
            started.set()
            await release.wait()
            return Seed3DResult("late-task", "https://files.example/result", {})
        client.generate = generate
        runtime = AigcPipelineRuntime(repo, AigcModelGateway(
            repo, SimpleNamespace(), storage, seed3d_client_factory=lambda: client,
        ))
        pipe = repo.create_aigc_pipeline(AigcPipelineCreate(name="cancel", definition=definition()))
        try:
            run = await runtime.submit_run(pipe.id, AigcPipelineRunCreate(mode="full", expected_revision=0), idempotency_key="cancel")
            await asyncio.wait_for(started.wait(), 3)
            await runtime.cancel_run(run.run.id)
            release.set()
            await runtime.wait_until_idle()
            detail = repo.get_aigc_run(run.run.id)
            assert detail.run.status.value == "canceled"
            task = detail.nodes[0].attempts[0]
            assert task.provider_state["provider_task_id"] == "late-task"
            assert not task.result.assets
            assert len(repo.get_aigc_pipeline(pipe.id).definition.nodes) == 1
            with pytest.raises(ValueError):
                repo.update_aigc_task_attempt(task.task_id, provider_state={
                    "submission_status": "submitted", "url": "https://private",
                })
            assert repo.get_aigc_task_attempt(task.task_id).provider_state["provider_task_id"] == "late-task"
        finally:
            release.set()
            await runtime.stop()
    asyncio.run(scenario())


def test_manual_model_output_suppresses_duplicate(seed_repository):
    repo = seed_repository
    asset(repo)
    asset(repo, "output", model=True)
    graph = definition(extra=[node("manual", "model3d", 600)],
                       edges=[edge("manual", "model", "model3d", "manual", "model3d")])
    pipe = repo.create_aigc_pipeline(AigcPipelineCreate(name="manual", definition=graph))
    run = _create_run(repo, pipe.id, result())
    created = repo.materialize_aigc_model_output(pipe.id, source_node_id="model", run_id=run.run.id, result=result())
    assert not created.changed and created.reason == "already_connected"


def test_cross_branch_generation_preserves_prior_model_and_snapshot(seed_repository):
    async def scenario():
        repo = seed_repository
        asset(repo)
        asset(repo, "first-output", model=True)
        asset(repo, "second-output", model=True)
        graph = definition(extra=[node("other", "model3d_generation", 900, config={
            "local_asset_ids": {"reference_images": ["image"]}, "file_format": "obj",
        })])
        pipe = repo.create_aigc_pipeline(AigcPipelineCreate(name="branches", definition=graph))
        fake = FakeGateway(results_by_node={
            "model": result("first-output", "glb"), "other": result("second-output", "obj"),
        })
        runtime = AigcPipelineRuntime(repo, fake)
        try:
            first = await runtime.submit_run(pipe.id, AigcPipelineRunCreate(
                mode="from_node", start_node_id="model", expected_revision=0,
            ), idempotency_key="branch-a")
            await runtime.wait_until_idle()
            first_snapshot = repo.get_aigc_run(first.run.id).model_copy(deep=True)
            current = repo.get_aigc_pipeline(pipe.id)
            first_node = next(n for n in current.definition.nodes if n.type.value == "model3d")
            second = await runtime.submit_run(pipe.id, AigcPipelineRunCreate(
                mode="from_node", start_node_id="other", expected_revision=current.revision,
            ), idempotency_key="branch-b")
            await runtime.wait_until_idle()
            assert repo.get_aigc_run(second.run.id).run.status.value == "succeeded"
            outputs = [n for n in repo.get_aigc_pipeline(pipe.id).definition.nodes if n.type.value == "model3d"]
            assert {n.config.asset_id for n in outputs} == {"first-output", "second-output"}
            assert next(n for n in outputs if n.id == first_node.id).config.generated_from_run_id == first.run.id
            assert repo.get_aigc_run(first.run.id) == first_snapshot
            assert len(fake.tasks) == 2
        finally:
            await runtime.stop()
    asyncio.run(scenario())
