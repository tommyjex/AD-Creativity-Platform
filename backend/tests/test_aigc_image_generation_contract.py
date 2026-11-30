from copy import deepcopy

import pytest
from pydantic import ValidationError

from backend.app.repositories import InMemoryRepository
from backend.app.schemas.aigc import (
    AIGC_DEFAULT_IMAGE_MODEL,
    AIGC_IMAGE_MODELS,
    AIGC_SEEDREAM_55_MODEL,
    AigcPipeline,
    AigcPipelineCreate,
    AigcPipelineRun,
    AigcPipelineTaskAttempt,
    AigcPipelineTemplate,
    AigcPipelineTemplateCreate,
    AigcPipelineUpdate,
    AigcTemplateInstantiateRequest,
    ImageModelConfig,
    ImageToImageConfig,
    normalize_aigc_image_generation_config,
    seedream_model_supports_generation_mode,
)
from backend.app.schemas.aigc_definition_migration import (
    migrate_aigc_definition_v2,
    migrate_aigc_run_snapshot_v2,
)
from backend.app.services.aigc_pipeline import (
    AigcPipelineService,
    canonicalize_aigc_definition,
)

OPERATIONS = ["text_to_image", "image_to_image", "image_edit", "layer_decomposition"]


def legacy_definition(version: int = 2) -> dict:
    return {
        "schemaVersion": version,
        "nodes": [
            {
                "id": "prompt",
                "type": "text_input" if version == 1 else "text",
                "position": {"x": 10, "y": 20},
                "size": {"width": 240, "height": 160},
                "config": {
                    "text": "preserve prompt",
                    "bbox_references": [
                        {"source_node_id": "image", "instruction": "preserve bbox"}
                    ],
                },
            },
            {
                "id": "model",
                "type": "text_to_image",
                "custom_name": "My Image",
                "position": {"x": 320, "y": 20},
                "size": {"width": 280, "height": 200},
                "config": {
                    "model": AIGC_DEFAULT_IMAGE_MODEL,
                    "size": "02048x01024",
                    "aspect_ratio": "16:9",
                    "format": "jpeg",
                },
            },
            {
                "id": "image",
                "type": "image_output" if version == 1 else "image",
                "position": {"x": 640, "y": 20},
                "size": {"width": 320, "height": 240},
                "config": {},
            },
        ],
        "edges": [
            {
                "id": "prompt-edge", "sourceNodeId": "prompt", "sourceHandle": "text",
                "targetNodeId": "model", "targetHandle": "prompt",
            },
            {
                "id": "image-edge", "sourceNodeId": "model", "sourceHandle": "image",
                "targetNodeId": "image", "targetHandle": "image",
            },
        ],
        "viewport": {"x": 12, "y": 20, "zoom": 0.8},
    }


@pytest.mark.parametrize("model", AIGC_IMAGE_MODELS)
@pytest.mark.parametrize("operation", OPERATIONS)
@pytest.mark.parametrize("mode", ["basic", "rgba"])
def test_schema_capability_matrix(model: str, operation: str, mode: str) -> None:
    payload = {
        "model": model, "operation": operation,
        "generation_mode": mode, "format": "jpeg",
    }
    # Independent expectation rather than asserting a helper against itself.
    supports_operation = (
        model == AIGC_DEFAULT_IMAGE_MODEL
        or (model == AIGC_SEEDREAM_55_MODEL and operation != "image_edit")
        or (model != AIGC_SEEDREAM_55_MODEL and operation != "layer_decomposition")
    )
    supported = supports_operation and (
        mode == "basic" or (model == AIGC_SEEDREAM_55_MODEL and operation in OPERATIONS[:2])
    )
    assert seedream_model_supports_generation_mode(model, operation, mode) == supported
    if supported:
        config = ImageToImageConfig.model_validate(payload)
        assert config.format == ("png" if mode == "rgba" else "jpeg")
        assert config.generation_mode == mode
        assert normalize_aigc_image_generation_config(payload) == config.model_dump(
            mode="json"
        )
    else:
        with pytest.raises(ValidationError):
            ImageToImageConfig.model_validate(payload)


@pytest.mark.parametrize(
    "config",
    [
        {"operation": "invalid"}, {"operation": None},
        {"model": "doubao-seedream-5-5"}, {"model": None},
        {"generation_mode": "transparent"}, {"generation_mode": None},
        {"format": "webp"}, {"operation": "text_to_image", "size": "auto"},
        {"size": "512x512"}, {"unexpected": True},
    ],
)
def test_rejects_explicit_invalid_contract(config: dict) -> None:
    with pytest.raises(ValidationError):
        normalize_aigc_image_generation_config(config)


def test_text_schema_rgba_and_legacy_operation_validation() -> None:
    assert ImageModelConfig(
        model=AIGC_SEEDREAM_55_MODEL, generation_mode="rgba", format="jpeg"
    ).format == "png"
    with pytest.raises(ValueError, match="invalid image operation"):
        normalize_aigc_image_generation_config(
            {"operation": "image_edit"}, "text_to_image"
        )


def test_effective_config_defaults_are_cache_equivalent() -> None:
    assert AIGC_DEFAULT_IMAGE_MODEL == "doubao-seedream-5-0-pro-260628"
    assert normalize_aigc_image_generation_config({}) == (
        normalize_aigc_image_generation_config({"generation_mode": "basic"})
    )
    assert normalize_aigc_image_generation_config({})["operation"] == "image_to_image"


@pytest.mark.parametrize("version", [1, 2])
def test_migration_is_pure_idempotent_and_preserves_graph(version: int) -> None:
    source = legacy_definition(version)
    original = deepcopy(source)
    migrated = migrate_aigc_definition_v2(source)
    assert source == original
    assert migrated["schemaVersion"] == 2
    assert migrated["edges"] == source["edges"]
    assert migrated["nodes"][1] == {
        **source["nodes"][1], "type": "image_to_image",
        "config": {
            **source["nodes"][1]["config"], "size": "2048x1024",
            "operation": "text_to_image", "generation_mode": "basic",
        },
    }
    assert migrated["nodes"][0]["config"]["bbox_references"] == (
        source["nodes"][0]["config"]["bbox_references"]
    )
    assert migrate_aigc_definition_v2(migrated) == migrated
    assert migrate_aigc_run_snapshot_v2(source) == migrated
    assert source == original


@pytest.mark.parametrize("operation", OPERATIONS[1:])
def test_existing_operations_stay_unchanged(operation: str) -> None:
    source = legacy_definition()
    node = source["nodes"][1]
    node["type"] = "image_to_image"
    node["config"] = {"operation": operation}
    migrated = migrate_aigc_definition_v2(source)
    assert migrated["nodes"][1]["config"]["operation"] == operation
    assert migrated["nodes"][1]["config"]["generation_mode"] == "basic"
    del node["config"]["operation"]
    assert migrate_aigc_definition_v2(source)["nodes"][1]["config"]["operation"] == (
        "image_to_image"
    )


@pytest.mark.parametrize("version", [1, 2])
def test_active_pipeline_template_and_template_copy_share_canonical_contract(
    version: int,
) -> None:
    source = legacy_definition(version)
    original = deepcopy(source)
    pipeline = AigcPipeline(name="Pipeline", definition=source)
    template = AigcPipelineTemplate(name="Template", definition=source)
    assert pipeline.definition == template.definition
    # Contract copy/sanitization only; complete save/DAG integration belongs to task 2.
    copied = canonicalize_aigc_definition(template.definition, for_template=True)
    assert copied.nodes[1] == template.definition.nodes[1]
    assert copied.edges == template.definition.edges
    assert canonicalize_aigc_definition(copied, for_template=True) == copied
    assert source == original
    serialized = pipeline.definition.model_dump(mode="json", by_alias=True)
    assert migrate_aigc_definition_v2(serialized) == serialized


@pytest.mark.parametrize("version", [1, 2])
@pytest.mark.parametrize("status", ["queued", "running"])
def test_historical_run_type_and_frozen_task_remain_legacy(
    version: int, status: str
) -> None:
    source = legacy_definition(version)
    original = deepcopy(source)
    run = AigcPipelineRun(
        pipeline_id="pipeline", run_number=1, pipeline_revision=0,
        mode="full", definition_snapshot=source,
    )
    before = run.model_dump(mode="json", by_alias=True)
    assert run.definition_snapshot.nodes[1].type.value == "text_to_image"
    params = {"model": AIGC_DEFAULT_IMAGE_MODEL, "format": "jpeg", "size": "2K"}
    task = AigcPipelineTaskAttempt(
        pipeline_id="pipeline", run_id=run.id, node_id="model",
        type="text_to_image", status=status, params=params,
    )
    frozen = task.model_dump(mode="json")
    display = migrate_aigc_run_snapshot_v2(
        run.definition_snapshot.model_dump(mode="json", by_alias=True)
    )
    display["nodes"][1]["config"]["generation_mode"] = "rgba"
    params["format"] = "png"
    assert run.model_dump(mode="json", by_alias=True) == before
    assert task.model_dump(mode="json") == frozen
    assert "generation_mode" not in task.params
    assert source == original


def test_service_instantiation_and_normal_save_preserve_unified_image_contract() -> None:
    source = legacy_definition()
    source["nodes"][0]["config"]["bbox_references"] = []
    original = deepcopy(source)
    service = AigcPipelineService(InMemoryRepository())
    template = service.create_template(
        AigcPipelineTemplateCreate(name="Template", definition=source)
    )
    pipeline = service.instantiate_template(
        template.id, AigcTemplateInstantiateRequest()
    )
    assert pipeline.definition == template.definition
    assert pipeline.definition.nodes[1].type.value == "image_to_image"
    assert pipeline.definition.nodes[1].config.operation == "text_to_image"
    serialized = pipeline.definition.model_dump(mode="json", by_alias=True)
    updated = service.update_pipeline(
        pipeline.id,
        AigcPipelineUpdate(
            name=pipeline.name, expected_revision=pipeline.revision,
            definition=serialized,
        ),
    )
    assert updated.definition == pipeline.definition
    created = service.create_pipeline(
        AigcPipelineCreate(name="Pipeline", definition=source)
    )
    assert created.definition.nodes[1] == pipeline.definition.nodes[1]
    assert source == original


def test_rgba_jpeg_normalizes_in_active_and_snapshot_reads_without_writeback() -> None:
    source = legacy_definition()
    source["nodes"][1]["config"].update(
        model=AIGC_SEEDREAM_55_MODEL, generation_mode="rgba", format="jpeg"
    )
    original = deepcopy(source)
    assert AigcPipeline(name="Pipeline", definition=source).definition.nodes[
        1
    ].config.format == "png"
    assert migrate_aigc_run_snapshot_v2(source)["nodes"][1]["config"]["format"] == "png"
    assert source == original


def test_active_alias_normalization_does_not_mutate_input_edges() -> None:
    source = legacy_definition()
    source["schema_version"] = source.pop("schemaVersion")
    edge = source["edges"][0]
    edge["source_node_id"] = edge.pop("sourceNodeId")
    original = deepcopy(source)
    assert AigcPipeline(name="Pipeline", definition=source).definition.schema_version == 2
    assert source == original
