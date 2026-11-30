from copy import deepcopy

import pytest
from pydantic import ValidationError

from backend.app.repositories import AssetReferenceConflictError, NotFoundError
from backend.app.schemas import (
    AigcPipelineCreate,
    AigcPipelineDefinitionV2,
    AigcPipelineRun,
    AigcPipelineRunNode,
    AigcPipelineUpdate,
    AssetCreate,
    AssetType,
    Status,
    ToolAssetRole,
)
from backend.app.schemas.aigc_definition_migration import (
    migrate_aigc_definition_v2,
    migrate_aigc_run_snapshot_v2,
)
from backend.app.services.aigc_pipeline import canonicalize_aigc_definition


def node(node_type, config=None, node_id="model"):
    return {
        "id": node_id,
        "type": node_type,
        "position": {"x": 0, "y": 0},
        "size": {"width": 240, "height": 160},
        "config": config or {},
    }


def definition(*nodes, edges=None):
    return {"schemaVersion": 2, "nodes": list(nodes), "edges": edges or []}


MODEL_INPUTS = [
    ("llm", {"image": ["a"]}),
    ("text_to_image", {"image": ["b", "a", "b"], "edit_image": ["a"]}),
    ("image_to_image", {"image": ["b", "a"], "edit_image": ["a"]}),
    (
        "video_generation",
        {
            "first_frame": ["a"],
            "last_frame": ["b"],
            "reference_images": ["b", "a"],
            "reference_videos": ["v"],
            "reference_audios": ["s"],
        },
    ),
    ("video_enhancement", {"video": ["v"]}),
    ("video_face_blur", {"video": ["v"]}),
    ("video_subtitle_extraction", {"video": ["v"]}),
]


@pytest.mark.parametrize("node_type,assets", MODEL_INPUTS)
def test_model_local_contract_roundtrip_and_old_defaults(node_type, assets):
    config = {"local_asset_ids": assets}
    if node_type in {"llm", "text_to_image", "image_to_image", "video_generation"}:
        config["local_prompt"] = " \nPrompt <bbox> left untouched\n "
    payload = definition(node(node_type, config))
    original = deepcopy(payload)
    migrated = migrate_aigc_definition_v2(payload)
    parsed = AigcPipelineDefinitionV2.model_validate(migrated)
    dumped = parsed.model_dump(mode="json", by_alias=True)
    assert dumped["nodes"][0]["config"]["local_asset_ids"] == assets
    if "local_prompt" in config:
        assert dumped["nodes"][0]["config"]["local_prompt"] == config["local_prompt"]
    assert (
        AigcPipelineDefinitionV2.model_validate_json(parsed.model_dump_json()) == parsed
    )
    assert migrate_aigc_run_snapshot_v2(dumped) == dumped
    assert payload == original
    old = AigcPipelineDefinitionV2.model_validate(definition(node(node_type)))
    assert "local_asset_ids" not in old.nodes[0].config.model_dump()
    assert "local_prompt" not in old.nodes[0].config.model_dump()


@pytest.mark.parametrize(
    "config",
    [
        {"local_asset_ids": {"unknown": ["a"]}},
        {"local_asset_ids": {"image": "a"}},
        {"local_asset_ids": {"image": [" "]}},
        {"local_asset_ids": {"image": [1]}},
        {"local_asset_ids": {"image": [{"asset_id": "a", "url": "signed"}]}},
        {"local_asset_ids": {"image": ["a", "b"]}},
        {"local_asset_ids": None},
        {"local_prompt": 1},
        {"local_prompt": "ok", "signed_url": "signed"},
    ],
)
def test_local_contract_rejects_malformed_values_without_relaxing_extra_fields(config):
    with pytest.raises(ValidationError):
        AigcPipelineDefinitionV2.model_validate(definition(node("llm", config)))


def test_tools_do_not_accept_local_prompt():
    with pytest.raises(ValidationError):
        AigcPipelineDefinitionV2.model_validate(
            definition(node("video_face_blur", {"local_prompt": "not supported"}))
        )


def managed_config(handle, **overrides):
    return {
        "generated_by_model_node_id": "model",
        "generated_output_handle": handle,
        "generated_from_run_id": "run",
        **overrides,
    }


@pytest.mark.parametrize(
    "model,modality,handle",
    [
        ("llm", "text", "text"),
        ("video_subtitle_extraction", "subtitle", "subtitle"),
    ],
)
def test_managed_outputs_roundtrip_and_unique_source_key(model, modality, handle):
    output = node(modality, managed_config(handle), "output")
    parsed = AigcPipelineDefinitionV2.model_validate(definition(node(model), output))
    assert (
        AigcPipelineDefinitionV2.model_validate_json(parsed.model_dump_json()) == parsed
    )
    duplicate = node(modality, managed_config(handle), "duplicate")
    with pytest.raises(ValidationError, match="keys must be unique"):
        AigcPipelineDefinitionV2.model_validate(
            definition(node(model), output, duplicate)
        )
    with pytest.raises(ValidationError, match="source is invalid"):
        AigcPipelineDefinitionV2.model_validate(
            definition(node("llm" if model != "llm" else "video_face_blur"), output)
        )


@pytest.mark.parametrize(
    "config",
    [
        managed_config(
            "text", generated_by_parser_node_id="parser", generated_item_index=0
        ),
        {"generated_by_model_node_id": "model"},
        {"generated_output_handle": "text"},
        managed_config("text", generated_from_run_id=" "),
        managed_config("subtitle"),
    ],
)
def test_text_provenance_rejects_partial_or_conflicting_sources(config):
    with pytest.raises(ValidationError):
        AigcPipelineDefinitionV2.model_validate(
            definition(node("llm"), node("text", config, "out"))
        )


def test_template_clears_bindings_but_preserves_prompt_and_parser_key():
    payload = definition(
        node("llm", {"local_prompt": "keep", "local_asset_ids": {"image": ["a"]}}),
        node("text", {"text": "generated", **managed_config("text")}, "out"),
        node("video_subtitle_extraction", {"local_asset_ids": {"video": ["v"]}}, "ocr"),
        node(
            "subtitle",
            {
                "asset_id": "s",
                **managed_config("subtitle", generated_by_model_node_id="ocr"),
            },
            "sub",
        ),
        node(
            "text",
            {
                "text": "parsed",
                "generated_by_parser_node_id": "parser",
                "generated_item_index": 0,
                "generated_from_run_id": "run",
            },
            "parsed",
        ),
        node("json_parser", {}, "parser"),
    )
    original = AigcPipelineDefinitionV2.model_validate(payload)
    cleaned = canonicalize_aigc_definition(original, for_template=True)
    configs = {n.id: n.config.model_dump() for n in cleaned.nodes}
    assert configs["model"]["local_prompt"] == "keep"
    assert "local_asset_ids" not in configs["model"]
    assert "local_asset_ids" not in configs["ocr"]
    assert configs["out"]["text"] == ""
    assert "generated_by_model_node_id" not in configs["out"]
    assert configs["sub"]["asset_id"] is None
    assert "generated_by_model_node_id" not in configs["sub"]
    assert configs["parsed"]["generated_by_parser_node_id"] == "parser"
    assert configs["parsed"]["generated_item_index"] == 0
    assert "generated_from_run_id" not in configs["parsed"]
    assert original.nodes[0].config.local_asset_ids == {"image": ["a"]}


@pytest.fixture(params=["memory", "mysql"])
def contract_repository(request, repository, mysql_repository):
    return repository if request.param == "memory" else mysql_repository


def asset(asset_id):
    return AssetCreate(
        id=asset_id,
        tool_asset_role=ToolAssetRole.OUTPUT,
        type=AssetType.GENERATED_IMAGE,
        status=Status.SUCCEEDED,
        object_key=f"test/{asset_id}",
        mime_type="image/png",
        size_bytes=1,
    )


def test_repository_protects_ordered_dormant_inputs_subtitles_and_frozen_run(
    contract_repository,
):
    repo = contract_repository
    for asset_id in ["a", "b", "s"]:
        repo.create_asset(asset(asset_id))
    edge = {
        "id": "wire",
        "sourceNodeId": "image",
        "sourceHandle": "image",
        "targetNodeId": "model",
        "targetHandle": "image",
    }
    config = {"local_prompt": "keep", "local_asset_ids": {"image": ["b", "a", "b"]}}
    parsed = AigcPipelineDefinitionV2.model_validate(
        definition(
            node("image_to_image", config),
            node("image", {"asset_id": "a"}, "image"),
            node("subtitle", {"asset_id": "s"}, "subtitle"),
            edges=[edge],
        )
    )
    pipeline = repo.create_aigc_pipeline(
        AigcPipelineCreate(name="contract", definition=parsed)
    )
    refs = {
        (ref.slot, ref.asset_id) for ref in repo.list_aigc_pipeline_assets(pipeline.id)
    }
    assert {
        ("local:image:0", "b"),
        ("local:image:1", "a"),
        ("local:image:2", "b"),
        ("subtitle", "s"),
    } <= refs
    for asset_id in ["b", "s"]:
        with pytest.raises(AssetReferenceConflictError):
            repo.delete_tool_asset(asset_id)
    run = AigcPipelineRun(
        pipeline_id=pipeline.id,
        run_number=1,
        pipeline_revision=0,
        mode="full",
        definition_snapshot=pipeline.definition,
    )
    saved_run = repo.create_aigc_run(
        run,
        idempotency_key="contract-run",
        nodes=[
            AigcPipelineRunNode(node_id=n.id, included_in_plan=True)
            for n in pipeline.definition.nodes
        ],
    )
    payload = pipeline.definition.model_dump(mode="json", by_alias=True)
    payload["nodes"][0]["config"]["local_asset_ids"] = {"image": ["missing"]}
    with pytest.raises(NotFoundError):
        repo.update_aigc_pipeline(
            pipeline.id,
            AigcPipelineUpdate(
                expected_revision=0,
                name="contract",
                definition=AigcPipelineDefinitionV2.model_validate(payload),
            ),
        )
    assert repo.get_aigc_pipeline(pipeline.id).revision == 0
    payload["nodes"][0]["config"]["local_asset_ids"] = {}
    payload["nodes"][2]["config"]["asset_id"] = None
    updated = repo.update_aigc_pipeline(
        pipeline.id,
        AigcPipelineUpdate(
            expected_revision=0,
            name="contract",
            definition=AigcPipelineDefinitionV2.model_validate(payload),
        ),
    )
    assert updated.revision == 1
    assert (
        repo.get_aigc_run(saved_run.run.id)
        .run.definition_snapshot.nodes[0]
        .config.local_asset_ids
        == config["local_asset_ids"]
    )
    repo.delete_tool_asset("b")
    repo.delete_tool_asset("s")
