from __future__ import annotations

import pytest

from backend.app.services.aigc_asset_naming import (
    AIGC_ASSET_NAME_MAX_BYTES,
    AIGC_GENERATED_ASSET_NAME_SCHEME,
    aigc_generated_output_metadata,
    aigc_node_display_name,
    build_aigc_generated_asset_name,
    build_aigc_download_filename,
    build_aigc_output_asset_name,
)


def _definition(nodes: list[dict[str, object]], *, version: int = 2) -> dict[str, object]:
    return {
        "schemaVersion": version,
        "nodes": nodes,
        "edges": [],
        "viewport": {"x": 0, "y": 0, "zoom": 1},
    }


def _node(
    node_id: str,
    node_type: str,
    config: dict[str, object] | None = None,
) -> dict[str, object]:
    return {
        "id": node_id,
        "type": node_type,
        "position": {"x": 0, "y": 0},
        "size": {"width": 240, "height": 180},
        "config": config or {},
    }


def test_build_name_uses_chinese_canvas_and_duplicate_node_order() -> None:
    definition = _definition(
        [
            _node("first", "image_to_image"),
            _node("text", "text"),
            _node("second", "image_to_image"),
        ]
    )

    assert build_aigc_output_asset_name(
        pipeline_name="商品主图",
        definition_snapshot=definition,
        node_id="second",
        mime_type="image/png",
        output_ordinal=0,
    ) == "商品主图-图生图2-图片1.png"


@pytest.mark.parametrize(
    ("mime_type", "extension"),
    [("audio/mpeg", ".mp3"), ("audio/wav", ".wav")],
)
def test_audio_output_generated_and_download_names(mime_type, extension):
    definition = _definition([
        _node("first", "audio_generation"),
        _node("second", "audio_generation"),
    ])
    assert build_aigc_output_asset_name(
        pipeline_name="配音画布", definition_snapshot=definition,
        node_id="second", mime_type=mime_type, output_ordinal=0,
    ) == f"配音画布-音频生成2-音频1{extension}"
    assert build_aigc_generated_asset_name(
        node_name="旁白", mime_type=mime_type, output_ordinal=0,
    ) == f"旁白{extension}"
    assert build_aigc_download_filename(
        basename=f"旁白{extension}", mime_type=mime_type,
    ) == f"旁白{extension}"


def test_build_name_migrates_v1_and_prefers_config_title() -> None:
    definition = _definition(
        [
            _node("first", "image_output", {"title": " 精修结果 "}),
            _node("second", "image_output", {"title": "精修结果"}),
        ],
        version=1,
    )

    assert build_aigc_output_asset_name(
        pipeline_name="画布",
        definition_snapshot=definition,
        node_id="second",
        mime_type="image/jpeg",
        output_ordinal=2,
    ) == "画布-精修结果2-图片3.jpg"


def test_build_name_uses_video_subtitle_default_for_historical_canvas() -> None:
    definition = _definition(
        [_node("ocr", "video_subtitle_extraction", {"mode": "Subtitle"})],
        version=1,
    )

    assert build_aigc_output_asset_name(
        pipeline_name="历史画布",
        definition_snapshot=definition,
        node_id="ocr",
        mime_type="application/x-subrip",
        output_ordinal=0,
    ) == "历史画布-视频识别字幕-字幕1.srt"


def test_build_subtitle_name_preserves_historical_custom_name() -> None:
    node = _node(
        "ocr",
        "video_subtitle_extraction",
        {"mode": "Subtitle"},
    )
    node["custom_name"] = " 我的字幕 "

    assert build_aigc_output_asset_name(
        pipeline_name="历史画布",
        definition_snapshot=_definition([node]),
        node_id="ocr",
        mime_type="application/x-subrip",
        output_ordinal=0,
    ) == "历史画布-我的字幕-字幕1.srt"


@pytest.mark.parametrize(
    ("operation", "expected"),
    [
        ("text_to_image", "文生图"),
        ("image_to_image", "图生图"),
        ("image_edit", "图片编辑"),
        ("layer_decomposition", "图层拆分"),
    ],
)
def test_build_name_maps_image_operations(operation: str, expected: str) -> None:
    assert build_aigc_output_asset_name(
        pipeline_name="画布",
        definition_snapshot=_definition(
            [_node("model", "image_to_image", {"operation": operation})]
        ),
        node_id="model",
        mime_type="image/webp",
        output_ordinal=0,
    ) == f"画布-{expected}-图片1.webp"


@pytest.mark.parametrize("version", [1, 2])
def test_build_name_keeps_migrated_text_to_image_label(version: int) -> None:
    definition = _definition(
        [_node("model", "text_to_image")],
        version=version,
    )

    assert aigc_node_display_name(definition, "model") == "文生图"
    assert build_aigc_output_asset_name(
        pipeline_name="历史画布",
        definition_snapshot=definition,
        node_id="model",
        mime_type="image/png",
        output_ordinal=0,
    ) == "历史画布-文生图-图片1.png"


def test_build_name_groups_new_and_migrated_text_to_image_nodes() -> None:
    definition = _definition(
        [
            _node("legacy", "text_to_image"),
            _node("reference", "image_to_image"),
            _node("new", "image_to_image", {"operation": "text_to_image"}),
        ]
    )

    for node_id, expected in [
        ("legacy", "文生图1"),
        ("reference", "图生图"),
        ("new", "文生图2"),
    ]:
        assert aigc_node_display_name(definition, node_id) == expected
        assert build_aigc_output_asset_name(
            pipeline_name="画布",
            definition_snapshot=definition,
            node_id=node_id,
            mime_type="image/png",
            output_ordinal=0,
        ) == f"画布-{expected}-图片1.png"


@pytest.mark.parametrize(
    ("mime_type", "expected"),
    [
        ("image/png", "画布-文生图-图片1.png"),
        ("image/jpeg", "画布-文生图-图片1.jpg"),
        ("image/webp", "画布-文生图-图片1.webp"),
        ("video/mp4", "画布-文生图-视频1.mp4"),
        ("video/quicktime", "画布-文生图-视频1.mov"),
        ("video/mov", "画布-文生图-视频1.mov"),
    ],
)
def test_build_name_uses_fixed_mime_mapping(
    mime_type: str,
    expected: str,
) -> None:
    assert build_aigc_output_asset_name(
        pipeline_name="画布",
        definition_snapshot=_definition([_node("model", "text_to_image")]),
        node_id="model",
        mime_type=mime_type,
        output_ordinal=0,
    ) == expected


def test_build_name_sanitizes_parts_and_uses_fixed_fallbacks() -> None:
    definition = _definition(
        [_node("model", "image", {"title": ' \t./\\:*?"<>|\x7f '})]
    )

    assert build_aigc_output_asset_name(
        pipeline_name=' . / 商品 \n -- " 画布 .. ',
        definition_snapshot=definition,
        node_id="model",
        mime_type="image/png",
        output_ordinal=0,
    ) == "商品-画布-AIGC节点-图片1.png"
    assert build_aigc_output_asset_name(
        pipeline_name=" .--\t ",
        definition_snapshot=definition,
        node_id="missing",
        mime_type="video/mp4",
        output_ordinal=1,
    ) == "AIGC画布-AIGC节点-视频2.mp4"


def test_build_name_truncates_canvas_first_on_utf8_boundary() -> None:
    definition = _definition(
        [_node("model", "image", {"title": "节点"})]
    )
    name = build_aigc_output_asset_name(
        pipeline_name="画" * 100,
        definition_snapshot=definition,
        node_id="model",
        mime_type="image/png",
        output_ordinal=0,
    )

    assert len(name.encode("utf-8")) <= AIGC_ASSET_NAME_MAX_BYTES
    assert name.endswith("-节点-图片1.png")
    assert "\ufffd" not in name


def test_build_name_truncates_node_only_after_canvas_reaches_one_character() -> None:
    definition = _definition(
        [_node("model", "image", {"title": "节点" * 60})]
    )
    name = build_aigc_output_asset_name(
        pipeline_name="画布" * 100,
        definition_snapshot=definition,
        node_id="model",
        mime_type="video/quicktime",
        output_ordinal=9,
    )

    assert len(name.encode("utf-8")) <= AIGC_ASSET_NAME_MAX_BYTES
    assert name.startswith("画-")
    assert name.endswith("-视频10.mov")


def test_build_name_rejects_unmapped_mime_type() -> None:
    with pytest.raises(ValueError, match="unsupported AIGC output MIME type"):
        build_aigc_output_asset_name(
            pipeline_name="画布",
            definition_snapshot=_definition([_node("model", "text_to_image")]),
            node_id="model",
            mime_type="image/gif",
            output_ordinal=0,
        )


def test_generated_name_uses_no_first_suffix_and_numbers_later_outputs() -> None:
    assert build_aigc_generated_asset_name(
        node_name="商品主视觉",
        mime_type="image/png",
        output_ordinal=0,
    ) == "商品主视觉.png"
    assert build_aigc_generated_asset_name(
        node_name="商品主视觉",
        mime_type="image/png",
        output_ordinal=1,
    ) == "商品主视觉-2.png"
    assert build_aigc_generated_asset_name(
        node_name="商品主视觉",
        mime_type="video/quicktime",
        output_ordinal=2,
    ) == "商品主视觉-3.mov"


def test_generated_metadata_records_v2_provenance_and_sanitizes_utf8_name() -> None:
    metadata = aigc_generated_output_metadata(
        node_name=(' 超长/节点:*?"<>|名称 ' * 20),
        generated_name="商品主视觉",
        naming_model="doubao-seed-2-0-mini-260428",
        naming_status="succeeded",
        mime_type="image/jpeg",
        output_ordinal=0,
    )

    assert metadata == {
        "name": metadata["name"],
        "name_scheme": AIGC_GENERATED_ASSET_NAME_SCHEME,
        "generated_name": "商品主视觉",
        "name_source": "ai",
        "naming_model": "doubao-seed-2-0-mini-260428",
        "naming_status": "succeeded",
        "output_ordinal": 0,
    }
    assert str(metadata["name"]).endswith(".jpg")
    assert len(str(metadata["name"]).encode("utf-8")) <= AIGC_ASSET_NAME_MAX_BYTES
    assert not any(character in str(metadata["name"]) for character in '/\\:*?"<>|')
