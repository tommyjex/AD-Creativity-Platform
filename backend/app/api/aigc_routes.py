from __future__ import annotations

import asyncio
import logging
import re
from pathlib import Path
from time import perf_counter
from typing import Literal

from fastapi import APIRouter, Body, Depends, Header, HTTPException, Query, Request, status

from backend.app.api.dependencies import (
    get_aigc_pipeline_runtime,
    get_aigc_pipeline_service,
    get_aigc_pipeline_thumbnail_service,
    get_asset_storage_service,
    get_media_inspector_service,
    get_modelark_generation_service,
    get_repository,
    get_video_normalizer_service,
    require_business_access,
    require_creator,
)
from backend.app.core.config import ConfigurationError
from backend.app.core.logging import log_event
from backend.app.repositories import (
    ActiveRunConflictError,
    NotFoundError,
    PipelineRunConflictError,
    Repository,
    RevisionConflictError,
)
from backend.app.schemas import (
    AigcNodeRegistryResponse,
    AigcPage,
    AigcPipeline,
    AigcPipelineCreate,
    AigcPipelineRun,
    AigcPipelineRunCreate,
    AigcPipelineRunDetail,
    AigcPipelineTemplate,
    AigcPipelineTemplateCreate,
    AigcPipelineTemplateUpdate,
    AigcPipelineThumbnailCandidate,
    AigcPipelineThumbnailUpdate,
    AigcPipelineUpdate,
    AigcPromptOptimizeRequest,
    AigcPromptOptimizeResponse,
    AigcSaveAsTemplateRequest,
    AigcTemplateInstantiateRequest,
    Asset,
    AssetRole,
    AssetType,
    ErrorCode,
    ReferenceAssetKind,
    Status,
    ToolAssetRole,
)
from backend.app.services.aigc_dag import AigcDagValidationError
from backend.app.services.aigc_executor import AigcPipelineRuntime
from backend.app.services.aigc_pipeline import AigcPipelineService
from backend.app.services.aigc_pipeline_thumbnail import (
    AigcPipelineThumbnailService,
    AigcPipelineThumbnailValidationError,
)
from backend.app.services.assets import (
    AssetStorageService,
    PromptOptimizationContextError,
    PromptOptimizationRevisionConflictError,
    StoredAssetInput,
    authorized_model3d_assets,
    model3d_preview_item,
    MODEL3D_RENDER_VERSION,
)
from backend.app.schemas.model3d_preview import (
    Model3DPreviewItem,
    Model3DPreviewRequest,
    Model3DPreviewResponse,
)
from backend.app.services.model3d_assets import Model3DAssetError, drain_model3d_worker
from backend.app.services.generation import ModelArkGenerationService
from backend.app.services.media_inspector import MediaInspector
from backend.app.services.modelark import (
    ModelArkProviderError,
    ModelArkTextParseError,
)
from backend.app.services.video_normalizer import (
    VideoNormalizationError,
    VideoNormalizer,
)

router = APIRouter(
    prefix="/aigc",
    tags=["aigc"],
    dependencies=[Depends(require_business_access)],
)
logger = logging.getLogger(__name__)


@router.post("/pipelines/{pipeline_id}/model3d-previews", response_model=Model3DPreviewResponse)
def get_model3d_previews(
    pipeline_id: str,
    payload: Model3DPreviewRequest,
    repository: Repository = Depends(get_repository),
) -> Model3DPreviewResponse:
    try:
        assets = authorized_model3d_assets(repository, pipeline_id, payload.asset_ids)
    except NotFoundError:
        raise HTTPException(404, "Pipeline or referenced 3D asset not found") from None
    return Model3DPreviewResponse(items=[model3d_preview_item(asset) for asset in assets])


@router.put(
    "/pipelines/{pipeline_id}/assets/{asset_id}/model3d-cover",
    response_model=Model3DPreviewItem,
    dependencies=[Depends(require_creator)],
)
async def put_model3d_cover(
    pipeline_id: str,
    asset_id: str,
    request: Request,
    content_version: str = Query(min_length=1, max_length=128),
    render_version: str | None = Query(default=None, max_length=128),
    repository: Repository = Depends(get_repository),
    asset_storage: AssetStorageService = Depends(get_asset_storage_service),
) -> Model3DPreviewItem:
    try:
        authorized_model3d_assets(repository, pipeline_id, [asset_id])
        if render_version is not None and render_version != MODEL3D_RENDER_VERSION:
            raise HTTPException(409, "Model cover render version does not match")
        if request.headers.get("content-type", "").split(";", 1)[0].strip().lower() != "image/webp":
            raise HTTPException(415, "Cover requires image/webp")
        content = bytearray()
        async for chunk in request.stream():
            if len(content) + len(chunk) > 1024 * 1024:
                raise HTTPException(413, "Cover exceeds 1 MiB")
            content.extend(chunk)
        upload = asyncio.create_task(asyncio.to_thread(
            asset_storage.store_model3d_cover, repository, asset_id,
            content_version=content_version, content=bytes(content),
        ))
        asset = await drain_model3d_worker(upload)
        return model3d_preview_item(asset)
    except NotFoundError:
        raise HTTPException(404, "Pipeline or referenced 3D asset not found") from None
    except Model3DAssetError as exc:
        code = 409 if exc.code == "content_version_mismatch" else (
            502 if exc.code in {"storage_unavailable", "cover_persist_failed"} else 422
        )
        raise HTTPException(code, {"code": exc.code, "message": str(exc)}) from None


@router.get("/node-registry", response_model=AigcNodeRegistryResponse)
def get_aigc_node_registry(
    service: AigcPipelineService = Depends(get_aigc_pipeline_service),
) -> AigcNodeRegistryResponse:
    return service.node_registry()


@router.post(
    "/prompts/optimize",
    response_model=AigcPromptOptimizeResponse,
)
async def optimize_aigc_prompt(
    payload: AigcPromptOptimizeRequest,
    generation: ModelArkGenerationService = Depends(
        get_modelark_generation_service
    ),
    repository: Repository = Depends(get_repository),
    asset_storage: AssetStorageService = Depends(get_asset_storage_service),
) -> AigcPromptOptimizeResponse:
    started_at = perf_counter()
    context = {
        "trace_id": payload.target_node_id,
        "operation": "prompt_optimization",
        "task_type": payload.target_type,
        "phase": "request",
    }
    log_event(logger, "aigc.prompt_optimization", outcome="started", **context)
    try:
        image_context = await asset_storage.resolve_prompt_optimization_image(
            repository,
            payload,
        )
        response = await generation.optimize_aigc_prompt(
            payload,
            source_image_url=image_context.source_image_url,
        )
        log_event(
            logger,
            "aigc.prompt_optimization",
            outcome="succeeded",
            duration_ms=(perf_counter() - started_at) * 1000,
            **context,
        )
        return response
    except PromptOptimizationRevisionConflictError as exc:
        log_event(
            logger, "aigc.prompt_optimization", outcome="failed",
            level=logging.WARNING, duration_ms=(perf_counter() - started_at) * 1000,
            exception=exc, **context,
        )
        raise _error(
            status.HTTP_409_CONFLICT,
            ErrorCode.INVALID_STATE,
            "AIGC pipeline revision conflict",
        ) from exc
    except PromptOptimizationContextError as exc:
        log_event(
            logger, "aigc.prompt_optimization", outcome="failed",
            level=logging.WARNING, duration_ms=(perf_counter() - started_at) * 1000,
            exception=exc, **context,
        )
        raise _error(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            ErrorCode.VALIDATION_ERROR,
            "AIGC prompt optimization context is invalid",
        ) from exc
    except ModelArkTextParseError as exc:
        log_event(
            logger, "aigc.prompt_optimization", outcome="failed",
            level=logging.WARNING, duration_ms=(perf_counter() - started_at) * 1000,
            exception=exc, error_code="invalid_response", **context,
        )
        raise _error(
            status.HTTP_502_BAD_GATEWAY,
            ErrorCode.EXTERNAL_SERVICE_ERROR,
            "AIGC prompt optimization failed",
        ) from exc
    except ModelArkProviderError as exc:
        log_event(
            logger, "aigc.prompt_optimization", outcome="failed",
            level=logging.WARNING, duration_ms=(perf_counter() - started_at) * 1000,
            exception=exc, provider="modelark", **context,
        )
        raise _error(
            status.HTTP_502_BAD_GATEWAY,
            ErrorCode.EXTERNAL_SERVICE_ERROR,
            "AIGC prompt optimization failed",
        ) from exc


@router.get("/templates", response_model=AigcPage[AigcPipelineTemplate])
def list_aigc_templates(
    q: str | None = Query(default=None, max_length=120),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=100),
    repository: Repository = Depends(get_repository),
) -> AigcPage[AigcPipelineTemplate]:
    return _page(repository.list_aigc_templates(q), page=page, page_size=page_size)


@router.post(
    "/templates",
    response_model=AigcPipelineTemplate,
    status_code=status.HTTP_201_CREATED,
)
def create_aigc_template(
    payload: AigcPipelineTemplateCreate,
    service: AigcPipelineService = Depends(get_aigc_pipeline_service),
) -> AigcPipelineTemplate:
    try:
        return service.create_template(payload)
    except AigcDagValidationError as exc:
        raise _aigc_validation_error(exc) from exc


@router.get(
    "/templates/{template_id}",
    response_model=AigcPipelineTemplate,
)
def get_aigc_template(
    template_id: str,
    repository: Repository = Depends(get_repository),
) -> AigcPipelineTemplate:
    try:
        return repository.get_aigc_template(template_id)
    except NotFoundError as exc:
        raise _error(
            status.HTTP_404_NOT_FOUND,
            ErrorCode.NOT_FOUND,
            "AIGC template not found",
        ) from exc


@router.put(
    "/templates/{template_id}",
    response_model=AigcPipelineTemplate,
)
def update_aigc_template(
    template_id: str,
    payload: AigcPipelineTemplateUpdate,
    service: AigcPipelineService = Depends(get_aigc_pipeline_service),
) -> AigcPipelineTemplate:
    try:
        return service.update_template(template_id, payload)
    except NotFoundError as exc:
        raise _error(
            status.HTTP_404_NOT_FOUND,
            ErrorCode.NOT_FOUND,
            "AIGC template not found",
        ) from exc
    except RevisionConflictError as exc:
        raise _error(
            status.HTTP_409_CONFLICT,
            ErrorCode.INVALID_STATE,
            "AIGC template revision conflict",
        ) from exc
    except AigcDagValidationError as exc:
        raise _aigc_validation_error(exc) from exc


@router.delete(
    "/templates/{template_id}",
    status_code=status.HTTP_204_NO_CONTENT,
)
def delete_aigc_template(
    template_id: str,
    service: AigcPipelineService = Depends(get_aigc_pipeline_service),
) -> None:
    try:
        service.delete_template(template_id)
    except NotFoundError as exc:
        raise _error(
            status.HTTP_404_NOT_FOUND,
            ErrorCode.NOT_FOUND,
            "AIGC template not found",
        ) from exc


@router.post(
    "/templates/{template_id}/instantiate",
    response_model=AigcPipeline,
    status_code=status.HTTP_201_CREATED,
)
def instantiate_aigc_template(
    template_id: str,
    payload: AigcTemplateInstantiateRequest,
    service: AigcPipelineService = Depends(get_aigc_pipeline_service),
) -> AigcPipeline:
    try:
        return service.instantiate_template(template_id, payload)
    except NotFoundError as exc:
        raise _error(
            status.HTTP_404_NOT_FOUND,
            ErrorCode.NOT_FOUND,
            "AIGC template not found",
        ) from exc
    except RevisionConflictError as exc:
        raise _error(
            status.HTTP_409_CONFLICT,
            ErrorCode.INVALID_STATE,
            "AIGC template revision conflict",
        ) from exc
    except AigcDagValidationError as exc:
        raise _aigc_validation_error(exc) from exc


@router.get("/pipelines", response_model=AigcPage[AigcPipeline])
def list_aigc_pipelines(
    q: str | None = Query(default=None, max_length=120),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=100),
    repository: Repository = Depends(get_repository),
    thumbnail_service: AigcPipelineThumbnailService = Depends(
        get_aigc_pipeline_thumbnail_service
    ),
) -> AigcPage[AigcPipeline]:
    result = _page(
        repository.list_aigc_pipelines(q),
        page=page,
        page_size=page_size,
    )
    return result.model_copy(
        update={"items": thumbnail_service.enrich_pipelines(result.items)}
    )


@router.post(
    "/pipelines",
    response_model=AigcPipeline,
    status_code=status.HTTP_201_CREATED,
)
def create_aigc_pipeline(
    payload: AigcPipelineCreate,
    service: AigcPipelineService = Depends(get_aigc_pipeline_service),
) -> AigcPipeline:
    try:
        return service.create_pipeline(payload)
    except NotFoundError as exc:
        raise _error(
            status.HTTP_404_NOT_FOUND,
            ErrorCode.NOT_FOUND,
            "AIGC pipeline asset or source template not found",
        ) from exc
    except AigcDagValidationError as exc:
        raise _aigc_validation_error(exc) from exc


@router.get(
    "/pipelines/{pipeline_id}/thumbnail-candidates",
    response_model=AigcPage[AigcPipelineThumbnailCandidate],
)
def list_aigc_pipeline_thumbnail_candidates(
    pipeline_id: str,
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=50, ge=1, le=100),
    thumbnail_service: AigcPipelineThumbnailService = Depends(
        get_aigc_pipeline_thumbnail_service
    ),
) -> AigcPage[AigcPipelineThumbnailCandidate]:
    try:
        return thumbnail_service.list_candidates(
            pipeline_id,
            page=page,
            page_size=page_size,
        )
    except NotFoundError as exc:
        raise _error(
            status.HTTP_404_NOT_FOUND,
            ErrorCode.NOT_FOUND,
            "AIGC pipeline not found",
        ) from exc


@router.put("/pipelines/{pipeline_id}/thumbnail", response_model=AigcPipeline)
def update_aigc_pipeline_thumbnail(
    pipeline_id: str,
    payload: AigcPipelineThumbnailUpdate,
    thumbnail_service: AigcPipelineThumbnailService = Depends(
        get_aigc_pipeline_thumbnail_service
    ),
) -> AigcPipeline:
    try:
        return thumbnail_service.set_thumbnail(pipeline_id, payload)
    except NotFoundError as exc:
        raise _error(
            status.HTTP_404_NOT_FOUND,
            ErrorCode.NOT_FOUND,
            "AIGC pipeline not found",
        ) from exc
    except AigcPipelineThumbnailValidationError as exc:
        raise _error(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            ErrorCode.VALIDATION_ERROR,
            "AIGC pipeline thumbnail is invalid",
        ) from exc


@router.get("/pipelines/{pipeline_id}", response_model=AigcPipeline)
def get_aigc_pipeline(
    pipeline_id: str,
    repository: Repository = Depends(get_repository),
    thumbnail_service: AigcPipelineThumbnailService = Depends(
        get_aigc_pipeline_thumbnail_service
    ),
) -> AigcPipeline:
    try:
        return thumbnail_service.enrich_pipeline(
            repository.get_aigc_pipeline(pipeline_id)
        )
    except NotFoundError as exc:
        raise _error(
            status.HTTP_404_NOT_FOUND,
            ErrorCode.NOT_FOUND,
            "AIGC pipeline not found",
        ) from exc


@router.put("/pipelines/{pipeline_id}", response_model=AigcPipeline)
def update_aigc_pipeline(
    pipeline_id: str,
    payload: AigcPipelineUpdate,
    service: AigcPipelineService = Depends(get_aigc_pipeline_service),
) -> AigcPipeline:
    try:
        return service.update_pipeline(pipeline_id, payload)
    except NotFoundError as exc:
        raise _error(
            status.HTTP_404_NOT_FOUND,
            ErrorCode.NOT_FOUND,
            "AIGC pipeline or referenced asset not found",
        ) from exc
    except RevisionConflictError as exc:
        raise _error(
            status.HTTP_409_CONFLICT,
            ErrorCode.INVALID_STATE,
            "AIGC pipeline revision conflict",
        ) from exc
    except AigcDagValidationError as exc:
        raise _aigc_validation_error(exc) from exc


@router.delete(
    "/pipelines/{pipeline_id}",
    status_code=status.HTTP_204_NO_CONTENT,
)
def delete_aigc_pipeline(
    pipeline_id: str,
    service: AigcPipelineService = Depends(get_aigc_pipeline_service),
) -> None:
    try:
        service.delete_pipeline(pipeline_id)
    except NotFoundError as exc:
        raise _error(
            status.HTTP_404_NOT_FOUND,
            ErrorCode.NOT_FOUND,
            "AIGC pipeline not found",
        ) from exc
    except PipelineRunConflictError as exc:
        raise _error(
            status.HTTP_409_CONFLICT,
            ErrorCode.INVALID_STATE,
            "AIGC pipeline has an active run",
        ) from exc


@router.post(
    "/pipelines/{pipeline_id}/templates",
    response_model=AigcPipelineTemplate,
    status_code=status.HTTP_201_CREATED,
)
def save_aigc_pipeline_as_template(
    pipeline_id: str,
    payload: AigcSaveAsTemplateRequest,
    service: AigcPipelineService = Depends(get_aigc_pipeline_service),
) -> AigcPipelineTemplate:
    try:
        return service.save_pipeline_as_template(pipeline_id, payload)
    except NotFoundError as exc:
        raise _error(
            status.HTTP_404_NOT_FOUND,
            ErrorCode.NOT_FOUND,
            "AIGC pipeline not found",
        ) from exc
    except AigcDagValidationError as exc:
        raise _aigc_validation_error(exc) from exc


@router.post(
    "/assets/{media_kind}",
    response_model=Asset,
    status_code=status.HTTP_201_CREATED,
)
async def upload_aigc_media(
    media_kind: Literal["images", "videos", "audios", "subtitles"],
    filename: str | None = Query(default=None),
    mime_type: str | None = Query(default=None),
    content: bytes = Body(..., media_type="application/octet-stream"),
    repository: Repository = Depends(get_repository),
    asset_storage: AssetStorageService = Depends(get_asset_storage_service),
    media_inspector: MediaInspector = Depends(get_media_inspector_service),
    video_normalizer: VideoNormalizer = Depends(get_video_normalizer_service),
) -> Asset:
    upload_label = media_kind.removesuffix("s")
    if media_kind == "subtitles":
        try:
            _validate_aigc_subtitle(content, filename=filename, mime_type=mime_type)
            asset = asset_storage.upload_asset(
                repository,
                StoredAssetInput(
                    type=AssetType.SUBTITLE,
                    tool_asset_role=ToolAssetRole.INPUT,
                    status=Status.SUCCEEDED,
                    mime_type="application/x-subrip",
                    size_bytes=len(content),
                    filename=filename,
                    metadata={
                        "origin": "aigc",
                        "aigc_role": "input",
                        "name": filename or "aigc-subtitle.srt",
                    },
                ),
                content=content,
            )
            return asset_storage.with_access_url(asset)
        except ValueError as exc:
            raise _error(
                status.HTTP_422_UNPROCESSABLE_CONTENT,
                ErrorCode.VALIDATION_ERROR,
                str(exc),
            ) from exc
        except ConfigurationError as exc:
            raise _error(
                status.HTTP_502_BAD_GATEWAY,
                ErrorCode.EXTERNAL_SERVICE_ERROR,
                "AIGC subtitle upload is unavailable",
            ) from exc
        except Exception as exc:
            raise _error(
                status.HTTP_502_BAD_GATEWAY,
                ErrorCode.EXTERNAL_SERVICE_ERROR,
                "AIGC subtitle upload failed",
            ) from exc

    kind = {
        "images": ReferenceAssetKind.IMAGE,
        "videos": ReferenceAssetKind.VIDEO,
        "audios": ReferenceAssetKind.AUDIO,
    }[media_kind]
    try:
        inspection = await media_inspector.inspect(
            kind,
            content,
            filename=filename,
            mime_type=mime_type,
        )
        normalized_mime_type = inspection.mime_type
        stored_filename = filename
        metadata: dict[str, object] = {
            "origin": "aigc",
            "aigc_role": "input",
            "name": filename or f"aigc-{kind.value}",
            **inspection.metadata(),
        }
        if kind == ReferenceAssetKind.VIDEO:
            normalized_video = await video_normalizer.normalize_if_needed(content)
            content = normalized_video.content
            if normalized_video.normalized:
                normalized_mime_type = "video/mp4"
                stored_filename = _normalized_aigc_video_filename(filename)
            metadata.update(
                {
                    "name": stored_filename or filename or "aigc-video",
                    "original_filename": filename or "aigc-video",
                    "source_container": normalized_video.source_format,
                    "video_normalized": normalized_video.normalized,
                }
            )
        asset = asset_storage.upload_asset(
            repository,
            StoredAssetInput(
                type={
                    ReferenceAssetKind.IMAGE: AssetType.UPLOADED_IMAGE,
                    ReferenceAssetKind.VIDEO: AssetType.UPLOADED_VIDEO,
                    ReferenceAssetKind.AUDIO: AssetType.UPLOADED_AUDIO,
                }[kind],
                tool_asset_role=ToolAssetRole.INPUT,
                status=Status.SUCCEEDED,
                mime_type=normalized_mime_type,
                size_bytes=len(content),
                filename=stored_filename,
                metadata=metadata,
            ),
            content=content,
        )
        return asset_storage.with_access_url(asset)
    except VideoNormalizationError as exc:
        raise _error(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            ErrorCode.VALIDATION_ERROR,
            "video could not be normalized to MP4",
        ) from exc
    except ValueError as exc:
        raise _error(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            ErrorCode.VALIDATION_ERROR,
            str(exc),
        ) from exc
    except ConfigurationError as exc:
        raise _error(
            status.HTTP_502_BAD_GATEWAY,
            ErrorCode.EXTERNAL_SERVICE_ERROR,
            f"AIGC {upload_label} upload is unavailable",
        ) from exc
    except Exception as exc:
        raise _error(
            status.HTTP_502_BAD_GATEWAY,
            ErrorCode.EXTERNAL_SERVICE_ERROR,
            f"AIGC {upload_label} upload failed",
        ) from exc


def _validate_aigc_subtitle(
    content: bytes,
    *,
    filename: str | None,
    mime_type: str | None,
) -> None:
    if not content:
        raise ValueError("subtitle file is empty")
    if len(content) > 5 * 1024 * 1024:
        raise ValueError("subtitle file exceeds maximum size")
    if not filename or Path(filename).suffix.lower() != ".srt":
        raise ValueError("subtitle file must use the .srt extension")
    normalized_mime = (mime_type or "").split(";", 1)[0].strip().lower()
    if normalized_mime not in {
        "application/x-subrip",
        "text/plain",
        "text/srt",
    }:
        raise ValueError("subtitle file MIME type is not supported")
    try:
        text = content.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        raise ValueError("subtitle file must be UTF-8 encoded") from exc
    if not re.search(
        r"\d{2}:\d{2}:\d{2},\d{3}\s+-->\s+\d{2}:\d{2}:\d{2},\d{3}",
        text,
    ):
        raise ValueError("subtitle file does not contain a valid SRT timecode")


@router.post(
    "/pipelines/{pipeline_id}/runs",
    response_model=AigcPipelineRunDetail,
    status_code=status.HTTP_202_ACCEPTED,
)
async def create_aigc_run(
    pipeline_id: str,
    payload: AigcPipelineRunCreate,
    idempotency_key: str = Header(
        ...,
        alias="Idempotency-Key",
        min_length=1,
        max_length=255,
    ),
    runtime: AigcPipelineRuntime = Depends(get_aigc_pipeline_runtime),
) -> AigcPipelineRunDetail:
    try:
        return await runtime.submit_run(
            pipeline_id,
            payload,
            idempotency_key=idempotency_key,
        )
    except NotFoundError as exc:
        raise _error(
            status.HTTP_404_NOT_FOUND,
            ErrorCode.NOT_FOUND,
            "AIGC pipeline or asset not found",
        ) from exc
    except (RevisionConflictError, ActiveRunConflictError) as exc:
        raise _error(
            status.HTTP_409_CONFLICT,
            ErrorCode.INVALID_STATE,
            str(exc),
        ) from exc
    except AigcDagValidationError as exc:
        location = exc.node_id or exc.edge_id
        message = f"{exc}: {location}" if location else str(exc)
        raise _error(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            ErrorCode.VALIDATION_ERROR,
            message,
        ) from exc


@router.get(
    "/pipelines/{pipeline_id}/runs",
    response_model=AigcPage[AigcPipelineRun],
)
def list_aigc_runs(
    pipeline_id: str,
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=100),
    repository: Repository = Depends(get_repository),
) -> AigcPage[AigcPipelineRun]:
    try:
        return _page(
            repository.list_aigc_runs(pipeline_id),
            page=page,
            page_size=page_size,
        )
    except NotFoundError as exc:
        raise _error(
            status.HTTP_404_NOT_FOUND,
            ErrorCode.NOT_FOUND,
            "AIGC pipeline not found",
        ) from exc


@router.get("/runs/{run_id}", response_model=AigcPipelineRunDetail)
def get_aigc_run(
    run_id: str,
    repository: Repository = Depends(get_repository),
) -> AigcPipelineRunDetail:
    try:
        return repository.get_aigc_run(run_id)
    except NotFoundError as exc:
        raise _error(
            status.HTTP_404_NOT_FOUND,
            ErrorCode.NOT_FOUND,
            "AIGC run not found",
        ) from exc


@router.get(
    "/pipelines/{pipeline_id}/runs/{run_id}/assets/{asset_id}",
    response_model=Asset,
)
def get_aigc_internal_run_asset(
    pipeline_id: str,
    run_id: str,
    asset_id: str,
    repository: Repository = Depends(get_repository),
    asset_storage: AssetStorageService = Depends(get_asset_storage_service),
) -> Asset:
    try:
        asset = repository.get_aigc_run_asset(pipeline_id, run_id, asset_id)
        if (
            asset.asset_role
            not in {AssetRole.INTERNAL_BASE, AssetRole.INTERNAL_LAYER}
            or asset.status != Status.SUCCEEDED
        ):
            raise NotFoundError(f"AIGC internal run asset not found: {asset_id}")
        access_url = asset_storage.signed_access_url(asset)
        if not access_url:
            raise NotFoundError(f"AIGC internal run asset unavailable: {asset_id}")
        return asset.model_copy(update={"url": access_url}, deep=True)
    except NotFoundError as exc:
        raise _error(
            status.HTTP_404_NOT_FOUND,
            ErrorCode.NOT_FOUND,
            "AIGC internal run asset not found",
        ) from exc


@router.post(
    "/runs/{run_id}/nodes/{node_id}/retry",
    response_model=AigcPipelineRunDetail,
    status_code=status.HTTP_202_ACCEPTED,
)
async def retry_aigc_run_node(
    run_id: str,
    node_id: str,
    idempotency_key: str = Header(
        ...,
        alias="Idempotency-Key",
        min_length=1,
        max_length=255,
    ),
    runtime: AigcPipelineRuntime = Depends(get_aigc_pipeline_runtime),
) -> AigcPipelineRunDetail:
    try:
        return await runtime.retry_node(
            run_id,
            node_id,
            idempotency_key=idempotency_key,
        )
    except NotFoundError as exc:
        raise _error(
            status.HTTP_404_NOT_FOUND,
            ErrorCode.NOT_FOUND,
            "AIGC run or node not found",
        ) from exc
    except ActiveRunConflictError as exc:
        raise _error(
            status.HTTP_409_CONFLICT,
            ErrorCode.INVALID_STATE,
            str(exc),
        ) from exc
    except (AigcDagValidationError, ValueError) as exc:
        raise _error(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            ErrorCode.VALIDATION_ERROR,
            str(exc),
        ) from exc


@router.post(
    "/runs/{run_id}/cancel",
    response_model=AigcPipelineRunDetail,
)
async def cancel_aigc_run(
    run_id: str,
    runtime: AigcPipelineRuntime = Depends(get_aigc_pipeline_runtime),
) -> AigcPipelineRunDetail:
    try:
        return await runtime.cancel_run(run_id)
    except NotFoundError as exc:
        raise _error(
            status.HTTP_404_NOT_FOUND,
            ErrorCode.NOT_FOUND,
            "AIGC run not found",
        ) from exc


def _page(items: list, *, page: int, page_size: int) -> AigcPage:
    start = (page - 1) * page_size
    return AigcPage(
        items=items[start : start + page_size],
        page=page,
        page_size=page_size,
        total=len(items),
    )


def _normalized_aigc_video_filename(filename: str | None) -> str:
    if not filename:
        return "aigc-video.mp4"
    stem = Path(filename).stem.strip()
    return f"{stem or 'aigc-video'}.mp4"


def _error(status_code: int, code: ErrorCode, message: str) -> HTTPException:
    return HTTPException(
        status_code=status_code,
        detail={"code": code.value, "message": message},
    )


def _aigc_validation_error(exc: AigcDagValidationError) -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
        detail={
            "code": ErrorCode.VALIDATION_ERROR.value,
            "message": str(exc),
            "validation_code": exc.code,
            "node_id": exc.node_id,
            "edge_id": exc.edge_id,
        },
    )
