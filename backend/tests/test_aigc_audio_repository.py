"""Audio output repository contracts, using memory and SQLite-backed MySQL tests."""
import pytest

from backend.app.repositories import AssetReferenceConflictError
from backend.app.schemas import AigcPipelineCreate, AigcPipelineUpdate
from backend.tests.test_aigc_audio_execution import (
    asset,
    definition,
    result,
    slot,
    speaker,
)
from backend.tests.test_aigc_executor import edge, node
from backend.tests.test_aigc_model_output_repository import _create_run


@pytest.fixture(params=["memory", "mysql"])
def audio_repository(request, repository, mysql_repository):
    return repository if request.param == "memory" else mysql_repository


def test_audio_output_reuses_identity_preserves_edits_snapshots_and_detaches(audio_repository):
    repo = audio_repository
    asset(repo, "first")
    asset(repo, "second")
    pipeline = repo.create_aigc_pipeline(AigcPipelineCreate(name="audio", definition=definition()))
    first_run = _create_run(repo, pipeline.id, result("first"))
    created = repo.materialize_aigc_model_output(
        pipeline.id, source_node_id="model", run_id=first_run.run.id, result=result("first"),
    )
    current = repo.get_aigc_pipeline(pipeline.id)
    output = next(item for item in current.definition.nodes if item.id == created.node_id)
    output.position.x = 1234
    output.custom_name = "user name"
    edited = repo.update_aigc_pipeline(pipeline.id, AigcPipelineUpdate(
        name="audio", definition=current.definition, expected_revision=current.revision,
    ))
    second_run = _create_run(repo, pipeline.id, result("second"), run_id="run-2")
    changed = repo.materialize_aigc_model_output(
        pipeline.id, source_node_id="model", run_id=second_run.run.id, result=result("second"),
    )
    assert changed.node_id == created.node_id
    current = repo.get_aigc_pipeline(pipeline.id)
    output = next(item for item in current.definition.nodes if item.id == created.node_id)
    assert output.position.x == 1234 and output.custom_name == "user name"
    assert output.config.asset_id == "second"
    assert current.revision == edited.revision + 1
    assert repo.get_aigc_run(first_run.run.id).run.definition_snapshot == first_run.run.definition_snapshot
    assert repo.get_aigc_run(second_run.run.id).run.definition_snapshot == second_run.run.definition_snapshot
    with pytest.raises(AssetReferenceConflictError):
        repo.delete_tool_asset("second")
    current.definition.edges.clear()
    detached = repo.update_aigc_pipeline(pipeline.id, AigcPipelineUpdate(
        name=current.name, definition=current.definition, expected_revision=current.revision,
    ))
    output = next(item for item in detached.definition.nodes if item.id == created.node_id)
    assert output.config.asset_id == "second"
    assert output.config.generated_by_model_node_id is None
    third_run = _create_run(repo, pipeline.id, result("first"), run_id="run-3")
    recreated = repo.materialize_aigc_model_output(
        pipeline.id, source_node_id="model", run_id=third_run.run.id, result=result("first"),
    )
    assert recreated.node_id != created.node_id
    old = next(item for item in repo.get_aigc_pipeline(pipeline.id).definition.nodes if item.id == created.node_id)
    assert old.config.asset_id == "second" and old.config.generated_by_model_node_id is None


def test_audio_manual_consumer_prevents_duplicate_output(audio_repository):
    repo = audio_repository
    asset(repo)
    graph = definition(extra=[node("manual", "audio", 600)],
                       edges=[edge("manual", "model", "audio", "manual", "audio")])
    pipeline = repo.create_aigc_pipeline(AigcPipelineCreate(name="audio", definition=graph))
    run = _create_run(repo, pipeline.id, result())
    materialized = repo.materialize_aigc_model_output(
        pipeline.id, source_node_id="model", run_id=run.run.id, result=result(),
    )
    assert not materialized.changed
    assert materialized.reason == "already_connected"
    assert len(repo.get_aigc_pipeline(pipeline.id).definition.nodes) == 2


def test_dormant_audio_local_assets_are_protected(audio_repository):
    repo = audio_repository
    asset(repo, "backup")
    asset(repo, "upstream")
    graph = definition(
        {"local_audio_slots": [speaker(), slot("one", "backup"), slot("two", "backup")]},
        extra=[node("upstream", "audio", 0, config={"asset_id": "upstream"})],
        edges=[edge("input", "upstream", "audio", "model", "reference_audios")],
    )
    pipeline = repo.create_aigc_pipeline(AigcPipelineCreate(name="backups", definition=graph))
    refs = repo.list_aigc_pipeline_assets(pipeline.id)
    assert len([ref for ref in refs if ref.asset_id == "backup"]) == 2
    with pytest.raises(AssetReferenceConflictError):
        repo.delete_tool_asset("backup")
    graph.nodes[0].config.local_audio_slots.clear()
    repo.update_aigc_pipeline(pipeline.id, AigcPipelineUpdate(
        name="removed backups", definition=graph, expected_revision=pipeline.revision,
    ))
    assert repo.delete_tool_asset("backup").id == "backup"
