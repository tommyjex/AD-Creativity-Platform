from backend.app.repositories.base import NotFoundError
from backend.app.schemas import Asset, AssetRole, AssetType, Status


def model3d_cover_update(
    asset: Asset, *, content_version: str, render_version: str, object_key: str, size_bytes: int,
) -> dict | None:
    if (
        asset.type != AssetType.GENERATED_MODEL3D or asset.asset_role != AssetRole.PUBLIC
        or asset.status not in {Status.SUCCEEDED, Status.STALE}
    ):
        raise NotFoundError("3D asset not found")
    previous = asset.metadata
    if previous.get("content_version") != content_version:
        raise ValueError("Model content version does not match")
    if not previous.get("preview_available"):
        raise NotFoundError("Model preview unavailable")
    if (
        previous.get("model3d_cover_object_key")
        and previous.get("model3d_cover_content_version") == content_version
        and previous.get("model3d_cover_render_version") == render_version
    ):
        return None
    return {
        **previous, "model3d_cover_object_key": object_key,
        "model3d_cover_content_version": content_version,
        "model3d_cover_render_version": render_version, "model3d_cover_size_bytes": size_bytes,
    }
