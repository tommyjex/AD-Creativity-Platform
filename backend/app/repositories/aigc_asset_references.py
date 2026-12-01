from backend.app.schemas.aigc import (
    AigcPipeline,
    AigcPipelineAssetReference,
    AudioGenerationConfig,
    ModelLocalAssetConfig,
)


def local_model_asset_references(
    pipeline: AigcPipeline,
) -> list[AigcPipelineAssetReference]:
    """Protect dormant local inputs too; ordinal is encoded in the slot key."""
    references = [
        AigcPipelineAssetReference(
            pipeline_id=pipeline.id,
            node_id=node.id,
            slot=f"local:{port}:{ordinal}",
            asset_id=asset_id,
        )
        for node in pipeline.definition.nodes
        if isinstance(node.config, (ModelLocalAssetConfig, AudioGenerationConfig))
        for port, asset_ids in node.config.local_asset_ids.items()
        for ordinal, asset_id in enumerate(asset_ids)
    ]
    references.extend(
        AigcPipelineAssetReference(
            pipeline_id=pipeline.id,
            node_id=node.id,
            slot=f"audio:{slot.id}",
            asset_id=slot.asset_id,
        )
        for node in pipeline.definition.nodes
        if isinstance(node.config, AudioGenerationConfig)
        for slot in node.config.local_audio_slots
        if slot.type == "asset"
    )
    return references
