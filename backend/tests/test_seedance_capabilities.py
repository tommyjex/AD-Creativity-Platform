from typing import get_args

import pytest
from pydantic import TypeAdapter, ValidationError

from backend.app.schemas.aigc import VideoGenerationConfig
from backend.app.schemas.seedance import (
    SEEDANCE_CAPABILITIES,
    SEEDANCE_DEFAULT_MODEL,
    SEEDANCE_MODEL_DISPLAY_NAMES,
    SEEDANCE_MODEL_DURATION_RANGES,
    SEEDANCE_MODEL_RESOLUTIONS,
    SEEDANCE_MODELS,
    SeedanceModel,
    seedance_input_duration_limit,
    seedance_supports_audio_only_reference,
    seedance_video_input_minimum,
    validate_seedance_duration,
    validate_seedance_reference_counts,
    validate_seedance_resolution,
)

FLASH: SeedanceModel = "doubao-seedance-2-5-flash-261115"


def test_flash_registration_and_derived_tables() -> None:
    assert SEEDANCE_DEFAULT_MODEL == "doubao-seedance-2-5-260628"
    assert tuple(SEEDANCE_CAPABILITIES) == SEEDANCE_MODELS == get_args(SeedanceModel)
    assert TypeAdapter(SeedanceModel).validate_python(FLASH) == FLASH
    with pytest.raises(ValidationError):
        TypeAdapter(SeedanceModel).validate_python("doubao-seedance-2-5-flash")
    cap = SEEDANCE_CAPABILITIES[FLASH]
    assert cap.display_name == "Seedance 2.5 Flash"
    assert (cap.max_reference_images, cap.max_reference_videos, cap.max_reference_audios) == (10, 5, 5)
    for model, cap in SEEDANCE_CAPABILITIES.items():
        assert SEEDANCE_MODEL_DISPLAY_NAMES[model] == cap.display_name
        assert SEEDANCE_MODEL_RESOLUTIONS[model] == cap.resolutions
        assert SEEDANCE_MODEL_DURATION_RANGES[model] == (
            cap.minimum_duration_seconds, cap.maximum_duration_seconds
        )


@pytest.mark.parametrize("kind", ["image", "video", "audio"])
def test_flash_reference_count_boundaries(kind: str) -> None:
    counts = {
        "reference_image_count": 10,
        "reference_video_count": 5,
        "reference_audio_count": 5,
    }
    validate_seedance_reference_counts(FLASH, **counts)
    counts[f"reference_{kind}_count"] += 1
    with pytest.raises(ValueError, match=f"reference {kind}s"):
        validate_seedance_reference_counts(FLASH, **counts)


@pytest.mark.parametrize("duration", [-1, 4, 30])
def test_flash_output_duration_boundaries(duration: int) -> None:
    assert validate_seedance_duration(FLASH, duration) == duration


@pytest.mark.parametrize("duration", [-2, 0, 3, 31])
def test_flash_invalid_output_duration(duration: int) -> None:
    with pytest.raises(ValueError, match="between 4 and 30"):
        validate_seedance_duration(FLASH, duration)


@pytest.mark.parametrize("resolution", ["480p", "720p"])
def test_flash_output_resolution(resolution: str) -> None:
    assert validate_seedance_resolution(FLASH, resolution) == resolution


@pytest.mark.parametrize("resolution", ["1080p", "4k"])
def test_flash_invalid_output_resolution(resolution: str) -> None:
    with pytest.raises(ValueError, match="480p, 720p"):
        validate_seedance_resolution(FLASH, resolution)


@pytest.mark.parametrize("duration", [-1, 4, 30])
@pytest.mark.parametrize("resolution", ["480p", "720p"])
def test_flash_node_schema_accepts_valid_output(duration: int, resolution: str) -> None:
    config = VideoGenerationConfig(
        model=FLASH, duration_seconds=duration, resolution=resolution
    )
    assert config.model_dump()["model"] == FLASH
    assert config.duration_seconds == duration
    assert config.resolution == resolution


@pytest.mark.parametrize(
    "parameters",
    [
        {"resolution": "1080p"},
        {"resolution": "4k"},
        {"duration_seconds": 3},
        {"duration_seconds": 31},
    ],
)
def test_flash_node_schema_rejects_invalid_output(parameters: dict) -> None:
    with pytest.raises(ValidationError):
        VideoGenerationConfig(model=FLASH, **parameters)


@pytest.mark.parametrize("model", SEEDANCE_MODELS)
def test_input_capabilities_and_existing_model_regressions(model: SeedanceModel) -> None:
    is25 = model in {FLASH, "doubao-seedance-2-5-260628"}
    limit = 30 if is25 else 15
    assert seedance_input_duration_limit(model) == limit
    assert seedance_supports_audio_only_reference(model) is is25
    assert seedance_video_input_minimum(model, "generate") == 2
    assert seedance_video_input_minimum(model, "extend") == 2
    assert seedance_video_input_minimum(model, "edit") == (4 if is25 else 2)
    assert validate_seedance_duration(model, limit) == limit
    with pytest.raises(ValueError):
        validate_seedance_duration(model, limit + 1)
