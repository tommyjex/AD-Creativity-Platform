from __future__ import annotations

from dataclasses import dataclass
from typing import TypeGuard
from uuid import uuid4

from pydantic import ValidationError

from backend.app.schemas import (
    AIGC_MODEL_PRIMARY_OUTPUTS,
    AigcEdge,
    AigcNodeType,
    AigcPipelineDefinitionV2,
    AigcPipelineRun,
    AigcPipelineRunNode,
    AigcPipelineRunStatus,
    AigcPoint,
    AigcResultKind,
    AigcRunNodeStatus,
    AigcTaskResult,
    AudioNode,
    Model3DNode,
    ImageNode,
    ImageToImageNode,
    LayerCanvasNode,
    SubtitleNode,
    TextNode,
    VideoNode,
)

MANAGED_OUTPUT_NODES = (TextNode, ImageNode, VideoNode, AudioNode, SubtitleNode, Model3DNode)


def _is_layer_decomposition(node: object) -> TypeGuard[ImageToImageNode]:
    return (
        isinstance(node, ImageToImageNode)
        and node.config.operation == "layer_decomposition"
    )


@dataclass(frozen=True)
class ModelOutputMaterialization:
    definition: AigcPipelineDefinitionV2
    changed: bool
    reason: str
    node_id: str | None = None


def detach_removed_model_output_edges(
    candidate: AigcPipelineDefinitionV2,
) -> AigcPipelineDefinitionV2:
    edge_keys = {
        (
            edge.source_node_id,
            edge.source_handle,
            edge.target_node_id,
            edge.target_handle,
        )
        for edge in candidate.edges
    }
    node_by_id = {node.id: node for node in candidate.nodes}
    detached_node_ids = {
        node.id
        for node in candidate.nodes
        if isinstance(node, MANAGED_OUTPUT_NODES)
        and node.config.generated_by_model_node_id is not None
        and node.config.generated_output_handle is not None
        and (
            (
                node.config.generated_by_model_node_id,
                node.config.generated_output_handle,
                node.id,
                node.config.generated_output_handle,
            ) not in edge_keys
            or (
                AIGC_MODEL_PRIMARY_OUTPUTS.get(
                    node_by_id[node.config.generated_by_model_node_id].type
                )
                if node.config.generated_by_model_node_id in node_by_id
                else None
            ) != (node.type, node.config.generated_output_handle)
        )
    }
    if not detached_node_ids:
        return candidate
    nodes = [
        (
            node.model_copy(
                update={
                    "config": node.config.model_copy(
                        update={
                            "generated_by_model_node_id": None,
                            "generated_output_handle": None,
                            "generated_from_run_id": None,
                        }
                    )
                },
                deep=True,
            )
            if isinstance(node, MANAGED_OUTPUT_NODES)
            and node.id in detached_node_ids
            else node
        )
        for node in candidate.nodes
    ]
    return candidate.model_copy(update={"nodes": nodes}, deep=True)


def model_output_run_guard(
    definition: AigcPipelineDefinitionV2,
    *,
    pipeline_id: str,
    source_node_id: str,
    run: AigcPipelineRun | None,
    run_node: AigcPipelineRunNode | None,
    result: AigcTaskResult,
    latest_success_run_number: int,
) -> str | None:
    """Validate persisted success under the same lock as the definition write."""
    if run is None or run.pipeline_id != pipeline_id:
        return "run_unavailable"
    if run.cancellation_requested or run.status == AigcPipelineRunStatus.CANCELED:
        return "run_canceled"
    if (
        run_node is None
        or not run_node.included_in_plan
        or run_node.status not in {
            AigcRunNodeStatus.SUCCEEDED, AigcRunNodeStatus.REUSED,
        }
        or run_node.result != result
    ):
        return "result_not_committed"
    source = next((n for n in definition.nodes if n.id == source_node_id), None)
    snapshot_source = next(
        (n for n in run.definition_snapshot.nodes if n.id == source_node_id), None
    )
    if (
        source is None
        or snapshot_source is None
        or source.type != snapshot_source.type
        or source.type not in AIGC_MODEL_PRIMARY_OUTPUTS
        or _is_layer_decomposition(source) != _is_layer_decomposition(snapshot_source)
    ):
        return "source_changed"
    if latest_success_run_number > run.run_number:
        return "stale_run"
    return None


def materialize_model_output_definition(
    definition: AigcPipelineDefinitionV2,
    *,
    source_node_id: str,
    run_id: str,
    result: AigcTaskResult,
) -> ModelOutputMaterialization:
    definition = detach_removed_model_output_edges(definition)
    source = next(
        (node for node in definition.nodes if node.id == source_node_id),
        None,
    )
    if _is_layer_decomposition(source):
        if result.kind != AigcResultKind.LAYER_SET or result.layer_set is None:
            return ModelOutputMaterialization(definition, False, "result_unavailable")
        return _materialize_layer_canvas(definition, source)

    mapping = (
        AIGC_MODEL_PRIMARY_OUTPUTS.get(source.type)
        if source is not None
        else None
    )
    if mapping is None:
        return ModelOutputMaterialization(
            definition=definition,
            changed=False,
            reason="source_changed",
        )
    target_type, output_handle = mapping
    content = _primary_content(result, output_handle)
    if content is None:
        return ModelOutputMaterialization(
            definition=definition,
            changed=False,
            reason="result_unavailable",
        )

    managed = next(
        (
            node
            for node in definition.nodes
            if isinstance(node, MANAGED_OUTPUT_NODES)
            and node.type == target_type
            and node.config.generated_by_model_node_id == source_node_id
            and node.config.generated_output_handle == output_handle
        ),
        None,
    )
    nodes = list(definition.nodes)
    edges = list(definition.edges)
    if managed is not None:
        content_updates = dict(content)
        if isinstance(managed, ImageNode) and managed.config.asset_id != content["asset_id"]:
            for annotation, binding in (
                ("bbox", "bbox_asset_id"),
                ("upstream_bbox", "upstream_bbox_asset_id"),
            ):
                if getattr(managed.config, binding) != content["asset_id"]:
                    content_updates.update({annotation: None, binding: None})
        updated = managed.model_copy(
            update={
                "config": managed.config.model_copy(
                    update={
                        **content_updates,
                        "generated_from_run_id": run_id,
                    }
                )
            },
            deep=True,
        )
        nodes = [
            updated if node.id == managed.id else node
            for node in nodes
        ]
        _ensure_managed_edge(
            edges,
            source_node_id=source_node_id,
            output_handle=output_handle,
            target_node_id=managed.id,
        )
        updated_definition = _validated_definition(definition, nodes, edges)
        return ModelOutputMaterialization(
            definition=updated_definition,
            changed=updated_definition != definition,
            reason="updated",
            node_id=managed.id,
        )

    if target_type in {AigcNodeType.AUDIO, AigcNodeType.MODEL3D} and any(
        edge.source_node_id == source_node_id
        and edge.source_handle == output_handle
        for edge in edges
    ):
        return ModelOutputMaterialization(definition, False, "already_connected")

    position = _new_node_position(source, nodes)
    node_id = f"{target_type.value}-{uuid4()}"
    node_payload = {
        "id": node_id,
        "type": target_type.value,
        "position": position.model_dump(),
        "size": {"width": 240, "height": 160},
        "config": {
            **content,
            "generated_by_model_node_id": source_node_id,
            "generated_output_handle": output_handle,
            "generated_from_run_id": run_id,
        },
    }
    created = {
        AigcNodeType.TEXT: TextNode,
        AigcNodeType.IMAGE: ImageNode,
        AigcNodeType.VIDEO: VideoNode,
        AigcNodeType.AUDIO: AudioNode,
        AigcNodeType.SUBTITLE: SubtitleNode,
        AigcNodeType.MODEL3D: Model3DNode,
    }[target_type].model_validate(node_payload)
    nodes.append(created)
    _ensure_managed_edge(
        edges,
        source_node_id=source_node_id,
        output_handle=output_handle,
        target_node_id=node_id,
    )
    return ModelOutputMaterialization(
        definition=_validated_definition(definition, nodes, edges),
        changed=True,
        reason="created",
        node_id=node_id,
    )


def _materialize_layer_canvas(
    definition: AigcPipelineDefinitionV2,
    source: ImageToImageNode,
) -> ModelOutputMaterialization:
    canvas_ids = {
        node.id for node in definition.nodes if isinstance(node, LayerCanvasNode)
    }
    existing = next(
        (
            edge for edge in definition.edges
            if edge.source_node_id == source.id
            and edge.source_handle == "layers"
            and edge.target_node_id in canvas_ids
            and edge.target_handle == "layers"
        ),
        None,
    )
    if existing is not None:
        return ModelOutputMaterialization(
            definition, False, "already_connected", existing.target_node_id,
        )

    nodes = list(definition.nodes)
    edges = list(definition.edges)
    canvas = LayerCanvasNode.model_validate({
        "id": f"layer_canvas-{uuid4()}",
        "type": AigcNodeType.LAYER_CANVAS,
        "position": _new_node_position(source, nodes),
        "size": {"width": 240, "height": 160},
    })
    nodes.append(canvas)
    _ensure_managed_edge(
        edges, source_node_id=source.id, output_handle="layers",
        target_node_id=canvas.id,
    )
    return ModelOutputMaterialization(
        _validated_definition(definition, nodes, edges), True, "created", canvas.id,
    )


def _primary_content(
    result: AigcTaskResult,
    output_handle: str,
) -> dict[str, str] | None:
    if output_handle == "text":
        if result.kind == AigcResultKind.TEXT and result.text and result.text.strip():
            return {"text": result.text}
        return None
    if result.kind != AigcResultKind.ASSETS:
        return None
    primary = next(
        (
            asset
            for asset in result.assets
            if asset.available
            and asset.ordinal == 0
            and asset.mime_type is not None
            and (
                (
                    asset.metadata.get("asset_type") == "generated_model3d"
                    or asset.metadata.get("model_format") in {
                        "glb", "fbx", "obj", "3mf", "usd", "usdz", "stl",
                    }
                ) if output_handle == "model3d" else
                asset.mime_type.lower().startswith(f"{output_handle}/")
                if output_handle != "subtitle"
                else asset.mime_type.lower() in {
                    "application/x-subrip", "application/srt", "text/srt", "text/plain",
                }
            )
        ),
        None,
    )
    return {"asset_id": primary.asset_id} if primary is not None else None


def _ensure_managed_edge(
    edges: list[AigcEdge],
    *,
    source_node_id: str,
    output_handle: str,
    target_node_id: str,
) -> None:
    matching = [
        index
        for index, edge in enumerate(edges)
        if edge.source_node_id == source_node_id
        and edge.source_handle == output_handle
        and edge.target_node_id == target_node_id
        and edge.target_handle == output_handle
    ]
    if matching:
        for index in reversed(matching[1:]):
            del edges[index]
        return
    edges.append(
        AigcEdge(
            id=f"model-output-{uuid4()}",
            sourceNodeId=source_node_id,
            sourceHandle=output_handle,
            targetNodeId=target_node_id,
            targetHandle=output_handle,
        )
    )


def _new_node_position(source, nodes: list) -> AigcPoint:
    width = 240.0
    height = 160.0
    x = source.position.x + source.size.width + 80.0
    slot = 0
    while True:
        if slot == 0:
            y = source.position.y
        else:
            distance = ((slot + 1) // 2) * 200.0
            y = source.position.y + (distance if slot % 2 else -distance)
        if not any(
            _rectangles_overlap(
                x,
                y,
                width,
                height,
                node.position.x,
                node.position.y,
                node.size.width,
                node.size.height,
            )
            for node in nodes
        ):
            return AigcPoint(x=x, y=y)
        slot += 1


def _rectangles_overlap(
    left_x: float,
    left_y: float,
    left_width: float,
    left_height: float,
    right_x: float,
    right_y: float,
    right_width: float,
    right_height: float,
) -> bool:
    gap = 20.0
    return not (
        left_x + left_width + gap <= right_x
        or right_x + right_width + gap <= left_x
        or left_y + left_height + gap <= right_y
        or right_y + right_height + gap <= left_y
    )


def _validated_definition(
    original: AigcPipelineDefinitionV2,
    nodes: list,
    edges: list[AigcEdge],
) -> AigcPipelineDefinitionV2:
    payload = original.model_dump(mode="json", by_alias=True)
    payload["nodes"] = [
        node.model_dump(mode="json", by_alias=True) for node in nodes
    ]
    payload["edges"] = [
        edge.model_dump(mode="json", by_alias=True) for edge in edges
    ]
    try:
        return AigcPipelineDefinitionV2.model_validate(payload)
    except ValidationError as exc:
        raise RuntimeError(
            "model output materialization produced an invalid definition"
        ) from exc
