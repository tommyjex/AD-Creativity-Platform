"""Public model previews deliberately exclude object keys and provider URLs."""

from pydantic import BaseModel, ConfigDict, Field


class Model3DPreviewRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    asset_ids: list[str] = Field(max_length=200)


class Model3DPreviewItem(BaseModel):
    asset_id: str
    model_format: str
    storage_format: str
    mime_type: str | None
    size_bytes: int | None
    content_version: str
    texture_resolution: str | None
    texture: bool | None = Field(default=None, exclude_if=lambda value: value is None)
    task_mode: str | None = Field(default=None, exclude_if=lambda value: value is None)
    preview_available: bool
    preview_unavailable_reason: str | None
    cover_url: str | None
    glb_url: str | None
    download_url: str
    archive_url: str | None


class Model3DPreviewResponse(BaseModel):
    items: list[Model3DPreviewItem]
