from __future__ import annotations

from collections.abc import Callable
from functools import lru_cache
from weakref import WeakKeyDictionary

from fastapi import Depends, HTTPException, Request, status

from backend.app.core.config import Settings, get_settings
from backend.app.db import init_database
from backend.app.repositories import MySQLRepository, Repository
from backend.app.schemas.auth import UserRole
from backend.app.services.aigc_executor import AigcPipelineRuntime
from backend.app.services.aigc_gateway import AigcModelGateway
from backend.app.services.seed3d import Seed3DClient
from backend.app.services.aigc_pipeline import AigcPipelineService
from backend.app.services.aigc_pipeline_thumbnail import (
    AigcPipelineThumbnailService,
)
from backend.app.services.assets import AssetStorageService, get_asset_storage_service
from backend.app.services.auth import AuthService, SessionPrincipal
from backend.app.services.background import BackgroundTaskRunner
from backend.app.services.composer import VideoComposer, get_video_composer
from backend.app.services.generation import (
    ModelArkGenerationService,
    get_generation_service,
)
from backend.app.services.media_inspector import MediaInspector, get_media_inspector
from backend.app.services.mediakit import (
    AsrSubtitleClient,
)
from backend.app.services.mediakit import (
    get_asr_subtitle_client as create_asr_subtitle_client,
)
from backend.app.services.mediakit_face_blur import FaceBlurVideoClient
from backend.app.services.mediakit_multitrack import MediaKitMultiTrackClient
from backend.app.services.mediakit_video_enhancement import (
    MediaKitVideoEnhancementClient,
)
from backend.app.services.mediakit_video_ocr import MediaKitVideoOcrClient
from backend.app.services.video_normalizer import VideoNormalizer, get_video_normalizer
from backend.app.services.video_subtitle_grounding import (
    VideoSubtitleGroundingService,
)
from backend.app.services.workflow import WorkflowService
from backend.app.services.volc_audio import VolcAudioClient

_aigc_runtimes: WeakKeyDictionary[object, AigcPipelineRuntime] = WeakKeyDictionary()
_auth_services: WeakKeyDictionary[object, AuthService] = WeakKeyDictionary()
_subtitle_services: WeakKeyDictionary[object, object] = WeakKeyDictionary()


@lru_cache
def get_repository() -> Repository:
    init_database()
    return MySQLRepository()


def get_auth_service(
    repository: Repository = Depends(get_repository),
    settings: Settings = Depends(get_settings),
) -> AuthService:
    service = _auth_services.get(repository)
    if service is None:
        service = AuthService(repository, settings)
        _auth_services[repository] = service
    return service


def get_optional_current_principal(
    request: Request,
    auth_service: AuthService = Depends(get_auth_service),
) -> SessionPrincipal | None:
    token = request.cookies.get("ad_session")
    return auth_service.authenticate(token)


def require_authenticated(
    principal: SessionPrincipal | None = Depends(get_optional_current_principal),
) -> SessionPrincipal:
    if principal is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail={
                "code": "authentication_required",
                "message": "Authentication is required.",
            },
            headers={"X-Auth-Clear-Cookie": "1"},
        )
    return principal


def require_business_access(
    request: Request,
    principal: SessionPrincipal = Depends(require_authenticated),
) -> SessionPrincipal:
    if principal.user.must_change_password:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={
                "code": "password_change_required",
                "message": "Password change is required.",
            },
        )
    # Lazy included routers keep the fully prefixed template in this context.
    resolved_route = request.scope.get("fastapi", {}).get(
        "effective_route_context", request.scope.get("route"),
    )
    read_only_manifest = (
        request.method == "POST"
        and getattr(resolved_route, "path", None)
        == "/api/aigc/pipelines/{pipeline_id}/model3d-previews"
    )
    if (
        request.method not in {"GET", "HEAD", "OPTIONS"} and not read_only_manifest
    ) and principal.user.role not in {
        UserRole.ADMIN,
        UserRole.CREATOR,
    }:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={
                "code": "permission_denied",
                "message": "You do not have permission to perform this action.",
            },
        )
    return principal


def require_creator(
    principal: SessionPrincipal = Depends(require_business_access),
) -> SessionPrincipal:
    if principal.user.role not in {UserRole.ADMIN, UserRole.CREATOR}:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={
                "code": "permission_denied",
                "message": "You do not have permission to perform this action.",
            },
        )
    return principal


def require_admin(
    principal: SessionPrincipal = Depends(require_authenticated),
) -> SessionPrincipal:
    if principal.user.must_change_password:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={
                "code": "password_change_required",
                "message": "Password change is required.",
            },
        )
    if principal.user.role != UserRole.ADMIN:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={
                "code": "permission_denied",
                "message": "Administrator permission is required.",
            },
        )
    return principal


def get_workflow_service(
    repository: Repository = Depends(get_repository),
    asset_storage: AssetStorageService = Depends(get_asset_storage_service),
) -> WorkflowService:
    return WorkflowService(repository, asset_storage)


def get_aigc_pipeline_service(
    repository: Repository = Depends(get_repository),
) -> AigcPipelineService:
    return AigcPipelineService(repository)


def get_aigc_pipeline_thumbnail_service(
    repository: Repository = Depends(get_repository),
    asset_storage: AssetStorageService = Depends(get_asset_storage_service),
) -> AigcPipelineThumbnailService:
    return AigcPipelineThumbnailService(repository, asset_storage)


def get_modelark_generation_service() -> ModelArkGenerationService:
    return get_generation_service()


def get_media_inspector_service() -> MediaInspector:
    return get_media_inspector()


def get_video_enhancement_client_factory() -> Callable[
    [], MediaKitVideoEnhancementClient
]:
    return MediaKitVideoEnhancementClient


def get_face_blur_video_client_factory() -> Callable[[], FaceBlurVideoClient]:
    return FaceBlurVideoClient


def get_video_ocr_client_factory() -> Callable[[], MediaKitVideoOcrClient]:
    return MediaKitVideoOcrClient


def get_multitrack_client_factory() -> Callable[[], MediaKitMultiTrackClient]:
    return MediaKitMultiTrackClient


def get_aigc_pipeline_runtime(
    repository: Repository = Depends(get_repository),
    asset_storage: AssetStorageService = Depends(get_asset_storage_service),
    generation: ModelArkGenerationService = Depends(get_modelark_generation_service),
    media_inspector: MediaInspector = Depends(get_media_inspector_service),
    video_enhancement_client_factory: Callable[
        [], MediaKitVideoEnhancementClient
    ] = Depends(get_video_enhancement_client_factory),
    face_blur_client_factory: Callable[[], FaceBlurVideoClient] = Depends(
        get_face_blur_video_client_factory
    ),
    video_ocr_client_factory: Callable[[], MediaKitVideoOcrClient] = Depends(
        get_video_ocr_client_factory
    ),
    multitrack_client_factory: Callable[[], MediaKitMultiTrackClient] = Depends(
        get_multitrack_client_factory
    ),
    settings: Settings = Depends(get_settings),
) -> AigcPipelineRuntime:
    runtime = _aigc_runtimes.get(repository)
    if runtime is None:
        runtime = AigcPipelineRuntime(
            repository,
            AigcModelGateway(
                repository,
                generation,
                asset_storage,
                media_inspector=media_inspector,
                audio_client_factory=lambda: VolcAudioClient(settings),
                seed3d_client_factory=lambda: Seed3DClient(
                    settings,
                    client=getattr(generation.adapter, "_async_http_client", None),
                ),
                video_timeout_seconds=settings.aigc_video_timeout_seconds,
                video_enhancement_client_factory=(video_enhancement_client_factory),
                video_enhancement_poll_interval_seconds=(
                    settings.mediakit_video_enhancement_poll_interval_seconds
                ),
                video_enhancement_timeout_seconds=(
                    settings.mediakit_video_enhancement_timeout_seconds
                ),
                face_blur_client_factory=face_blur_client_factory,
                face_blur_poll_interval_seconds=(
                    settings.mediakit_face_blur_poll_interval_seconds
                ),
                face_blur_timeout_seconds=(settings.mediakit_face_blur_timeout_seconds),
                video_ocr_client_factory=video_ocr_client_factory,
                video_ocr_poll_interval_seconds=(
                    settings.mediakit_video_ocr_poll_interval_seconds
                ),
                video_ocr_timeout_seconds=(settings.mediakit_video_ocr_timeout_seconds),
                multitrack_client_factory=multitrack_client_factory,
                multitrack_poll_interval_seconds=(
                    settings.mediakit_multitrack_poll_interval_seconds
                ),
                multitrack_timeout_seconds=(
                    settings.mediakit_multitrack_timeout_seconds
                ),
            ),
            video_concurrency=settings.aigc_video_concurrency,
            seed3d_concurrency=settings.aigc_seed3d_concurrency,
            video_enhancement_concurrency=(settings.aigc_video_enhancement_concurrency),
            video_face_blur_concurrency=(settings.aigc_video_face_blur_concurrency),
            video_subtitle_extraction_concurrency=(
                settings.aigc_video_subtitle_extraction_concurrency
            ),
            multitrack_concurrency=settings.aigc_multitrack_concurrency,
        )
        _aigc_runtimes[repository] = runtime
    return runtime


def discard_aigc_pipeline_runtime(repository: Repository) -> None:
    _aigc_runtimes.pop(repository, None)


def get_composer_service() -> VideoComposer:
    return get_video_composer()


def get_video_normalizer_service() -> VideoNormalizer:
    return get_video_normalizer()


def get_video_subtitle_grounding_service(
    settings: Settings = Depends(get_settings),
) -> VideoSubtitleGroundingService:
    return VideoSubtitleGroundingService(settings=settings)


def get_asr_subtitle_client() -> AsrSubtitleClient:
    return create_asr_subtitle_client()


def get_background_task_runner() -> BackgroundTaskRunner:
    return BackgroundTaskRunner()


async def get_subtitle_translation_service(
    repository: Repository = Depends(get_repository),
    asset_storage: AssetStorageService = Depends(get_asset_storage_service),
    runner: BackgroundTaskRunner = Depends(get_background_task_runner),
    principal=Depends(require_business_access),
):
    service = initialize_subtitle_translation_service(repository, asset_storage, runner)
    if principal.user.role != UserRole.VIEWER and not getattr(service, "_recovered", False):
        service.recover()
        service._recovered = True
    return service


def initialize_subtitle_translation_service(repository, asset_storage, runner):
    from backend.app.services.subtitle_translation import SubtitleTranslationService

    service = _subtitle_services.get(repository)
    if service is None:
        service = SubtitleTranslationService(repository, asset_storage, runner=runner)
        _subtitle_services[repository] = service
    return service


def discard_subtitle_translation_service(repository):
    return _subtitle_services.pop(repository, None)
