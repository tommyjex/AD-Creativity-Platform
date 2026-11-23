from __future__ import annotations

import asyncio

import pytest
from test_aigc_dag import definition_asset_ids, video_definition
from test_aigc_gateway import (
    FakeAigcGeneration,
    create_media_asset,
    create_persisted_task,
)

from backend.app.schemas import (
    AigcAssetDirection,
    AigcTaskType,
    AssetType,
    ReferenceAssetKind,
)
from backend.app.services.aigc_dag import AigcDagValidationError, validate_aigc_dag
from backend.app.services.aigc_executor import _validate_resolved_video_params
from backend.app.services.aigc_gateway import (
    AIGC_VIDEO_EXECUTOR_VERSION,
    AigcGatewayError,
    AigcModelGateway,
    AigcVideoExecutionParams,
)
from backend.app.services.media_inspector import (
    MediaInspection,
    MediaInspectionError,
    validate_seedance_media_inputs,
)

FLASH = "doubao-seedance-2-5-flash-261115"


def flash_params(**changes):
    return {
        "model": FLASH,
        "generation_mode": "multimodal_reference",
        "task_type": "generate",
        "prompt": "",
        "resolution": "720p",
        "duration_seconds": 30,
        "aspect_ratio": "16:9",
        "generate_audio": True,
        "reference_image_asset_ids": [],
        "reference_video_asset_ids": [],
        "reference_audio_asset_ids": ["audio-a"],
        **changes,
    }


@pytest.mark.parametrize("kind,limit", [("images", 10), ("videos", 5), ("audios", 5)])
@pytest.mark.parametrize("extra", [False, True])
def test_flash_dag_and_resolver_count_limits_are_locatable_and_preserve_edges(
    kind, limit, extra
):
    count = limit + int(extra)
    definition = video_definition(
        "multimodal_reference",
        model=FLASH,
        **{f"reference_{kind}": count},
    )
    before = definition.model_dump(mode="json")
    params = (
        flash_params(
            reference_audio_asset_ids=[],
            **{
                f"reference_{kind[:-1]}_asset_ids": [
                    f"ref-{index}" for index in range(count)
                ]
            },
        )
        if kind != "audios"
        else flash_params(
            reference_audio_asset_ids=[f"ref-{index}" for index in range(count)],
        )
    )
    if extra:
        with pytest.raises(AigcDagValidationError) as error:
            validate_aigc_dag(
                definition, available_asset_ids=definition_asset_ids(definition)
            )
        assert error.value.code == "input_connection_limit_exceeded"
        assert error.value.node_id == "video-model"
        assert error.value.edge_id == f"reference_{kind}-edge-{count - 1}"
        with pytest.raises(ValueError, match=f"reference {kind}"):
            _validate_resolved_video_params(params)
        with pytest.raises(ValueError, match=f"reference {kind}"):
            AigcVideoExecutionParams.model_validate(params)
    else:
        validate_aigc_dag(
            definition, available_asset_ids=definition_asset_ids(definition)
        )
        _validate_resolved_video_params(params)
        AigcVideoExecutionParams.model_validate(params)
    assert definition.model_dump(mode="json") == before
    assert len(params[f"reference_{kind[:-1]}_asset_ids"]) == count


def test_flash_dag_accepts_all_twenty_references():
    definition = video_definition(
        "multimodal_reference",
        model=FLASH,
        reference_images=10,
        reference_videos=5,
        reference_audios=5,
    )
    validate_aigc_dag(definition, available_asset_ids=definition_asset_ids(definition))


def inspection(kind, duration):
    return MediaInspection(
        kind=ReferenceAssetKind(kind),
        mime_type=f"{kind}/mp4",
        container="mp4" if kind == "video" else "mp3",
        duration_seconds=duration,
        width=3840 if kind == "video" else None,
        height=2160 if kind == "video" else None,
        fps=30 if kind == "video" else None,
    )


@pytest.mark.parametrize(
    "task_type,minimum", [("generate", 2), ("edit", 4), ("extend", 2)]
)
def test_flash_media_duration_minimum_and_separate_30_second_budgets(
    task_type, minimum
):
    validate_seedance_media_inputs(
        model=FLASH,
        task_type=task_type,
        videos=[inspection("video", minimum), inspection("video", 30 - minimum)],
        audios=[inspection("audio", 16), inspection("audio", 14)],
    )
    with pytest.raises(MediaInspectionError, match="reference video 1 duration"):
        validate_seedance_media_inputs(
            model=FLASH,
            task_type=task_type,
            videos=[inspection("video", minimum - 0.01)],
            audios=[],
        )


@pytest.mark.parametrize(
    "kind,durations,message",
    [
        ("video", [16, 14.01], "reference video total duration"),
        ("audio", [16, 14.01], "reference audio total duration"),
        ("video", [30.01], "reference video 1 duration"),
        ("audio", [30.01], "reference audio 1 duration"),
        ("audio", [1.99], "reference audio 1 duration"),
        ("video", [None], "reference video 1 duration unknown"),
    ],
)
def test_flash_media_rejects_invalid_duration(kind, durations, message):
    with pytest.raises(MediaInspectionError, match=message):
        validate_seedance_media_inputs(
            model=FLASH,
            task_type="generate",
            videos=[inspection(kind, d) for d in durations] if kind == "video" else [],
            audios=[inspection(kind, d) for d in durations] if kind == "audio" else [],
        )


@pytest.mark.parametrize(
    "task_type,video_durations,audio_durations",
    [
        ("generate", [], [30]),
        ("generate", [2, 28], [16, 14]),
        ("edit", [4, 26], [30]),
        ("extend", [2, 28], [30]),
    ],
)
def test_gateway_flash_media_order_metadata_and_high_resolution_inputs(
    task_type,
    video_durations,
    audio_durations,
    repository,
    test_asset_storage,
):
    videos = []
    audios = []
    for kind, durations, ids, asset_type in [
        ("video", video_durations, videos, AssetType.UPLOADED_VIDEO),
        ("audio", audio_durations, audios, AssetType.UPLOADED_AUDIO),
    ]:
        for index, duration in enumerate(durations):
            asset_id = f"{kind}-{'z' if index == 0 else 'a'}"
            create_media_asset(
                repository,
                asset_id,
                asset_type,
                metadata=inspection(kind, duration).metadata(),
            )
            ids.append(asset_id)
    generation = FakeAigcGeneration()
    gateway = AigcModelGateway(
        repository,
        generation,
        test_asset_storage,
        media_inspector=object(),
    )
    params = flash_params(
        task_type=task_type,
        reference_video_asset_ids=videos,
        reference_audio_asset_ids=audios,
    )
    task = create_persisted_task(repository, AigcTaskType.VIDEO_GENERATION, params)
    frozen = task.params.copy()
    execution = asyncio.run(gateway.execute(task))
    request = generation.video_requests[0]
    assert request.model == FLASH
    assert request.task_type == task_type
    assert request.resolution == "720p"
    assert request.duration_seconds == (30 if task_type == "generate" else -1)
    assert request.aspect_ratio == ("16:9" if task_type == "generate" else "adaptive")
    assert task.params == frozen
    for kind, ids in [("video", videos), ("audio", audios)]:
        urls = getattr(request, f"reference_{kind}_urls")
        assert len(urls) == len(ids)
        assert all(
            f"/aigc/{asset_id}." in url for asset_id, url in zip(ids, urls, strict=True)
        )
        references = [
            ref
            for ref in repository.list_aigc_task_assets(task.task_id)
            if ref.direction == AigcAssetDirection.INPUT
            and ref.slot == f"reference_{kind}s"
        ]
        assert [(ref.ordinal, ref.asset_id) for ref in references] == list(
            enumerate(ids)
        )
    output = execution.result.assets[0]
    saved = repository.get_asset(output.asset_id)
    assert execution.executor_version == AIGC_VIDEO_EXECUTOR_VERSION == "aigc-video-v3"
    assert saved.metadata["model"] == output.metadata["model"] == FLASH
    assert saved.metadata["task_type"] == output.metadata["task_type"] == task_type
    assert saved.metadata["duration_seconds"] == request.duration_seconds
    assert saved.metadata["resolution"] == "720p"
    assert saved.metadata["reference_audio_count"] == len(audios)
    assert "prompt" not in saved.metadata
    assert "signature" not in str(saved.metadata)
    if not videos:
        assert execution.result.naming.status.value == "skipped"
        assert generation.naming_requests == []


@pytest.mark.parametrize(
    "changes",
    [
        {"resolution": "1080p"},
        {"resolution": "4k"},
        {"duration_seconds": 3},
        {"duration_seconds": 31},
        {"reference_image_asset_ids": ["missing"] * 11},
        {"reference_video_asset_ids": ["missing"] * 6},
        {"reference_audio_asset_ids": ["missing"] * 6},
    ],
)
def test_gateway_rejects_invalid_flash_before_asset_resolution(
    changes,
    repository,
    test_asset_storage,
    monkeypatch,
):
    generation = FakeAigcGeneration()
    gateway = AigcModelGateway(repository, generation, test_asset_storage)
    task = create_persisted_task(
        repository,
        AigcTaskType.VIDEO_GENERATION,
        flash_params(**changes),
    )
    monkeypatch.setattr(
        repository, "get_asset", lambda *_: pytest.fail("must validate first")
    )
    with pytest.raises(AigcGatewayError):
        asyncio.run(gateway.execute(task))
    assert not generation.video_requests
    assert not repository.list_aigc_task_assets(task.task_id)
