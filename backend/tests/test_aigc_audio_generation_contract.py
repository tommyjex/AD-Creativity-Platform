"""Offline schema/DDL contracts only; no provider or asset service calls."""

from copy import deepcopy

import pytest
from pydantic import ValidationError
from sqlalchemy.dialects import mysql

from backend.app.db.models import AssetORM, AigcPipelineTaskORM
from backend.app.schemas import (
    AIGC_V2_NODE_REGISTRY,
    AigcNodeType,
    AigcPipelineDefinitionV2,
    AigcTaskType,
    AssetType,
    AudioConfig,
    AudioGenerationConfig,
    migrate_aigc_definition_v2,
    migrate_aigc_run_snapshot_v2,
)
from backend.app.schemas.aigc import AIGC_MODEL_PRIMARY_OUTPUTS


DEFAULT = {
    "model": "seed-audio-1.0", "format": "mp3", "sample_rate": 44100,
    "speech_rate": 0, "loudness_rate": 0, "pitch_rate": 0,
}


def node(kind="audio_generation", config=None, node_id="model"):
    return {
        "id": node_id, "type": kind, "config": config or {},
        "position": {"x": 0, "y": 0}, "size": {"width": 240, "height": 160},
    }


def test_defaults_registration_and_primary_output():
    assert AudioGenerationConfig().model_dump(mode="json") == DEFAULT
    assert AudioGenerationConfig(format="wav").sample_rate == 40000
    assert AigcTaskType.AUDIO_GENERATION.value == "audio_generation"
    assert AssetType.GENERATED_AUDIO.value == "generated_audio"
    assert AIGC_MODEL_PRIMARY_OUTPUTS[AigcNodeType.AUDIO_GENERATION] == (
        AigcNodeType.AUDIO, "audio",
    )
    registration = next(
        item for item in AIGC_V2_NODE_REGISTRY
        if item.type == AigcNodeType.AUDIO_GENERATION
    )
    assert registration.executable
    assert registration.category.value == "model"
    assert registration.models == ["seed-audio-1.0"]
    assert [
        (port.id, port.type.value, port.required, port.multiple, port.max_connections)
        for port in registration.inputs
    ] == [
        ("prompt", "text", False, False, 1),
        ("reference_audios", "audio_asset", False, True, 3),
        ("reference_images", "image_asset", False, False, 1),
    ]
    assert [(port.id, port.type.value, port.multiple) for port in registration.outputs] == [
        ("audio", "audio_asset", False),
    ]
    assert not next(item for item in AIGC_V2_NODE_REGISTRY if item.type == "audio").executable


@pytest.mark.parametrize("format", ["mp3", "wav"])
@pytest.mark.parametrize("sample_rate", [8000, 16000, 24000, 32000, 40000, 44100, 48000])
def test_format_sample_rate_matrix(format, sample_rate):
    if format == "mp3" and sample_rate == 40000:
        with pytest.raises(ValidationError):
            AudioGenerationConfig(format=format, sample_rate=sample_rate)
    else:
        assert AudioGenerationConfig(format=format, sample_rate=sample_rate).sample_rate == sample_rate


@pytest.mark.parametrize("patch", [
    {"model": "other"}, {"format": "pcm"}, {"sample_rate": 22050},
    {"sample_rate": "44100"}, {"sample_rate": True}, {"format": None},
    {"speech_rate": -51}, {"speech_rate": 101}, {"speech_rate": 0.5},
    {"loudness_rate": -51}, {"loudness_rate": 101}, {"pitch_rate": -13},
    {"pitch_rate": 13}, {"pitch_rate": None}, {"duration": 10},
    {"enable_subtitle": True}, {"watermark": {}}, {"local_prompt": 1},
    {"local_asset_ids": {"reference_audios": ["a"]}},
    {"local_asset_ids": {"reference_images": [1]}},
    {"local_audio_slots": [{"id": "a", "type": "speaker", "speaker": " "}]},
    {"local_audio_slots": [{"id": "a", "type": "asset", "asset_id": "a", "speaker": "s"}]},
    {"local_audio_slots": [{"id": " ", "type": "asset", "asset_id": "a"}]},
    {"local_audio_slots": [
        {"id": "same", "type": "asset", "asset_id": "a"},
        {"id": "same", "type": "speaker", "speaker": "s"},
    ]},
    {"local_prompt_parts": [{"type": "reference", "key": "", "name": "a"}]},
    {"local_prompt_parts": [{"type": "text", "text": "", "key": "bad"}]},
])
def test_invalid_contract_structure_is_rejected(patch):
    with pytest.raises(ValidationError):
        AudioGenerationConfig.model_validate(patch)


def test_conflicting_unfinished_draft_preserves_stable_slots_parts_and_snapshot():
    config = {
        "local_prompt": " @音频2 <bbox> " + "a" * 3001,
        "local_audio_slots": [
            {"id": "voice", "type": "speaker", "speaker": "speaker-id"},
            {"id": "first", "type": "asset", "asset_id": "same-asset"},
            {"id": "second", "type": "asset", "asset_id": "same-asset"},
            {"id": "fourth", "type": "speaker", "speaker": "other-speaker"},
        ],
        "local_asset_ids": {"reference_images": ["image-a", "image-b"]},
        "local_prompt_parts": [
            {"type": "text", "text": " @音频2 "},
            {"type": "reference", "key": "local:voice", "name": "voice"},
            {"type": "reference", "key": "edge:audio-edge", "name": "upstream"},
            {"type": "reference", "key": "local:deleted", "name": "fallback"},
        ],
    }
    source = {"schemaVersion": 2, "nodes": [node(config=config)]}
    before = deepcopy(source)
    migrated = migrate_aigc_definition_v2(source)
    parsed = AigcPipelineDefinitionV2.model_validate(migrated)
    dumped = parsed.model_dump(mode="json", by_alias=True)
    assert dumped["nodes"][0]["config"] == {**DEFAULT, **config}
    assert migrate_aigc_run_snapshot_v2(dumped) == dumped
    assert AigcPipelineDefinitionV2.model_validate_json(parsed.model_dump_json()) == parsed
    assert source == before
    config["local_audio_slots"].reverse()
    reordered = AudioGenerationConfig.model_validate(config).model_dump(mode="json")
    assert reordered["local_prompt_parts"] == config["local_prompt_parts"]
    assert reordered["local_audio_slots"][3]["id"] == "voice"
    assert AudioGenerationConfig(local_prompt="").local_prompt == ""


def test_audio_provenance_and_legacy_roundtrip():
    provenance = {
        "generated_by_model_node_id": "model",
        "generated_output_handle": "audio",
        "generated_from_run_id": "run",
    }
    source = {"schemaVersion": 2, "nodes": [node(), node("audio", provenance, "output")]}
    parsed = AigcPipelineDefinitionV2.model_validate(source)
    assert parsed.nodes[1].config.generated_from_run_id == "run"
    with pytest.raises(ValidationError, match="keys must be unique"):
        AigcPipelineDefinitionV2.model_validate({
            **source, "nodes": [*source["nodes"], node("audio", provenance, "duplicate")],
        })
    with pytest.raises(ValidationError, match="source is invalid"):
        AigcPipelineDefinitionV2.model_validate({
            **source, "nodes": [node("video_generation"), source["nodes"][1]],
        })
    for field in provenance:
        with pytest.raises(ValidationError):
            AudioConfig.model_validate({field: provenance[field]})
    with pytest.raises(ValidationError):
        AudioConfig.model_validate({**provenance, "generated_output_handle": "video"})
    assert AudioConfig().model_dump(mode="json") == {"asset_id": None, "title": None}
    legacy = migrate_aigc_definition_v2({
        "schemaVersion": 1, "nodes": [node("audio_input", {"asset_id": "old-audio"})],
    })
    assert legacy["nodes"][0]["type"] == "audio"
    assert legacy["nodes"][0]["config"] == {"asset_id": "old-audio", "title": None}
    assert AigcPipelineDefinitionV2.model_validate(legacy).nodes[0].type == "audio"


def test_existing_varchar_columns_do_not_require_enum_migration():
    dialect = mysql.dialect()
    for column, value, previous_length in [
        (AssetORM.__table__.c.type, "generated_audio", 32),
        (AigcPipelineTaskORM.__table__.c.type, "audio_generation", 32),
    ]:
        assert column.type.native_enum is False
        assert column.type.create_constraint is False
        assert column.type.length == previous_length
        assert column.type.compile(dialect=dialect) == f"VARCHAR({previous_length})"
        assert value in column.type.enums
        assert column.type.bind_processor(dialect)(value) == value
        assert column.type.result_processor(dialect, None)(value).value == value
