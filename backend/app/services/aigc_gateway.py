from __future__ import annotations

import asyncio
from copy import deepcopy
import hashlib
import io
import json
import logging
import math
import re
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from time import perf_counter
from typing import Literal, TypeVar
from urllib.parse import urlsplit
from uuid import uuid4

from PIL import Image, ImageChops, UnidentifiedImageError
from pydantic import Field, field_validator, model_validator

from backend.app.core.logging import log_context, log_event
from backend.app.repositories import NotFoundError, Repository
from backend.app.schemas import (
    AIGC_DEFAULT_IMAGE_MODEL,
    AIGC_DEFAULT_TEXT_MODEL,
    AigcGeneratedMediaNamingRequest,
    AigcGeneratedMediaNamingResult,
    AigcGeneratedMediaNamingStatus,
    AigcGeneratedMediaVisualInput,
    AigcAssetDirection,
    AigcEditedLayer,
    AigcImageLayer,
    AigcLayer,
    AigcLayerSet,
    AigcPipelineTaskAssetReference,
    AigcPipelineTaskAttempt,
    AigcResultAsset,
    AigcResultKind,
    AigcTaskError,
    AigcTaskMetrics,
    AigcTaskResult,
    AigcTaskType,
    Asset,
    AssetCreate,
    AssetRole,
    AssetType,
    ImageGenerationOperation,
    ImageGenerationSize,
    ImageLayerDecompositionSize,
    ImageOutputFormat,
    MultiTrackEditConfig,
    Stage,
    Status,
    ToolAssetRole,
    ReferenceAssetKind,
    VideoEnhancementConfig,
    VideoFaceBlurConfig,
    VideoSubtitleExtractionConfig,
    validate_multi_track_edit_config,
)
from backend.app.schemas.aigc import (
    AIGC_SEEDREAM_55_MODEL,
    AIGC_SEEDREAM_FLASH_MODEL,
    AIGC_SEEDREAM_PRO_MODEL,
)
from backend.app.schemas.common import SchemaModel
from backend.app.schemas.image_dimensions import (
    SeedreamImageSize,
    is_seedream_image_preset_size,
    parse_seedream_custom_image_size,
)
from backend.app.schemas.seedance import (
    SEEDANCE_DEFAULT_ASPECT_RATIO,
    SEEDANCE_DEFAULT_DURATION_SECONDS,
    SEEDANCE_DEFAULT_GENERATE_AUDIO,
    SEEDANCE_DEFAULT_MODEL,
    SEEDANCE_DEFAULT_TASK_TYPE,
    SeedanceAspectRatio,
    SeedanceGenerationMode,
    SeedanceModel,
    SeedanceResolution,
    SeedanceTaskType,
    seedance_supports_audio_only_reference,
    validate_seedance_duration,
    validate_seedance_reference_counts,
    validate_seedance_resolution,
)
from backend.app.services.assets import (
    AigcGeneratedAudioAssetInput,
    AigcMultiTrackAssetInput,
    AigcVideoFaceBlurAssetInput,
    AigcVideoEnhancementAssetInput,
    AigcVideoSubtitleAssetInput,
    AssetStorageService,
    DownloadedAsset,
    GeneratedImageValidationError,
    StoredAssetInput,
)
from backend.app.services.aigc_asset_naming import (
    AigcAssetNamingContext,
    aigc_output_name_metadata,
)
from backend.app.services.mediakit_face_blur import (
    FaceBlurTaskStatus,
    FaceBlurVideoClient,
    FaceBlurVideoTask,
    MediaKitFaceBlurError,
)
from backend.app.services.mediakit_video_enhancement import (
    MediaKitVideoEnhancementClient,
    MediaKitVideoEnhancementError,
)
from backend.app.services.generation import ModelArkGenerationService
from backend.app.services.image_layers import (
    ImageLayerCompositionService,
    MAX_LAYER_IMAGE_BYTES,
    MAX_LAYER_IMAGE_PIXELS,
    MIN_LAYER_IMAGE_PIXELS,
    normalize_layer_image_content,
)
from backend.app.services.media_inspector import (
    MediaInspection,
    MediaInspectionError,
    MediaInspector,
    validate_seedance_media_inputs,
)
from backend.app.services.modelark import (
    DecomposedImageLayer,
    LayerDecompositionResult,
    ModelArkProviderError,
    ModelArkTextParseError,
    SeedanceVideoGenerationRequest,
)
from backend.app.services.mediakit_multitrack import (
    MediaKitMultiTrackClient,
    MediaKitMultiTrackError,
)
from backend.app.services.mediakit_video_ocr import (
    MediaKitVideoOcrClient,
    MediaKitVideoOcrError,
)
from backend.app.services.subtitles import segments_to_srt
from backend.app.services.seed3d import Seed3DClient, Seed3DError, validate_reference_metadata
from backend.app.schemas.seed3d import SEED3D_CONTRACT_VERSION, SEED3D_DEFAULT_MODE, SEED3D_MESH_PORT
from backend.app.services.model3d_assets import Model3DAssetError
from backend.app.services.volc_audio import (
    REFERENCE_MAX_BYTES,
    VolcAudioClient,
    VolcAudioConfig,
    VolcAudioError,
    VolcAudioReference,
    VolcAudioRequest,
    audio_event,
)

AIGC_AUDIO_EXECUTOR_VERSION = "aigc-audio-v1"
AIGC_LLM_EXECUTOR_VERSION = "aigc-llm-v1"
AIGC_IMAGE_EXECUTOR_VERSION = "aigc-image-v3"
AIGC_ENABLED_IMAGE_MODELS = frozenset(
    {AIGC_SEEDREAM_PRO_MODEL, AIGC_SEEDREAM_FLASH_MODEL, AIGC_SEEDREAM_55_MODEL}
)
AIGC_VIDEO_EXECUTOR_VERSION = "aigc-video-v3"
AIGC_VIDEO_ENHANCEMENT_EXECUTOR_VERSION = "aigc-video-enhancement-v1"
AIGC_VIDEO_FACE_BLUR_EXECUTOR_VERSION = "aigc-video-face-blur-v1"
AIGC_VIDEO_SUBTITLE_EXTRACTION_EXECUTOR_VERSION = "aigc-video-subtitle-v1"
AIGC_MULTITRACK_EXECUTOR_VERSION = "aigc-multitrack-v1"
AIGC_LAYER_EXECUTOR_VERSION = "aigc-layer-v1"
AIGC_LLM_TIMEOUT_SECONDS = 120
AIGC_IMAGE_TIMEOUT_SECONDS = 300
AIGC_VIDEO_TIMEOUT_SECONDS = 1800
AIGC_GENERATED_MEDIA_NAMING_TIMEOUT_SECONDS = 30
VIDEO_ENHANCEMENT_MIN_SHORT_EDGE = 360
VIDEO_ENHANCEMENT_MAX_SHORT_EDGE = 1440
VIDEO_ENHANCEMENT_MIN_LONG_EDGE = 360
VIDEO_ENHANCEMENT_MAX_LONG_EDGE = 2560
VIDEO_FACE_BLUR_MAX_DURATION_SECONDS = 600
VIDEO_FACE_BLUR_MIN_FPS = 25
VIDEO_FACE_BLUR_MAX_FPS = 60
VIDEO_FACE_BLUR_MAX_LONG_EDGE = 4096
VIDEO_FACE_BLUR_MAX_SHORT_EDGE = 2160
VIDEO_OCR_MAX_DURATION_SECONDS = 600
VIDEO_OCR_MIN_SHORT_EDGE = 240
VIDEO_OCR_MAX_LONG_EDGE = 4096
VIDEO_OCR_MAX_SHORT_EDGE = 2160

logger = logging.getLogger(__name__)
GeneratedResultT = TypeVar("GeneratedResultT")




class AigcLlmExecutionParams(SchemaModel):
    model: str = AIGC_DEFAULT_TEXT_MODEL
    prompt: str = Field(..., min_length=1, max_length=20000)
    system_prompt: str = Field(default="", max_length=12000)
    temperature: float = Field(default=0.7, ge=0, le=2)
    input_image_asset_id: str | None = Field(default=None, min_length=1)

    @field_validator("input_image_asset_id")
    @classmethod
    def strip_input_image_asset_id(cls, value: str | None) -> str | None:
        return value.strip() if value is not None else None


class AigcImageExecutionParams(SchemaModel):
    model: str = AIGC_DEFAULT_IMAGE_MODEL
    prompt: str = Field(..., min_length=1, max_length=20000)
    aspect_ratio: str = Field(default="1:1", pattern=r"^(1:1|16:9|9:16|4:3|3:4)$")
    size: SeedreamImageSize = "2K"
    format: ImageOutputFormat = ImageOutputFormat.PNG
    reference_asset_ids: list[str] = Field(default_factory=list, max_length=10)
    source_asset_id: str | None = None
    operation: Literal["text_to_image", "image_to_image"] = "image_to_image"
    generation_mode: Literal["basic", "rgba"] = "basic"
    background: Literal["opaque", "transparent"] | None = None

    @field_validator("reference_asset_ids")
    @classmethod
    def validate_reference_asset_ids(cls, value: list[str]) -> list[str]:
        normalized = [asset_id.strip() for asset_id in value]
        if any(not asset_id for asset_id in normalized):
            raise ValueError("reference asset IDs must not be blank")
        return normalized

    @field_validator("source_asset_id")
    @classmethod
    def strip_source_asset_id(cls, value: str | None) -> str | None:
        if value is None:
            return None
        stripped = value.strip()
        if not stripped:
            raise ValueError("source_asset_id must not be blank")
        return stripped

    @model_validator(mode="after")
    def normalize_legacy_source_asset_id(self) -> "AigcImageExecutionParams":
        if self.generation_mode == "rgba":
            if self.model != AIGC_SEEDREAM_55_MODEL:
                raise ValueError("RGBA generation requires Seedream 5.5")
            self.format = ImageOutputFormat.PNG
        effective_background = (
            "transparent" if self.generation_mode == "rgba"
            else "opaque" if self.model == AIGC_SEEDREAM_55_MODEL
            else None
        )
        if self.background is not None and self.background != effective_background:
            raise ValueError("background does not match model and generation mode")
        self.background = effective_background
        if self.source_asset_id is None:
            return self
        if self.reference_asset_ids:
            raise ValueError(
                "source_asset_id cannot be combined with reference_asset_ids"
            )
        self.reference_asset_ids = [self.source_asset_id]
        return self


class AigcImageEditExecutionParams(SchemaModel):
    model: str = AIGC_DEFAULT_IMAGE_MODEL
    operation: Literal["image_edit"]
    prompt: str = Field(..., min_length=1, max_length=20000)
    aspect_ratio: str = Field(default="1:1", pattern=r"^(1:1|16:9|9:16|4:3|3:4)$")
    size: ImageGenerationSize = ImageGenerationSize.TWO_K
    format: ImageOutputFormat = ImageOutputFormat.PNG
    edit_image_asset_id: str | None = None
    edit_layer: AigcImageLayer | None = None

    @field_validator("edit_image_asset_id")
    @classmethod
    def strip_edit_image_asset_id(cls, value: str | None) -> str | None:
        if value is None:
            return None
        stripped = value.strip()
        if not stripped:
            raise ValueError("edit_image_asset_id must not be blank")
        return stripped

    @model_validator(mode="after")
    def validate_edit_target(self) -> "AigcImageEditExecutionParams":
        if (self.edit_image_asset_id is None) == (self.edit_layer is None):
            raise ValueError(
                "image_edit requires exactly one of edit_image_asset_id or edit_layer"
            )
        return self


class AigcLayerDecompositionExecutionParams(SchemaModel):
    model: str = AIGC_DEFAULT_IMAGE_MODEL
    operation: Literal["layer_decomposition"]
    # Old attempts froze the unified image config with this unused field.
    generation_mode: Literal["basic"] = "basic"
    prompt: str = Field(default="", max_length=20000)
    size: ImageLayerDecompositionSize = ImageLayerDecompositionSize.AUTO
    format: ImageOutputFormat = ImageOutputFormat.PNG
    source_asset_id: str = Field(..., min_length=1)
    aspect_ratio: str = "1:1"

    @field_validator("source_asset_id")
    @classmethod
    def strip_source_asset_id(cls, value: str) -> str:
        stripped = value.strip()
        if not stripped:
            raise ValueError("source_asset_id must not be blank")
        return stripped


class AigcLayerCompositeExecutionParams(SchemaModel):
    input_layer_set: AigcLayerSet
    replacement: AigcEditedLayer | None = None


class AigcVideoExecutionParams(SchemaModel):
    model: SeedanceModel = SEEDANCE_DEFAULT_MODEL
    generation_mode: SeedanceGenerationMode
    task_type: SeedanceTaskType = SEEDANCE_DEFAULT_TASK_TYPE
    prompt: str = Field(default="", max_length=12000)
    first_frame_asset_id: str | None = None
    last_frame_asset_id: str | None = None
    reference_image_asset_ids: list[str] = Field(default_factory=list, max_length=30)
    reference_video_asset_ids: list[str] = Field(default_factory=list, max_length=10)
    reference_audio_asset_ids: list[str] = Field(default_factory=list, max_length=10)
    duration_seconds: int = Field(
        default=SEEDANCE_DEFAULT_DURATION_SECONDS,
        strict=True,
    )
    resolution: SeedanceResolution
    aspect_ratio: SeedanceAspectRatio = SEEDANCE_DEFAULT_ASPECT_RATIO
    generate_audio: bool = Field(
        default=SEEDANCE_DEFAULT_GENERATE_AUDIO,
        strict=True,
    )

    @field_validator(
        "first_frame_asset_id",
        "last_frame_asset_id",
        mode="before",
    )
    @classmethod
    def normalize_optional_asset_id(cls, value: object) -> object:
        if not isinstance(value, str):
            return value
        stripped = value.strip()
        return stripped or None

    @field_validator(
        "reference_image_asset_ids",
        "reference_video_asset_ids",
        "reference_audio_asset_ids",
    )
    @classmethod
    def validate_asset_ids(cls, values: list[str]) -> list[str]:
        normalized = [value.strip() for value in values]
        if any(not value for value in normalized):
            raise ValueError("reference asset IDs must not be blank")
        return normalized

    @model_validator(mode="after")
    def validate_model_capabilities(self) -> "AigcVideoExecutionParams":
        validate_seedance_resolution(self.model, self.resolution)
        validate_seedance_duration(
            self.model,
            -1 if self.task_type in {"edit", "extend"} else self.duration_seconds,
        )
        validate_seedance_reference_counts(
            self.model,
            reference_image_count=len(self.reference_image_asset_ids),
            reference_video_count=len(self.reference_video_asset_ids),
            reference_audio_count=len(self.reference_audio_asset_ids),
        )
        if (
            self.reference_audio_asset_ids
            and not (self.reference_image_asset_ids or self.reference_video_asset_ids)
            and not seedance_supports_audio_only_reference(self.model)
        ):
            raise ValueError(f"{self.model} does not support audio-only input")
        return self


class AigcVideoEnhancementExecutionParams(VideoEnhancementConfig):
    input_asset_id: str = Field(..., min_length=1)

    @field_validator("input_asset_id")
    @classmethod
    def strip_input_asset_id(cls, value: str) -> str:
        stripped = value.strip()
        if not stripped:
            raise ValueError("input_asset_id must not be blank")
        return stripped


class AigcVideoFaceBlurExecutionParams(VideoFaceBlurConfig):
    input_asset_id: str = Field(..., min_length=1)

    @field_validator("input_asset_id")
    @classmethod
    def strip_input_asset_id(cls, value: str) -> str:
        stripped = value.strip()
        if not stripped:
            raise ValueError("input_asset_id must not be blank")
        return stripped


class AigcVideoSubtitleExecutionParams(VideoSubtitleExtractionConfig):
    input_asset_id: str = Field(..., min_length=1)

    @field_validator("input_asset_id")
    @classmethod
    def strip_input_asset_id(cls, value: str) -> str:
        stripped = value.strip()
        if not stripped:
            raise ValueError("input_asset_id must not be blank")
        return stripped


@dataclass(frozen=True)
class AigcGatewayExecution:
    result: AigcTaskResult
    metrics: AigcTaskMetrics
    executor_version: str
    provider_output_url: str | None = None
    provider_task_id: str | None = None
    provider_request_id: str | None = None


class AigcGatewayError(RuntimeError):
    def __init__(self, error: AigcTaskError, *, retryable: bool = False) -> None:
        super().__init__(error.message)
        self.error = error
        self.retryable = retryable


class AigcModelGateway:
    def __init__(
        self,
        repository: Repository,
        generation: ModelArkGenerationService,
        asset_storage: AssetStorageService,
        *,
        media_inspector: MediaInspector | None = None,
        audio_client_factory: Callable[[], VolcAudioClient] | None = None,
        seed3d_client_factory: Callable[[], Seed3DClient] | None = None,
        video_timeout_seconds: float = AIGC_VIDEO_TIMEOUT_SECONDS,
        naming_timeout_seconds: float = (
            AIGC_GENERATED_MEDIA_NAMING_TIMEOUT_SECONDS
        ),
        video_enhancement_client_factory: (
            Callable[[], MediaKitVideoEnhancementClient] | None
        ) = None,
        video_enhancement_poll_interval_seconds: float = 3,
        video_enhancement_timeout_seconds: float = AIGC_VIDEO_TIMEOUT_SECONDS,
        face_blur_client_factory: (
            Callable[[], FaceBlurVideoClient] | None
        ) = None,
        face_blur_poll_interval_seconds: float = 3,
        face_blur_timeout_seconds: float = AIGC_VIDEO_TIMEOUT_SECONDS,
        video_ocr_client_factory: (
            Callable[[], MediaKitVideoOcrClient] | None
        ) = None,
        video_ocr_poll_interval_seconds: float = 3,
        video_ocr_timeout_seconds: float = AIGC_VIDEO_TIMEOUT_SECONDS,
        multitrack_client_factory: (
            Callable[[], MediaKitMultiTrackClient] | None
        ) = None,
        multitrack_poll_interval_seconds: float = 3,
        multitrack_timeout_seconds: float = AIGC_VIDEO_TIMEOUT_SECONDS,
    ) -> None:
        self.repository = repository
        self.generation = generation
        self.asset_storage = asset_storage
        self.media_inspector = media_inspector
        self.audio_client_factory = audio_client_factory or VolcAudioClient
        self.seed3d_client_factory = seed3d_client_factory or Seed3DClient
        if video_timeout_seconds <= 0:
            raise ValueError("video_timeout_seconds must be positive")
        self.video_timeout_seconds = video_timeout_seconds
        if naming_timeout_seconds <= 0:
            raise ValueError("naming_timeout_seconds must be positive")
        self.naming_timeout_seconds = naming_timeout_seconds
        if video_enhancement_poll_interval_seconds <= 0:
            raise ValueError(
                "video_enhancement_poll_interval_seconds must be positive"
            )
        if video_enhancement_timeout_seconds <= 0:
            raise ValueError("video_enhancement_timeout_seconds must be positive")
        self.video_enhancement_client_factory = (
            video_enhancement_client_factory or MediaKitVideoEnhancementClient
        )
        self.video_enhancement_poll_interval_seconds = (
            video_enhancement_poll_interval_seconds
        )
        self.video_enhancement_timeout_seconds = video_enhancement_timeout_seconds
        if face_blur_poll_interval_seconds <= 0:
            raise ValueError("face_blur_poll_interval_seconds must be positive")
        if face_blur_timeout_seconds <= 0:
            raise ValueError("face_blur_timeout_seconds must be positive")
        self.face_blur_client_factory = (
            face_blur_client_factory or FaceBlurVideoClient
        )
        self.face_blur_poll_interval_seconds = face_blur_poll_interval_seconds
        self.face_blur_timeout_seconds = face_blur_timeout_seconds
        if video_ocr_poll_interval_seconds <= 0:
            raise ValueError("video_ocr_poll_interval_seconds must be positive")
        if video_ocr_timeout_seconds <= 0:
            raise ValueError("video_ocr_timeout_seconds must be positive")
        self.video_ocr_client_factory = (
            video_ocr_client_factory or MediaKitVideoOcrClient
        )
        self.video_ocr_poll_interval_seconds = video_ocr_poll_interval_seconds
        self.video_ocr_timeout_seconds = video_ocr_timeout_seconds
        if multitrack_poll_interval_seconds <= 0:
            raise ValueError("multitrack_poll_interval_seconds must be positive")
        if multitrack_timeout_seconds <= 0:
            raise ValueError("multitrack_timeout_seconds must be positive")
        self.multitrack_client_factory = (
            multitrack_client_factory or MediaKitMultiTrackClient
        )
        self.multitrack_poll_interval_seconds = multitrack_poll_interval_seconds
        self.multitrack_timeout_seconds = multitrack_timeout_seconds

    async def _generate_with_naming(
        self,
        generation: Awaitable[GeneratedResultT],
        naming_request: AigcGeneratedMediaNamingRequest,
    ) -> tuple[GeneratedResultT, AigcGeneratedMediaNamingResult]:
        generation_task = asyncio.ensure_future(generation)
        naming_task = asyncio.create_task(
            self._resolve_generated_media_name(naming_request)
        )
        try:
            generated = await generation_task
        except BaseException:
            naming_task.cancel()
            await asyncio.gather(naming_task, return_exceptions=True)
            raise
        naming = await naming_task
        return generated, naming

    async def _resolve_generated_media_name(
        self,
        request: AigcGeneratedMediaNamingRequest,
    ) -> AigcGeneratedMediaNamingResult:
        try:
            async with asyncio.timeout(self.naming_timeout_seconds):
                generated = await self.generation.generate_aigc_media_name(request)
            return AigcGeneratedMediaNamingResult(
                status=AigcGeneratedMediaNamingStatus.SUCCEEDED,
                name=generated.name,
            )
        except TimeoutError:
            status = AigcGeneratedMediaNamingStatus.TIMEOUT
        except ModelArkTextParseError:
            status = AigcGeneratedMediaNamingStatus.INVALID_RESPONSE
        except ModelArkProviderError:
            status = AigcGeneratedMediaNamingStatus.PROVIDER_ERROR
        except asyncio.CancelledError:
            raise
        except Exception:
            status = AigcGeneratedMediaNamingStatus.PROVIDER_ERROR
        logger.warning(
            "AIGC generated media naming did not succeed",
            extra={"naming_status": status.value},
        )
        return AigcGeneratedMediaNamingResult(status=status)

    def _asset_naming_context(
        self,
        task: AigcPipelineTaskAttempt,
        *,
        output_ordinal: int = 0,
    ) -> AigcAssetNamingContext:
        pipeline = self.repository.get_aigc_pipeline(task.pipeline_id)
        run = self.repository.get_aigc_run(task.run_id).run
        if run.pipeline_id != task.pipeline_id:
            raise ValueError("AIGC task run does not belong to its pipeline")
        return AigcAssetNamingContext(
            pipeline_name=pipeline.name,
            definition_snapshot=run.definition_snapshot.model_dump(
                mode="json",
                by_alias=True,
            ),
            node_id=task.node_id,
            output_ordinal=output_ordinal,
        )

    async def execute(
        self,
        task: AigcPipelineTaskAttempt,
    ) -> AigcGatewayExecution:
        started = perf_counter()
        context = {
            "pipeline_id": task.pipeline_id,
            "run_id": task.run_id,
            "node_id": task.node_id,
            "task_id": task.task_id,
            "task_type": task.type.value,
            "provider": (
                "volc_audio"
                if task.type == AigcTaskType.AUDIO_GENERATION
                else "mediakit"
                if task.type
                in {
                    AigcTaskType.VIDEO_ENHANCEMENT,
                    AigcTaskType.VIDEO_FACE_BLUR,
                    AigcTaskType.VIDEO_SUBTITLE_EXTRACTION,
                    AigcTaskType.MULTI_TRACK_EDIT,
                }
                else "modelark"
            ),
        }
        log_event(
            logger,
            "aigc.provider_call",
            outcome="started",
            phase="dispatch",
            **context,
        )
        provider_output_url = None
        provider_task_id = None
        provider_request_id = None
        try:
            if task.type == AigcTaskType.LLM:
                async with asyncio.timeout(AIGC_LLM_TIMEOUT_SECONDS):
                    result = await self._execute_llm(task)
                executor_version = AIGC_LLM_EXECUTOR_VERSION
            elif task.type in {
                AigcTaskType.TEXT_TO_IMAGE,
                AigcTaskType.IMAGE_TO_IMAGE,
            }:
                async with asyncio.timeout(AIGC_IMAGE_TIMEOUT_SECONDS):
                    with log_context(**context):
                        result = await self._execute_image(task)
                executor_version = AIGC_IMAGE_EXECUTOR_VERSION
            elif task.type == AigcTaskType.IMAGE_EDIT:
                async with asyncio.timeout(AIGC_IMAGE_TIMEOUT_SECONDS):
                    result = await self._execute_image_edit(task)
                executor_version = AIGC_IMAGE_EXECUTOR_VERSION
            elif task.type == AigcTaskType.LAYER_DECOMPOSITION:
                async with asyncio.timeout(AIGC_IMAGE_TIMEOUT_SECONDS):
                    result = await self._execute_layer_decomposition(task)
                executor_version = AIGC_IMAGE_EXECUTOR_VERSION
            elif task.type == AigcTaskType.LAYER_COMPOSITE:
                async with asyncio.timeout(AIGC_IMAGE_TIMEOUT_SECONDS):
                    result = await self._execute_layer_composite(task)
                executor_version = AIGC_LAYER_EXECUTOR_VERSION
            elif task.type == AigcTaskType.VIDEO_GENERATION:
                async with asyncio.timeout(self.video_timeout_seconds):
                    with log_context(**context):
                        result = await self._execute_video(task)
                executor_version = AIGC_VIDEO_EXECUTOR_VERSION
            elif task.type == AigcTaskType.MODEL3D_GENERATION:
                result = await self._execute_seed3d(task)
                executor_version = SEED3D_CONTRACT_VERSION
            elif task.type == AigcTaskType.AUDIO_GENERATION:
                with log_context(**context, attempt_id=str(task.attempt)):
                    result = await self._execute_audio(task)
                executor_version = AIGC_AUDIO_EXECUTOR_VERSION
                provider_request_id = result.assets[0].metadata.get("provider_logid")
            elif task.type == AigcTaskType.VIDEO_ENHANCEMENT:
                result = await self._execute_video_enhancement(task)
                executor_version = AIGC_VIDEO_ENHANCEMENT_EXECUTOR_VERSION
            elif task.type == AigcTaskType.VIDEO_FACE_BLUR:
                result = await self._execute_video_face_blur(task)
                executor_version = AIGC_VIDEO_FACE_BLUR_EXECUTOR_VERSION
            elif task.type == AigcTaskType.VIDEO_SUBTITLE_EXTRACTION:
                result = await self._execute_video_subtitle_extraction(task)
                executor_version = AIGC_VIDEO_SUBTITLE_EXTRACTION_EXECUTOR_VERSION
            elif task.type == AigcTaskType.MULTI_TRACK_EDIT:
                result = await self._execute_multi_track(task)
                executor_version = AIGC_MULTITRACK_EXECUTOR_VERSION
            else:
                raise AigcGatewayError(
                    AigcTaskError(
                        code="unsupported_node_type",
                        message="AIGC node type is not supported",
                        stage="dispatch",
                    )
                )
        except Seed3DError as exc:
            raise AigcGatewayError(
                AigcTaskError(code=exc.code, message=str(exc), stage=exc.stage, request_id=exc.request_id),
                retryable=False,
            ) from None
        except VolcAudioError as exc:
            raise AigcGatewayError(
                AigcTaskError(
                    code="timeout" if exc.code == "generation_timeout" else exc.code,
                    message=str(exc)[:500], stage=exc.phase, request_id=exc.logid,
                ),
                retryable=False,
            ) from None
        except TimeoutError as exc:
            raise AigcGatewayError(
                AigcTaskError(
                    code="timeout",
                    message="AIGC model request timed out",
                    stage="provider_call",
                ),
                retryable=True,
            ) from exc
        except ModelArkProviderError as exc:
            fields = exc.safe_log_fields()
            provider_code = fields.get("provider_code")
            raw_code = (
                str(provider_code)
                if isinstance(provider_code, str) and provider_code
                else "provider_error"
            )
            code = _normalized_provider_error_code(raw_code)
            message = exc.safe_detail() or "AIGC model request failed"
            retryable = _is_retryable_provider_code(code)
            raise AigcGatewayError(
                AigcTaskError(
                    code=code,
                    message=message[:500],
                    request_id=(
                        str(fields["request_id"])
                        if fields.get("request_id")
                        else None
                    ),
                    stage=(
                        str(fields["phase"]) if fields.get("phase") else "provider_call"
                    ),
                ),
                retryable=retryable,
            ) from exc
        except MediaKitVideoEnhancementError as exc:
            code = (
                "timeout"
                if exc.code in {"poll_timeout", "request_timeout"}
                else exc.code
            )
            raise AigcGatewayError(
                AigcTaskError(
                    code=code,
                    message=str(exc)[:500],
                    request_id=exc.request_id or exc.task_id,
                    stage=exc.phase,
                ),
                retryable=_is_retryable_mediakit_error(exc),
            ) from exc
        except MediaKitMultiTrackError as exc:
            code = (
                "timeout"
                if exc.code in {"poll_timeout", "request_timeout"}
                else exc.code
            )
            raise AigcGatewayError(
                AigcTaskError(
                    code=code,
                    message=str(exc)[:500],
                    request_id=exc.request_id or exc.task_id,
                    stage=exc.phase,
                ),
                retryable=_is_retryable_mediakit_error(exc),
            ) from exc
        except MediaKitFaceBlurError as exc:
            fields = _face_blur_error_fields(exc)
            raise AigcGatewayError(
                AigcTaskError(
                    code="provider_error",
                    message=str(exc)[:500],
                    request_id=fields.get("request_id") or fields.get("task_id"),
                    stage=fields.get("phase") or "provider_call",
                ),
                retryable=_is_retryable_face_blur_error(fields),
            ) from exc
        except MediaKitVideoOcrError as exc:
            raise AigcGatewayError(
                AigcTaskError(
                    code=(
                        "timeout"
                        if exc.code in {"poll_timeout", "request_timeout"}
                        else exc.code
                    ),
                    message=str(exc)[:500],
                    request_id=exc.request_id or exc.task_id,
                    stage=exc.phase,
                ),
                retryable=_is_retryable_video_ocr_error(exc),
            ) from exc
        except AigcGatewayError as exc:
            log_event(
                logger,
                "aigc.provider_call",
                outcome="failed",
                level=logging.WARNING,
                duration_ms=(perf_counter() - started) * 1000,
                phase=exc.error.stage,
                error_code=exc.error.code,
                provider_request_id=exc.error.request_id,
                **context,
            )
            raise
        except MediaInspectionError as exc:
            raise AigcGatewayError(
                AigcTaskError(
                    code="invalid_media_input",
                    message=str(exc)[:500],
                    stage="input_resolution",
                )
            ) from exc
        except (NotFoundError, ValueError) as exc:
            raise AigcGatewayError(
                AigcTaskError(
                    code="invalid_input",
                    message="AIGC node input is invalid or unavailable",
                    stage="input_resolution",
                )
            ) from exc

        execution = AigcGatewayExecution(
            result=result,
            metrics=AigcTaskMetrics(
                duration_ms=max(0, round((perf_counter() - started) * 1000))
            ),
            executor_version=executor_version,
            provider_output_url=provider_output_url,
            provider_task_id=provider_task_id,
            provider_request_id=provider_request_id,
        )
        log_event(
            logger,
            "aigc.provider_call",
            outcome="succeeded",
            duration_ms=execution.metrics.duration_ms,
            phase="completed",
            provider_task_id=provider_task_id,
            provider_request_id=provider_request_id,
            **context,
        )
        return execution

    async def _execute_seed3d(self, task: AigcPipelineTaskAttempt) -> AigcTaskResult:
        params = task.params
        if task.provider_state is not None:
            raise Seed3DError("submission_already_recorded", "This attempt already has a submission record; it cannot be resubmitted.", stage="submission")
        client = self.seed3d_client_factory()
        urls = []
        references = []
        input_assets = {}
        mode = params.get("task_mode") or SEED3D_DEFAULT_MODE
        mesh_url = None
        expires = max(7200, client.settings.ark_seed3d_timeout_seconds + 3600)
        if mode == SEED3D_MESH_PORT:
            try:
                mesh = self.repository.get_asset(params.get("mesh_asset_id") or "")
                if (
                    mesh.asset_role != AssetRole.PUBLIC or mesh.status != Status.SUCCEEDED
                    or mesh.type != AssetType.GENERATED_MODEL3D
                ):
                    raise NotFoundError("GLB asset unavailable")
                mesh_url = await self.asset_storage.signed_seed3d_mesh_url(mesh, expires=expires)
            except Model3DAssetError as exc:
                raise Seed3DError(exc.code, str(exc), stage="input_resolution") from None
            except Exception:
                raise Seed3DError("mesh_unavailable", "白模 GLB 不可访问或读取失败。", stage="input_resolution") from None
            input_assets[SEED3D_MESH_PORT] = [mesh.id]
            references.append(AigcPipelineTaskAssetReference(
                task_id=task.task_id, direction=AigcAssetDirection.INPUT,
                slot=SEED3D_MESH_PORT, ordinal=0, asset_id=mesh.id,
            ))
        ids = params.get("reference_image_asset_ids", [])
        if not isinstance(ids, list) or not 1 <= len(ids) <= 6:
            raise Seed3DError("invalid_reference_count", "Seed3D requires 1 to 6 images.", stage="validation")
        for ordinal, asset_id in enumerate(ids):
            try:
                asset = self.repository.get_asset(asset_id)
            except NotFoundError:
                raise Seed3DError("reference_unavailable", "Reference image is unavailable.", stage="input_resolution") from None
            if (
                asset.asset_role != AssetRole.PUBLIC or asset.status != Status.SUCCEEDED
                or asset.type not in {AssetType.UPLOADED_IMAGE, AssetType.GENERATED_IMAGE}
            ):
                raise Seed3DError("reference_unavailable", "Reference image is unavailable or inaccessible.", stage="input_resolution")
            if self.asset_storage.client is None or not asset.object_key:
                raise Seed3DError("reference_not_stored", "Reference image requires private object storage.", stage="input_resolution")
            if (
                asset.size_bytes is None
                or asset.metadata.get("width") is None
                or asset.metadata.get("height") is None
            ):
                try:
                    content = await self.asset_storage.read_asset_content(asset)
                    if len(content) >= 30 * 1024 * 1024:
                        raise Seed3DError("invalid_reference_size", "Each reference image must be smaller than 30 MB.", stage="validation")
                    with Image.open(io.BytesIO(content)) as image:
                        width, height = image.size
                        mime_type = Image.MIME.get(image.format)
                        image.verify()
                    asset = asset.model_copy(update={
                        "size_bytes": len(content), "mime_type": mime_type,
                        "metadata": {**asset.metadata, "width": width, "height": height},
                    })
                except Seed3DError:
                    raise
                except Exception:
                    raise Seed3DError("reference_inspection_failed", "Reference image could not be inspected.", stage="input_resolution") from None
            validate_reference_metadata(asset)
            urls.append(self.asset_storage.client.signed_url(
                key=asset.object_key,
                expires=expires,
            ))
            references.append(AigcPipelineTaskAssetReference(
                task_id=task.task_id, direction=AigcAssetDirection.INPUT,
                slot="reference_images", ordinal=ordinal, asset_id=asset.id,
            ))
        self.repository.add_aigc_task_assets(references)
        input_assets["reference_images"] = ids

        def canceled():
            run = self.repository.get_aigc_run(task.run_id).run
            return run.cancellation_requested

        generated = await client.generate(
            params, urls,
            save_state=lambda state: self.repository.update_aigc_task_attempt(
                task.task_id, provider_state=state,
            ),
            canceled=canceled,
            context={
                "pipeline_id": task.pipeline_id, "run_id": task.run_id,
                "node_id": task.node_id, "task_id": task.task_id,
            },
            **({"mesh_url": mesh_url} if mesh_url else {}),
        )
        if canceled():
            raise Seed3DError("canceled", "Seed3D task was canceled locally.", stage="cancellation")
        state = dict(self.repository.get_aigc_task_attempt(task.task_id).provider_state or {})
        state["last_observed_status"] = "saving"
        self.repository.update_aigc_task_attempt(task.task_id, provider_state=state)
        persist_context = {
            "pipeline_id": task.pipeline_id, "run_id": task.run_id,
            "node_id": task.node_id, "task_id": task.task_id,
            "provider_task_id": generated.provider_task_id,
            "request_id": generated.request_id,
            "model": params["model"], "reference_count": len(ids),
            "file_format": params["file_format"], "geometry_quality": params.get("geometry_quality"),
            "texture_resolution": params.get("texture_resolution"), "task_mode": mode,
        }
        started = perf_counter()
        log_event(logger, "aigc.seed3d.persistence", outcome="started", phase="persistence", **persist_context)
        try:
            output = await self.asset_storage.persist_generated_model3d_asset(
                self.repository, source_url=generated.file_url,
                model_format=params["file_format"], pipeline_id=task.pipeline_id,
                run_id=task.run_id, node_id=task.node_id, task_id=task.task_id,
                provider_task_id=generated.provider_task_id, model=params["model"],
                geometry_quality=params.get("geometry_quality"),
                texture_resolution=params.get("texture_resolution"),
                task_mode=mode,
                input_asset_ids=input_assets,
                input_roles=params["reference_image_roles"], usage=generated.usage,
                naming_context=self._asset_naming_context(task),
            )
        except Exception:
            log_event(
                logger, "aigc.seed3d.persistence", outcome="failed", phase="persistence",
                error_code="model3d_persist_failed",
                duration_ms=int((perf_counter() - started) * 1000), **persist_context,
            )
            raise Seed3DError("model3d_persist_failed", "Generated model could not be saved; the provider task ID has been retained.", stage="persistence") from None
        state["last_observed_status"] = "succeeded"
        self.repository.update_aigc_task_attempt(task.task_id, provider_state=state)
        log_event(
            logger, "aigc.seed3d.persistence", outcome="succeeded", phase="persistence",
            duration_ms=int((perf_counter() - started) * 1000),
            usage={
                "completion": generated.usage.get("completion_tokens"),
                "total": generated.usage.get("total_tokens"),
                "geometry": generated.usage.get("completion_tokens_details", {}).get("geometry_tokens"),
                "texture": generated.usage.get("completion_tokens_details", {}).get("texture_tokens"),
            },
            **persist_context,
        )
        visible = self.asset_storage.with_access_url(output)
        metadata = {
            key: output.metadata[key] for key in (
                "model_format", "storage_format", "content_version", "sha256",
                "preview_available", "preview_unavailable_reason", "texture_resolution",
                "geometry_quality", "task_mode", "texture", "provider_task_id", "usage",
            ) if key in output.metadata
        }
        metadata["asset_type"] = "generated_model3d"
        return AigcTaskResult(
            kind=AigcResultKind.ASSETS,
            assets=[AigcResultAsset(
                asset_id=output.id, ordinal=0, mime_type=output.mime_type,
                download_url=visible.url, metadata=metadata,
            )],
        )

    async def _execute_audio(self, task: AigcPipelineTaskAttempt) -> AigcTaskResult:
        params = task.params
        references = []
        input_references = []
        audio_references = params.get("audio_references", [])
        images = params.get("reference_image_asset_ids", [])
        if images and (len(images) != 1 or audio_references):
            raise VolcAudioError(
                "mixed_references", "Use one image without audio or speaker references.",
                phase="validate",
            )
        if len(audio_references) > 3:
            raise VolcAudioError(
                "too_many_references", "At most three audio or speaker references are allowed.",
                phase="validate",
            )
        ordered = [
            ("audio", reference) for reference in audio_references
        ] + [("image", {"type": "asset", "asset_id": asset_id}) for asset_id in images]
        started = perf_counter()
        try:
            for ordinal, (kind, reference) in enumerate(ordered):
                if reference["type"] == "speaker":
                    references.append(VolcAudioReference(
                        kind="speaker", speaker=reference["speaker"],
                    ))
                    continue
                asset = self.repository.get_asset(reference["asset_id"])
                allowed = (
                    {AssetType.UPLOADED_AUDIO, AssetType.GENERATED_AUDIO}
                    if kind == "audio" else
                    {AssetType.UPLOADED_IMAGE, AssetType.GENERATED_IMAGE}
                )
                if (
                    asset.asset_role != AssetRole.PUBLIC
                    or asset.status != Status.SUCCEEDED or asset.type not in allowed
                    or not (asset.mime_type or "").lower().startswith(f"{kind}/")
                ):
                    raise VolcAudioError(
                        "invalid_reference_asset", "Audio reference asset is unavailable.",
                        phase="input_resolution",
                    )
                if asset.size_bytes and asset.size_bytes > REFERENCE_MAX_BYTES:
                    raise VolcAudioError(
                        "reference_too_large", "Each reference must not exceed 10 MB.",
                        phase="validate",
                    )
                content = await self.asset_storage.read_asset_content(asset)
                references.append(VolcAudioReference(kind=kind, content=content))
                input_references.append(AigcPipelineTaskAssetReference(
                    task_id=task.task_id, direction=AigcAssetDirection.INPUT,
                    slot=f"reference_{'audios' if kind == 'audio' else 'images'}",
                    ordinal=ordinal, asset_id=asset.id,
                ))
        except VolcAudioError:
            raise
        except Exception:
            raise VolcAudioError(
                "reference_read_failed", "Audio reference asset could not be read.",
                phase="input_resolution",
            ) from None
        audio_event(
            "audio.input_resolution", outcome="succeeded",
            duration_ms=(perf_counter() - started) * 1000, reference_count=len(references),
        )
        request = VolcAudioRequest(
            text_prompt=str(params.get("prompt") or ""),
            model=str(params.get("model") or ""),
            references=tuple(references),
            audio_config=VolcAudioConfig(**{
                key: params[key] for key in (
                    "format", "sample_rate", "speech_rate", "loudness_rate", "pitch_rate",
                ) if key in params
            }),
        )
        # Speaker slots have no asset but still occupy a provider reference ordinal.
        # Record inputs here so storage does not compact those gaps.
        try:
            self.repository.add_aigc_task_assets(input_references)
        except Exception:
            raise VolcAudioError(
                "input_reference_persist_failed", "Audio input references could not be saved.",
                phase="input_resolution",
            ) from None
        result = await self.audio_client_factory().generate(
            request, request_id=task.task_id,
        )
        output = await self.asset_storage.store_aigc_generated_audio(
            self.repository, AigcGeneratedAudioAssetInput(
                result=result, pipeline_id=task.pipeline_id, run_id=task.run_id,
                node_id=task.node_id, task_id=task.task_id, input_asset_ids={},
                naming_context=self._asset_naming_context(task),
            ),
        )
        visible = self.asset_storage.with_access_url(output)
        return AigcTaskResult(
            kind=AigcResultKind.ASSETS,
            assets=[AigcResultAsset(
                asset_id=output.id, ordinal=0, mime_type=output.mime_type,
                download_url=visible.url, available=True,
                metadata={
                    key: output.metadata[key] for key in (
                        "provider", "operation", "format", "duration", "original_duration",
                        "duration_seconds", "provider_request_id", "provider_logid",
                    ) if key in output.metadata
                },
            )],
        )

    async def _execute_llm(
        self,
        task: AigcPipelineTaskAttempt,
    ) -> AigcTaskResult:
        params = AigcLlmExecutionParams.model_validate(task.params)
        if params.model != AIGC_DEFAULT_TEXT_MODEL:
            raise ValueError("LLM model is not enabled")
        image_url: str | None = None
        if params.input_image_asset_id is not None:
            asset = self.repository.get_asset(params.input_image_asset_id)
            if (
                asset.asset_role != AssetRole.PUBLIC
                or asset.status != Status.SUCCEEDED
                or asset.type
                not in {AssetType.UPLOADED_IMAGE, AssetType.GENERATED_IMAGE}
                or not asset.mime_type
                or not asset.mime_type.lower().startswith("image/")
            ):
                raise ValueError("LLM image input is not an available public image")
            image_url = self.asset_storage.signed_access_url(asset)
            parsed_url = urlsplit(image_url or "")
            if parsed_url.scheme not in {"http", "https"} or not parsed_url.netloc:
                raise ValueError("LLM image input has no accessible object")
            self.repository.add_aigc_task_assets(
                [
                    AigcPipelineTaskAssetReference(
                        task_id=task.task_id,
                        direction=AigcAssetDirection.INPUT,
                        slot="image",
                        ordinal=0,
                        asset_id=asset.id,
                    )
                ]
            )
        text = await self.generation.generate_aigc_text(
            model=params.model,
            prompt=params.prompt,
            system_prompt=params.system_prompt,
            temperature=params.temperature,
            image_url=image_url,
        )
        return AigcTaskResult(
            kind=AigcResultKind.TEXT,
            text=text,
            text_digest=_text_digest(text),
        )

    async def _execute_image(
        self,
        task: AigcPipelineTaskAttempt,
    ) -> AigcTaskResult:
        frozen_params = dict(task.params)
        expected_operation = (
            "image_to_image"
            if task.type == AigcTaskType.IMAGE_TO_IMAGE
            else "text_to_image"
        )
        frozen_params.setdefault("operation", expected_operation)
        params = AigcImageExecutionParams.model_validate(frozen_params)
        if params.operation != expected_operation:
            raise ValueError("image operation does not match frozen task type")
        if params.operation == "text_to_image" and params.reference_asset_ids:
            raise ValueError("text_to_image must not include reference images")
        if params.model not in AIGC_ENABLED_IMAGE_MODELS:
            raise ValueError("image model is not enabled")
        source_url: str | None = None
        reference_urls: list[str] = []
        if task.type == AigcTaskType.IMAGE_TO_IMAGE:
            if not params.reference_asset_ids:
                raise ValueError("image_to_image requires reference_asset_ids")
            resolved_inputs = []
            for asset_id in params.reference_asset_ids:
                asset = self.repository.get_asset(asset_id)
                if (
                    asset.asset_role != AssetRole.PUBLIC
                    or asset.status != Status.SUCCEEDED
                    or asset.type
                    not in {AssetType.UPLOADED_IMAGE, AssetType.GENERATED_IMAGE}
                ):
                    raise ValueError(
                        "reference asset is not an available public image"
                    )
                access_url = self.asset_storage.signed_access_url(asset)
                if not access_url:
                    raise ValueError("reference asset has no accessible object")
                resolved_inputs.append((asset, access_url))

            self.repository.add_aigc_task_assets(
                [
                    AigcPipelineTaskAssetReference(
                        task_id=task.task_id,
                        direction=AigcAssetDirection.INPUT,
                        slot="image",
                        ordinal=ordinal,
                        asset_id=asset.id,
                    )
                    for ordinal, (asset, _) in enumerate(resolved_inputs)
                ]
            )
            source_url = resolved_inputs[0][1]
            reference_urls = [
                access_url for _, access_url in resolved_inputs[1:]
            ]
        operation = (
            ImageGenerationOperation.IMAGE_TO_IMAGE
            if task.type == AigcTaskType.IMAGE_TO_IMAGE
            else ImageGenerationOperation.TEXT_TO_IMAGE
        )
        custom_dimensions = (
            None
            if is_seedream_image_preset_size(params.size)
            else parse_seedream_custom_image_size(params.size)
        )
        final_prompt = params.prompt
        if custom_dimensions is None:
            final_prompt = (
                f"{params.prompt}\n画幅比例：{params.aspect_ratio}"
            )
        generated, naming = await self._generate_with_naming(
            self.generation.generate_aigc_image(
                pipeline_id=task.pipeline_id,
                model=params.model,
                operation=operation,
                prompt=final_prompt,
                size=params.size,
                output_format=params.format,
                generation_mode=params.generation_mode,
                source_image_url=source_url,
                reference_image_urls=reference_urls,
            ),
            AigcGeneratedMediaNamingRequest(
                prompt=final_prompt,
                visual_inputs=[
                    AigcGeneratedMediaVisualInput(type="image", url=url)
                    for url in (
                        [source_url, *reference_urls] if source_url else []
                    )
                ],
            ),
        )
        try:
            assets = await self.asset_storage.upload_assets_from_sources(
                self.repository,
                [
                    StoredAssetInput(
                        type=generated.type,
                        tool_asset_role=ToolAssetRole.OUTPUT,
                        status=Status.DRAFT,
                        source_url=generated.url,
                        mime_type=generated.mime_type,
                        metadata={
                            **generated.metadata,
                            "model": params.model,
                            "operation": params.operation,
                            "generation_mode": params.generation_mode,
                            "background": params.background,
                            "format": params.format.value,
                            "origin": "aigc",
                            "aigc_role": "output",
                            "pipeline_id": task.pipeline_id,
                            "run_id": task.run_id,
                            "task_id": task.task_id,
                            "node_id": task.node_id,
                            "size": params.size,
                            **(
                                {
                                    "aspect_ratio": params.aspect_ratio,
                                }
                                if custom_dimensions is None
                                else {
                                    "target_width": custom_dimensions.width,
                                    "target_height": custom_dimensions.height,
                                }
                            ),
                            "executor_version": AIGC_IMAGE_EXECUTOR_VERSION,
                        },
                        validate_image_content=True,
                        inspect_image_transparency=True,
                        expected_image_dimensions=(
                            None
                            if custom_dimensions is None
                            else (
                                custom_dimensions.width,
                                custom_dimensions.height,
                            )
                        ),
                        naming_context=self._asset_naming_context(task),
                    )
                ],
            )
        except GeneratedImageValidationError as exc:
            try:
                self.repository.remove_aigc_task_assets(task.task_id)
            except Exception:
                pass
            raise AigcGatewayError(
                AigcTaskError(
                    code=exc.code,
                    message=str(exc),
                    stage="output_validation",
                )
            ) from exc
        except Exception as exc:
            try:
                self.repository.remove_aigc_task_assets(task.task_id)
            except Exception:
                pass
            raise AigcGatewayError(
                AigcTaskError(
                    code="asset_persistence_failed",
                    message="Generated image could not be stored",
                    stage="asset_persistence",
                ),
                retryable=True,
            ) from exc
        asset = assets[0]
        try:
            self.repository.add_aigc_task_assets(
                [
                    AigcPipelineTaskAssetReference(
                        task_id=task.task_id,
                        direction=AigcAssetDirection.OUTPUT,
                        slot="image",
                        ordinal=0,
                        asset_id=asset.id,
                    )
                ]
            )
        except Exception as exc:
            self.asset_storage.delete_asset_objects(asset)
            self.repository.delete_tool_asset(asset.id)
            try:
                self.repository.remove_aigc_task_assets(task.task_id)
            except Exception:
                pass
            raise AigcGatewayError(
                AigcTaskError(
                    code="output_recording_failed",
                    message="Generated image output could not be recorded",
                    stage="output_recording",
                ),
                retryable=True,
            ) from exc
        visible = self.asset_storage.with_access_url(asset)
        return AigcTaskResult(
            kind=AigcResultKind.ASSETS,
            naming=naming,
            assets=[
                AigcResultAsset(
                    asset_id=asset.id,
                    ordinal=0,
                    mime_type=asset.mime_type,
                    download_url=visible.url,
                    available=True,
                    metadata={
                        key: asset.metadata[key]
                        for key in (
                            "model", "operation", "generation_mode", "background",
                            "format", "has_alpha", "has_transparency", "warning",
                        )
                        if key in asset.metadata
                    },
                )
            ],
        )

    async def _execute_image_edit(
        self,
        task: AigcPipelineTaskAttempt,
    ) -> AigcTaskResult:
        params = AigcImageEditExecutionParams.model_validate(task.params)
        if params.model not in {AIGC_SEEDREAM_PRO_MODEL, AIGC_SEEDREAM_FLASH_MODEL}:
            raise ValueError("image edit model is not enabled")
        if params.edit_layer is not None:
            return await self._execute_layer_image_edit(task, params)
        assert params.edit_image_asset_id is not None
        return await self._execute_plain_image_edit(task, params)

    async def _execute_plain_image_edit(
        self,
        task: AigcPipelineTaskAttempt,
        params: AigcImageEditExecutionParams,
    ) -> AigcTaskResult:
        assert params.edit_image_asset_id is not None
        source = self.repository.get_asset(params.edit_image_asset_id)
        if (
            source.asset_role != AssetRole.PUBLIC
            or source.status != Status.SUCCEEDED
            or source.type
            not in {AssetType.UPLOADED_IMAGE, AssetType.GENERATED_IMAGE}
        ):
            raise ValueError("image edit source is not an available public image")
        source_url = self.asset_storage.signed_access_url(source)
        if not source_url:
            raise ValueError("image edit source has no accessible object")
        self.repository.add_aigc_task_assets(
            [
                AigcPipelineTaskAssetReference(
                    task_id=task.task_id,
                    direction=AigcAssetDirection.INPUT,
                    slot="edit_image",
                    ordinal=0,
                    asset_id=source.id,
                )
            ]
        )
        generated, naming = await self._generate_with_naming(
            self.generation.generate_aigc_image(
                pipeline_id=task.pipeline_id,
                model=params.model,
                operation=ImageGenerationOperation.IMAGE_TO_IMAGE,
                prompt=params.prompt,
                size=params.size,
                output_format=params.format,
                source_image_url=source_url,
            ),
            AigcGeneratedMediaNamingRequest(
                prompt=params.prompt,
                visual_inputs=[
                    AigcGeneratedMediaVisualInput(
                        type="image",
                        url=source_url,
                    )
                ],
            ),
        )
        assets = await self.asset_storage.upload_assets_from_sources(
            self.repository,
            [
                StoredAssetInput(
                    type=generated.type,
                    tool_asset_role=ToolAssetRole.OUTPUT,
                    status=Status.DRAFT,
                    source_url=generated.url,
                    mime_type=generated.mime_type,
                    metadata={
                        **generated.metadata,
                        "origin": "aigc",
                        "aigc_role": "output",
                        "pipeline_id": task.pipeline_id,
                        "run_id": task.run_id,
                        "task_id": task.task_id,
                        "node_id": task.node_id,
                        "operation": "image_edit",
                        "source_asset_id": source.id,
                        "executor_version": AIGC_IMAGE_EXECUTOR_VERSION,
                    },
                    validate_image_content=True,
                    naming_context=self._asset_naming_context(task),
                )
            ],
        )
        asset = assets[0]
        try:
            self.repository.add_aigc_task_assets(
                [
                    AigcPipelineTaskAssetReference(
                        task_id=task.task_id,
                        direction=AigcAssetDirection.OUTPUT,
                        slot="image",
                        ordinal=0,
                        asset_id=asset.id,
                    )
                ]
            )
        except Exception:
            self.asset_storage.delete_asset_objects(asset)
            self.repository.delete_tool_asset(asset.id)
            raise
        visible = self.asset_storage.with_access_url(asset)
        return AigcTaskResult(
            kind=AigcResultKind.ASSETS,
            naming=naming,
            assets=[
                AigcResultAsset(
                    asset_id=asset.id,
                    ordinal=0,
                    mime_type=asset.mime_type,
                    download_url=visible.url,
                    available=True,
                )
            ],
        )

    async def _execute_layer_image_edit(
        self,
        task: AigcPipelineTaskAttempt,
        params: AigcImageEditExecutionParams,
    ) -> AigcTaskResult:
        layer = params.edit_layer
        assert layer is not None
        source = self.repository.get_asset(layer.asset_id)
        if (
            source.asset_role != AssetRole.INTERNAL_LAYER
            or source.status != Status.SUCCEEDED
            or source.type != AssetType.GENERATED_IMAGE
            or source.mime_type != "image/png"
        ):
            raise ValueError("image layer source is not an available internal PNG")
        try:
            source_content = await self.asset_storage.read_asset_content(source)
        except Exception as exc:
            raise AigcGatewayError(
                AigcTaskError(
                    code="asset_transfer_failed",
                    message="AIGC image layer could not be downloaded",
                    stage="asset_transfer",
                ),
                retryable=True,
            ) from exc
        target_width = layer.bbox_absolute[2] - layer.bbox_absolute[0]
        target_height = layer.bbox_absolute[3] - layer.bbox_absolute[1]
        _source_layer_alpha(
            source_content,
            target_width=target_width,
            target_height=target_height,
        )
        source_url = self.asset_storage.signed_access_url(source)
        if not source_url:
            raise ValueError("image layer source has no accessible object")
        self.repository.add_aigc_task_assets(
            [
                AigcPipelineTaskAssetReference(
                    task_id=task.task_id,
                    direction=AigcAssetDirection.INPUT,
                    slot="edit_layer",
                    ordinal=0,
                    asset_id=source.id,
                )
            ]
        )
        try:
            generated, naming = await self._generate_with_naming(
                self.generation.generate_aigc_image(
                    pipeline_id=task.pipeline_id,
                    model=params.model,
                    operation=ImageGenerationOperation.IMAGE_TO_IMAGE,
                    prompt=params.prompt,
                    size=params.size,
                    output_format=ImageOutputFormat.PNG,
                    source_image_url=source_url,
                ),
                AigcGeneratedMediaNamingRequest(
                    prompt=params.prompt,
                    visual_inputs=[
                        AigcGeneratedMediaVisualInput(
                            type="image",
                            url=source_url,
                        )
                    ],
                ),
            )
            downloaded = await self.asset_storage.downloader.fetch(
                generated.url,
                expected_mime_type=generated.mime_type,
            )
            normalized = _normalize_edited_layer_content(
                downloaded,
                source_content=source_content,
                target_width=target_width,
                target_height=target_height,
            )
            asset = _aigc_edited_layer_asset(
                asset_storage=self.asset_storage,
                task=task,
                layer=layer,
                source_asset_id=source.id,
                content=normalized.content,
                provider_metadata=generated.metadata,
            )
            await self._store_edited_layer_asset(task, asset, normalized.content)
        except (AigcGatewayError, ModelArkProviderError, ValueError):
            self.repository.remove_aigc_task_assets(task.task_id)
            raise
        except Exception as exc:
            self.repository.remove_aigc_task_assets(task.task_id)
            raise AigcGatewayError(
                AigcTaskError(
                    code="asset_transfer_failed",
                    message="Edited image layer could not be stored",
                    stage="asset_transfer",
                ),
                retryable=True,
            ) from exc
        return AigcTaskResult(
            kind=AigcResultKind.EDITED_LAYER,
            naming=naming,
            edited_layer=AigcEditedLayer(
                **{
                    **layer.model_dump(mode="python"),
                    "asset_id": asset.id,
                },
            ),
        )

    async def _store_edited_layer_asset(
        self,
        task: AigcPipelineTaskAttempt,
        asset: AssetCreate,
        content: bytes,
    ) -> None:
        if self.asset_storage.client is None or asset.object_key is None:
            raise ValueError("object storage is unavailable for layer assets")
        uploaded = False
        created = False
        try:
            await asyncio.to_thread(
                self.asset_storage.client.put_object,
                key=asset.object_key,
                content=content,
                content_type="image/png",
            )
            uploaded = True
            self.repository.create_assets([asset])
            created = True
            self.repository.add_aigc_task_assets(
                [
                    AigcPipelineTaskAssetReference(
                        task_id=task.task_id,
                        direction=AigcAssetDirection.OUTPUT,
                        slot="edited_layer",
                        ordinal=0,
                        asset_id=asset.id,
                    )
                ]
            )
        except Exception as exc:
            self.repository.remove_aigc_task_assets(
                task.task_id,
                direction=AigcAssetDirection.OUTPUT,
            )
            if created:
                try:
                    self.repository.delete_tool_asset(asset.id)
                except Exception:
                    pass
            if uploaded:
                await self.asset_storage.delete_object_keys([asset.object_key])
            raise AigcGatewayError(
                AigcTaskError(
                    code="asset_transfer_failed",
                    message="Edited image layer could not be stored",
                    stage="asset_transfer",
                ),
                retryable=True,
            ) from exc

    async def _execute_layer_decomposition(
        self,
        task: AigcPipelineTaskAttempt,
    ) -> AigcTaskResult:
        params = AigcLayerDecompositionExecutionParams.model_validate(task.params)
        if params.model not in {AIGC_SEEDREAM_PRO_MODEL, AIGC_SEEDREAM_55_MODEL}:
            raise ValueError("layer decomposition model is not enabled")

        source = self.repository.get_asset(params.source_asset_id)
        if (
            source.asset_role != AssetRole.PUBLIC
            or source.status != Status.SUCCEEDED
            or source.type
            not in {AssetType.UPLOADED_IMAGE, AssetType.GENERATED_IMAGE}
            or source.mime_type not in {"image/png", "image/jpeg"}
        ):
            raise ValueError(
                "layer decomposition source is not an available PNG or JPEG"
            )
        try:
            source_content = await self.asset_storage.read_asset_content(source)
        except Exception as exc:
            raise AigcGatewayError(
                AigcTaskError(
                    code="asset_transfer_failed",
                    message="AIGC layer source could not be downloaded",
                    stage="asset_transfer",
                ),
                retryable=True,
            ) from exc
        source_info = _inspect_decomposition_image(
            DownloadedAsset(source_content, source.mime_type),
            label="source",
            enforce_input_limits=True,
        )
        source_url = self.asset_storage.signed_access_url(source)
        if not source_url:
            raise ValueError("layer decomposition source has no accessible object")

        try:
            self.repository.add_aigc_task_assets(
                [
                    AigcPipelineTaskAssetReference(
                        task_id=task.task_id,
                        direction=AigcAssetDirection.INPUT,
                        slot="image",
                        ordinal=0,
                        asset_id=source.id,
                    )
                ]
            )
        except Exception as exc:
            self.repository.remove_aigc_task_assets(
                task.task_id,
                direction=AigcAssetDirection.INPUT,
            )
            raise AigcGatewayError(
                AigcTaskError(
                    code="input_recording_failed",
                    message="AIGC layer input could not be recorded",
                    stage="input_recording",
                ),
                retryable=True,
            ) from exc

        try:
            provider_result = await self.generation.decompose_aigc_image_layers(
                pipeline_id=task.pipeline_id,
                model=params.model,
                source_image_url=source_url,
                canvas_width=source_info.width,
                canvas_height=source_info.height,
                prompt=params.prompt.strip() or None,
                size=params.size,
                output_format=params.format,
            )
            return await self._persist_layer_decomposition(
                task=task,
                source_asset_id=source.id,
                source_info=source_info,
                result=provider_result,
                base_mime_type=(
                    "image/png"
                    if params.format == ImageOutputFormat.PNG
                    else "image/jpeg"
                ),
            )
        except (AigcGatewayError, ModelArkProviderError, ValueError) as exc:
            self.repository.remove_aigc_task_assets(task.task_id)
            raise
        except Exception as exc:
            self.repository.remove_aigc_task_assets(task.task_id)
            raise AigcGatewayError(
                AigcTaskError(
                    code="asset_transfer_failed",
                    message="AIGC layer assets could not be transferred",
                    stage="asset_transfer",
                ),
                retryable=True,
            ) from exc

    async def _persist_layer_decomposition(
        self,
        *,
        task: AigcPipelineTaskAttempt,
        source_asset_id: str,
        source_info: "_DecompositionImageInfo",
        result: LayerDecompositionResult,
        base_mime_type: str,
    ) -> AigcTaskResult:
        _validate_decomposition_result(result)
        base_download = await self.asset_storage.downloader.fetch(
            result.base_url,
            expected_mime_type=base_mime_type,
        )
        base_info = _inspect_decomposition_image(base_download, label="base")
        source_aspect_ratio = source_info.width / source_info.height
        base_aspect_ratio = base_info.width / base_info.height
        if (
            abs(base_aspect_ratio - source_aspect_ratio)
            / source_aspect_ratio
            > 0.01
        ):
            raise ValueError(
                "layer decomposition base aspect ratio does not match the source"
            )

        downloads: list[tuple[DecomposedImageLayer, DownloadedAsset]] = []
        for layer in result.layers:
            x1, y1, x2, y2 = layer.bbox_absolute
            if not (
                0 <= x1 < x2 <= base_info.width
                and 0 <= y1 < y2 <= base_info.height
            ):
                raise ValueError(
                    "layer decomposition bbox exceeds the provider canvas"
                )
            downloaded = await self.asset_storage.downloader.fetch(
                layer.url,
                expected_mime_type="image/png",
            )
            info = _inspect_decomposition_image(
                downloaded,
                label=f"layer {layer.z_index}",
                require_alpha=True,
            )
            expected_size = (x2 - x1, y2 - y1)
            if (info.width, info.height) != expected_size:
                downloaded = normalize_layer_image_content(
                    downloaded,
                    target_width=expected_size[0],
                    target_height=expected_size[1],
                )
                _inspect_decomposition_image(
                    downloaded,
                    label=f"layer {layer.z_index}",
                    require_alpha=True,
                )
            downloads.append((layer, downloaded))

        layer_set_id = str(uuid4())
        prepared: list[tuple[AssetCreate, bytes]] = []
        base_asset = _aigc_internal_layer_asset(
            asset_storage=self.asset_storage,
            task=task,
            layer_set_id=layer_set_id,
            source_asset_id=source_asset_id,
            z_index=0,
            mime_type=base_download.mime_type,
            content=base_download.content,
        )
        prepared.append((base_asset, base_download.content))

        layer_models: list[AigcLayer] = []
        for raw_layer, downloaded in downloads:
            layer_asset = _aigc_internal_layer_asset(
                asset_storage=self.asset_storage,
                task=task,
                layer_set_id=layer_set_id,
                source_asset_id=source_asset_id,
                z_index=raw_layer.z_index,
                mime_type="image/png",
                content=downloaded.content,
            )
            prepared.append((layer_asset, downloaded.content))
            x1, y1, _, _ = raw_layer.bbox_absolute
            layer_models.append(
                AigcLayer(
                    id=str(uuid4()),
                    asset_id=layer_asset.id,
                    z_index=raw_layer.z_index,
                    name=raw_layer.name,
                    description=raw_layer.description,
                    bbox_absolute=raw_layer.bbox_absolute,
                    bbox_normalized=raw_layer.bbox_normalized,
                    visible=True,
                    x=float(x1),
                    y=float(y1),
                    scale=1.0,
                )
            )

        layer_set = AigcLayerSet(
            id=layer_set_id,
            parent_layer_set_id=None,
            source_asset_id=source_asset_id,
            base_asset_id=base_asset.id,
            canvas_width=base_info.width,
            canvas_height=base_info.height,
            version=0,
            digest=_layer_set_digest(
                source_asset_id=source_asset_id,
                base_asset_id=base_asset.id,
                canvas_width=base_info.width,
                canvas_height=base_info.height,
                layers=layer_models,
            ),
            layers=tuple(layer_models),
        )
        await self._store_layer_assets(task, prepared)
        return AigcTaskResult(
            kind=AigcResultKind.LAYER_SET,
            layer_set=layer_set,
        )

    async def _store_layer_assets(
        self,
        task: AigcPipelineTaskAttempt,
        prepared: list[tuple[AssetCreate, bytes]],
    ) -> None:
        if self.asset_storage.client is None:
            raise ValueError("object storage is unavailable for layer assets")
        uploaded_keys: list[str] = []
        created_asset_ids: list[str] = []
        debug_stage = "upload"
        debug_index: int | None = None
        try:
            for debug_index, (asset, content) in enumerate(prepared):
                assert asset.object_key is not None
                await asyncio.to_thread(
                    self.asset_storage.client.put_object,
                    key=asset.object_key,
                    content=content,
                    content_type=asset.mime_type,
                )
                uploaded_keys.append(asset.object_key)
            debug_stage = "asset_records"
            debug_index = None
            created = self.repository.create_assets(
                [asset for asset, _ in prepared]
            )
            created_asset_ids = [asset.id for asset in created]
            debug_stage = "task_relationships"
            self.repository.add_aigc_task_assets(
                [
                    AigcPipelineTaskAssetReference(
                        task_id=task.task_id,
                        direction=AigcAssetDirection.OUTPUT,
                        slot="base" if ordinal == 0 else "layers",
                        ordinal=0 if ordinal == 0 else ordinal - 1,
                        asset_id=asset.id,
                    )
                    for ordinal, asset in enumerate(created)
                ]
            )
        except Exception as exc:
            self.repository.remove_aigc_task_assets(
                task.task_id,
                direction=AigcAssetDirection.OUTPUT,
            )
            for asset_id in reversed(created_asset_ids):
                try:
                    self.repository.delete_tool_asset(asset_id)
                except Exception:
                    pass
            await self.asset_storage.delete_object_keys(uploaded_keys)
            raise AigcGatewayError(
                AigcTaskError(
                    code="asset_transfer_failed",
                    message="AIGC layer assets could not be stored",
                    stage="asset_transfer",
                ),
                retryable=True,
            ) from exc

    async def _execute_layer_composite(
        self,
        task: AigcPipelineTaskAttempt,
    ) -> AigcTaskResult:
        params = AigcLayerCompositeExecutionParams.model_validate(task.params)
        layer_set = params.input_layer_set
        replacement = params.replacement
        source_layer = (
            _validate_layer_composite_source(layer_set, replacement)
            if replacement is not None
            else None
        )

        base_asset = self.repository.get_asset(layer_set.base_asset_id)
        layer_assets = {
            layer.asset_id: self.repository.get_asset(layer.asset_id)
            for layer in layer_set.layers
        }
        replacement_asset = (
            self.repository.get_asset(replacement.asset_id)
            if replacement is not None
            else None
        )
        _validate_composite_asset(base_asset, base=True)
        for asset in layer_assets.values():
            _validate_composite_asset(asset)
        if replacement_asset is not None:
            _validate_composite_asset(replacement_asset)

        try:
            base_content = await self.asset_storage.read_asset_content(base_asset)
            layer_contents = {
                asset_id: await self.asset_storage.read_asset_content(asset)
                for asset_id, asset in layer_assets.items()
            }
            replacement_content = (
                await self.asset_storage.read_asset_content(replacement_asset)
                if replacement_asset is not None
                else None
            )
        except Exception as exc:
            raise AigcGatewayError(
                AigcTaskError(
                    code="asset_transfer_failed",
                    message="AIGC layer assets could not be downloaded",
                    stage="asset_transfer",
                ),
                retryable=True,
            ) from exc

        input_references = [
            AigcPipelineTaskAssetReference(
                task_id=task.task_id,
                direction=AigcAssetDirection.INPUT,
                slot="base",
                ordinal=0,
                asset_id=base_asset.id,
            ),
            *[
                AigcPipelineTaskAssetReference(
                    task_id=task.task_id,
                    direction=AigcAssetDirection.INPUT,
                    slot="layers",
                    ordinal=ordinal,
                    asset_id=layer.asset_id,
                )
                for ordinal, layer in enumerate(
                    sorted(layer_set.layers, key=lambda item: item.z_index)
                )
            ],
        ]
        if replacement_asset is not None:
            input_references.append(
                AigcPipelineTaskAssetReference(
                    task_id=task.task_id,
                    direction=AigcAssetDirection.INPUT,
                    slot="replacement",
                    ordinal=0,
                    asset_id=replacement_asset.id,
                )
            )
        try:
            self.repository.add_aigc_task_assets(input_references)
        except Exception as exc:
            self.repository.remove_aigc_task_assets(task.task_id)
            raise AigcGatewayError(
                AigcTaskError(
                    code="input_recording_failed",
                    message="AIGC layer composite inputs could not be recorded",
                    stage="input_recording",
                ),
                retryable=True,
            ) from exc

        output_layer_set = layer_set
        if replacement is not None:
            assert source_layer is not None
            assert replacement_content is not None
            derived_layers = [
                layer.model_copy(
                    update={"asset_id": replacement.asset_id},
                    deep=True,
                )
                if layer.id == source_layer.id
                else layer
                for layer in layer_set.layers
            ]
            output_layer_set = AigcLayerSet(
                id=str(uuid4()),
                parent_layer_set_id=layer_set.id,
                source_asset_id=layer_set.source_asset_id,
                base_asset_id=layer_set.base_asset_id,
                canvas_width=layer_set.canvas_width,
                canvas_height=layer_set.canvas_height,
                version=layer_set.version + 1,
                digest=_layer_set_digest(
                    source_asset_id=layer_set.source_asset_id,
                    base_asset_id=layer_set.base_asset_id,
                    canvas_width=layer_set.canvas_width,
                    canvas_height=layer_set.canvas_height,
                    layers=derived_layers,
                ),
                layers=tuple(derived_layers),
            )
            layer_contents[replacement.asset_id] = replacement_content

        created_asset_id: str | None = None
        uploaded_key: str | None = None
        try:
            composition = ImageLayerCompositionService().compose_pixels(
                canvas_width=output_layer_set.canvas_width,
                canvas_height=output_layer_set.canvas_height,
                layers=output_layer_set.layers,
                base_content=base_content,
                layer_contents=layer_contents,
            )
            output_asset = _aigc_layer_composite_asset(
                asset_storage=self.asset_storage,
                task=task,
                layer_set=output_layer_set,
                content=composition.content,
                naming_context=self._asset_naming_context(task),
            )
            if self.asset_storage.client is None or output_asset.object_key is None:
                raise ValueError("object storage is unavailable for layer composition")
            await asyncio.to_thread(
                self.asset_storage.client.put_object,
                key=output_asset.object_key,
                content=composition.content,
                content_type=composition.mime_type,
            )
            uploaded_key = output_asset.object_key
            created = self.repository.create_asset(output_asset)
            created_asset_id = created.id
            self.repository.add_aigc_task_assets(
                [
                    AigcPipelineTaskAssetReference(
                        task_id=task.task_id,
                        direction=AigcAssetDirection.OUTPUT,
                        slot="base",
                        ordinal=0,
                        asset_id=output_layer_set.base_asset_id,
                    ),
                    *[
                        AigcPipelineTaskAssetReference(
                            task_id=task.task_id,
                            direction=AigcAssetDirection.OUTPUT,
                            slot="layers",
                            ordinal=ordinal,
                            asset_id=layer.asset_id,
                        )
                        for ordinal, layer in enumerate(
                            sorted(
                                output_layer_set.layers,
                                key=lambda item: item.z_index,
                            )
                        )
                    ],
                    AigcPipelineTaskAssetReference(
                        task_id=task.task_id,
                        direction=AigcAssetDirection.OUTPUT,
                        slot="image",
                        ordinal=0,
                        asset_id=created.id,
                    ),
                ]
            )
        except Exception as exc:
            self.repository.remove_aigc_task_assets(task.task_id)
            if created_asset_id is not None:
                try:
                    self.repository.delete_tool_asset(created_asset_id)
                except Exception:
                    pass
            if uploaded_key is not None:
                await self.asset_storage.delete_object_keys([uploaded_key])
            if isinstance(exc, ValueError):
                raise
            raise AigcGatewayError(
                AigcTaskError(
                    code="asset_transfer_failed",
                    message="AIGC layer composite output could not be stored",
                    stage="asset_transfer",
                ),
                retryable=True,
            ) from exc

        visible = self.asset_storage.with_access_url(created)
        return AigcTaskResult(
            kind=AigcResultKind.LAYER_COMPOSITE,
            layer_set=output_layer_set,
            assets=[
                AigcResultAsset(
                    asset_id=created.id,
                    ordinal=0,
                    mime_type=created.mime_type,
                    download_url=visible.url,
                    available=True,
                )
            ],
        )

    async def _execute_video(
        self,
        task: AigcPipelineTaskAttempt,
    ) -> AigcTaskResult:
        params = AigcVideoExecutionParams.model_validate(task.params)
        input_specs = [
            (
                "first_frame",
                [params.first_frame_asset_id] if params.first_frame_asset_id else [],
                {AssetType.UPLOADED_IMAGE, AssetType.GENERATED_IMAGE},
                "image",
            ),
            (
                "last_frame",
                [params.last_frame_asset_id] if params.last_frame_asset_id else [],
                {AssetType.UPLOADED_IMAGE, AssetType.GENERATED_IMAGE},
                "image",
            ),
            (
                "reference_images",
                params.reference_image_asset_ids,
                {AssetType.UPLOADED_IMAGE, AssetType.GENERATED_IMAGE},
                "image",
            ),
            (
                "reference_videos",
                params.reference_video_asset_ids,
                {
                    AssetType.UPLOADED_VIDEO,
                    AssetType.STORYBOARD_VIDEO,
                    AssetType.FINAL_VIDEO,
                },
                "video",
            ),
            (
                "reference_audios",
                params.reference_audio_asset_ids,
                {AssetType.UPLOADED_AUDIO, AssetType.GENERATED_AUDIO},
                "audio",
            ),
        ]
        urls_by_slot: dict[str, list[str]] = {}
        inspections_by_slot: dict[str, list[MediaInspection]] = {}
        references: list[AigcPipelineTaskAssetReference] = []
        for slot, asset_ids, allowed_types, mime_family in input_specs:
            resolved_urls: list[str] = []
            slot_inspections: list[MediaInspection] = []
            for ordinal, asset_id in enumerate(asset_ids):
                asset = self.repository.get_asset(asset_id)
                if (
                    asset.asset_role != AssetRole.PUBLIC
                    or asset.status != Status.SUCCEEDED
                    or asset.type not in allowed_types
                    or not asset.mime_type
                    or asset.mime_type.split("/", 1)[0].lower() != mime_family
                ):
                    raise ValueError(
                        f"{slot} asset is not an available public {mime_family}"
                    )
                access_url = self.asset_storage.signed_access_url(asset)
                if not access_url:
                    raise ValueError(f"{slot} asset has no accessible object")
                inspection = await self._ensure_media_inspection(
                    asset,
                    ReferenceAssetKind(mime_family),
                )
                if inspection is not None:
                    slot_inspections.append(inspection)
                resolved_urls.append(access_url)
                references.append(
                    AigcPipelineTaskAssetReference(
                        task_id=task.task_id,
                        direction=AigcAssetDirection.INPUT,
                        slot=slot,
                        ordinal=ordinal,
                        asset_id=asset.id,
                    )
                )
            urls_by_slot[slot] = resolved_urls
            inspections_by_slot[slot] = slot_inspections

        if self.media_inspector is not None:
            validate_seedance_media_inputs(
                model=params.model,
                task_type=params.task_type,
                videos=inspections_by_slot["reference_videos"],
                audios=inspections_by_slot["reference_audios"],
            )

        request = SeedanceVideoGenerationRequest(
            model=params.model,
            generation_mode=params.generation_mode,
            task_type=params.task_type,
            prompt=params.prompt,
            first_frame_url=_first_or_none(urls_by_slot["first_frame"]),
            last_frame_url=_first_or_none(urls_by_slot["last_frame"]),
            reference_image_urls=urls_by_slot["reference_images"],
            reference_video_urls=urls_by_slot["reference_videos"],
            reference_audio_urls=urls_by_slot["reference_audios"],
            duration_seconds=params.duration_seconds,
            resolution=params.resolution,
            aspect_ratio=params.aspect_ratio,
            generate_audio=params.generate_audio,
        )
        if references:
            try:
                self.repository.add_aigc_task_assets(references)
            except Exception as exc:
                raise AigcGatewayError(
                    AigcTaskError(
                        code="input_recording_failed",
                        message="AIGC input references could not be recorded",
                        stage="input_recording",
                    ),
                    retryable=True,
                ) from exc

        naming_visual_inputs = [
            *[
                AigcGeneratedMediaVisualInput(type="image", url=url)
                for slot in (
                    "first_frame",
                    "last_frame",
                    "reference_images",
                )
                for url in urls_by_slot[slot]
            ],
            *[
                AigcGeneratedMediaVisualInput(
                    type="video",
                    url=url,
                    fps=0.3,
                )
                for url in urls_by_slot["reference_videos"]
            ],
        ]
        if params.prompt.strip() or naming_visual_inputs:
            generated, naming = await self._generate_with_naming(
                self.generation.generate_seedance_video(request),
                AigcGeneratedMediaNamingRequest(
                    prompt=params.prompt,
                    visual_inputs=naming_visual_inputs,
                ),
            )
        else:
            # Audio-only input has no supported naming context.
            generated = await self.generation.generate_seedance_video(request)
            naming = AigcGeneratedMediaNamingResult(
                status=AigcGeneratedMediaNamingStatus.SKIPPED,
            )
        if (
            generated.type
            not in {
                AssetType.UPLOADED_VIDEO,
                AssetType.STORYBOARD_VIDEO,
                AssetType.FINAL_VIDEO,
            }
            or not generated.mime_type.lower().startswith("video/")
        ):
            raise ValueError("Seedance output is not a video")
        try:
            assets = await self.asset_storage.upload_assets_from_sources(
                self.repository,
                [
                    StoredAssetInput(
                        type=AssetType.STORYBOARD_VIDEO,
                        tool_asset_role=ToolAssetRole.OUTPUT,
                        status=Status.DRAFT,
                        stage=generated.stage,
                        source_url=generated.url,
                        mime_type=generated.mime_type,
                        filename="generated-aigc-video.mp4",
                        metadata={
                            **_safe_video_metadata(generated.metadata),
                            "origin": "aigc",
                            "aigc_role": "output",
                            "pipeline_id": task.pipeline_id,
                            "run_id": task.run_id,
                            "task_id": task.task_id,
                            "node_id": task.node_id,
                            "model": params.model,
                            "generation_mode": params.generation_mode,
                            "task_type": params.task_type,
                            "resolution": request.resolution,
                            "aspect_ratio": request.aspect_ratio,
                            "duration_seconds": request.duration_seconds,
                            "generate_audio": request.generate_audio,
                            "prompt_sha256": hashlib.sha256(
                                params.prompt.encode("utf-8")
                            ).hexdigest(),
                            "executor_version": AIGC_VIDEO_EXECUTOR_VERSION,
                        },
                        naming_context=self._asset_naming_context(task),
                    )
                ],
            )
        except ValueError as exc:
            raise AigcGatewayError(
                AigcTaskError(
                    code="asset_transfer_failed",
                    message="Generated video could not be stored",
                    stage="asset_transfer",
                )
            ) from exc
        except Exception as exc:
            raise AigcGatewayError(
                AigcTaskError(
                    code="asset_transfer_failed",
                    message="Generated video could not be stored",
                    stage="asset_transfer",
                ),
                retryable=True,
            ) from exc
        asset = assets[0]
        try:
            self.repository.add_aigc_task_assets(
                [
                    AigcPipelineTaskAssetReference(
                        task_id=task.task_id,
                        direction=AigcAssetDirection.OUTPUT,
                        slot="video",
                        ordinal=0,
                        asset_id=asset.id,
                    )
                ]
            )
        except Exception as exc:
            self.asset_storage.delete_asset_objects(asset)
            self.repository.delete_tool_asset(asset.id)
            raise AigcGatewayError(
                AigcTaskError(
                    code="asset_transfer_failed",
                    message="Generated video could not be recorded",
                    stage="asset_transfer",
                ),
                retryable=True,
            ) from exc
        last_frame: Asset | None = None
        error_type = "MissingProviderUrl"
        try:
            if generated.last_frame_url and generated.last_frame_url.strip():
                last_frame = (
                    await self.asset_storage.upload_assets_from_sources(
                        self.repository,
                        [
                            StoredAssetInput(
                                type=AssetType.GENERATED_IMAGE,
                                tool_asset_role=ToolAssetRole.OUTPUT,
                                status=Status.DRAFT,
                                stage=Stage.IMAGE,
                                source_url=generated.last_frame_url,
                                mime_type="image/*",
                                detect_image_content=True,
                                metadata={
                                    **_safe_video_metadata(generated.metadata),
                                    "origin": "aigc",
                                    "aigc_role": "video_last_frame",
                                    "operation": "video_last_frame",
                                    "name_variant": "video_last_frame",
                                    "source_video_asset_id": asset.id,
                                    "pipeline_id": task.pipeline_id,
                                    "run_id": task.run_id,
                                    "task_id": task.task_id,
                                    "node_id": task.node_id,
                                    "model": params.model,
                                    "executor_version": AIGC_VIDEO_EXECUTOR_VERSION,
                                },
                                naming_context=self._asset_naming_context(task),
                            )
                        ],
                    )
                )[0]
                self.repository.add_aigc_task_assets(
                    [
                        AigcPipelineTaskAssetReference(
                            task_id=task.task_id,
                            direction=AigcAssetDirection.OUTPUT,
                            slot="last_frame",
                            ordinal=0,
                            asset_id=last_frame.id,
                        )
                    ]
                )
                asset = self.repository.update_asset(
                    asset.id,
                    metadata={
                        **asset.metadata,
                        "last_frame_status": "available",
                        "last_frame_asset_id": last_frame.id,
                    },
                )
        except Exception as exc:
            error_type = type(exc).__name__
            if last_frame is not None:
                self.repository.remove_aigc_task_assets(
                    task.task_id,
                    direction=AigcAssetDirection.OUTPUT,
                    slot="last_frame",
                )
                self.asset_storage.delete_asset_objects(last_frame)
                self.repository.delete_tool_asset(last_frame.id)
                last_frame = None
        if last_frame is None:
            asset = self.repository.update_asset(
                asset.id,
                metadata={
                    **asset.metadata,
                    "last_frame_status": "unavailable",
                    "last_frame_error_type": error_type,
                },
            )
            log_event(
                logger,
                "aigc.video_generation.last_frame_failed",
                outcome="failed",
                pipeline_id=task.pipeline_id,
                run_id=task.run_id,
                node_id=task.node_id,
                task_id=task.task_id,
                error_type=error_type,
                phase="last_frame_transfer",
            )
        return AigcTaskResult(
            kind=AigcResultKind.ASSETS,
            naming=naming,
            assets=[
                AigcResultAsset(
                    asset_id=output.id,
                    ordinal=ordinal,
                    mime_type=output.mime_type,
                    download_url=self.asset_storage.with_access_url(output).url,
                    available=True,
                    metadata=output.metadata,
                )
                for ordinal, output in enumerate(
                    [asset, last_frame] if last_frame is not None else [asset]
                )
            ],
        )

    async def _execute_multi_track(
        self,
        task: AigcPipelineTaskAttempt,
    ) -> AigcTaskResult:
        raw_project = task.params.get("project")
        raw_sources = task.params.get("resolved_sources")
        if not isinstance(raw_project, Mapping) or not isinstance(
            raw_sources,
            Mapping,
        ):
            raise ValueError("multi-track task snapshot is invalid")
        project = MultiTrackEditConfig.model_validate(raw_project)
        project_issues = validate_multi_track_edit_config(project)
        if project_issues:
            issue = project_issues[0]
            raise AigcGatewayError(
                AigcTaskError(
                    code=issue.code,
                    message=f"{issue.message} at {issue.path}",
                    stage="validate",
                )
            )
        resolved_sources = {
            str(element_id): value
            for element_id, value in raw_sources.items()
            if isinstance(value, Mapping)
        }

        allowed_types = {
            "video": {
                AssetType.UPLOADED_VIDEO,
                AssetType.STORYBOARD_VIDEO,
                AssetType.FINAL_VIDEO,
            },
            "image": {
                AssetType.UPLOADED_IMAGE,
                AssetType.GENERATED_IMAGE,
            },
            "audio": {AssetType.UPLOADED_AUDIO, AssetType.GENERATED_AUDIO},
            "subtitle": {AssetType.SUBTITLE},
        }
        input_asset_ids: dict[str, list[str]] = {
            "video": [],
            "image": [],
            "audio": [],
            "subtitle": [],
        }
        resolved_assets = {}
        for track in project.tracks:
            for element in track.elements:
                source = resolved_sources.get(element.id)
                if source is None or source.get("type") != element.type:
                    raise ValueError(
                        f"multi-track element '{element.id}' source is invalid"
                    )
                if element.type == "text":
                    text = source.get("text")
                    if not isinstance(text, str) or not text.strip():
                        raise ValueError(
                            f"multi-track element '{element.id}' text is invalid"
                        )
                    continue
                asset_id = source.get("asset_id")
                if not isinstance(asset_id, str) or not asset_id:
                    raise ValueError(
                        f"multi-track element '{element.id}' asset is invalid"
                    )
                asset = self.repository.get_asset(asset_id)
                if (
                    asset.asset_role != AssetRole.PUBLIC
                    or asset.status != Status.SUCCEEDED
                    or asset.type not in allowed_types[element.type]
                ):
                    raise ValueError(
                        f"multi-track element '{element.id}' asset is unavailable"
                    )
                if element.type in {"video", "audio"} and element.source_trim:
                    source_duration_ms = _asset_duration_ms(asset)
                    if (
                        source_duration_ms is not None
                        and element.source_trim.end_ms > source_duration_ms
                    ):
                        raise ValueError(
                            f"multi-track element '{element.id}' source trim "
                            "exceeds asset duration"
                        )
                resolved_assets[element.id] = asset
                if asset.id not in input_asset_ids[element.type]:
                    input_asset_ids[element.type].append(asset.id)

        provider_tracks: list[list[dict[str, object]]] = []
        for track in project.tracks:
            if track.hidden:
                continue
            provider_elements: list[dict[str, object]] = []
            for element in track.elements:
                source = resolved_sources.get(element.id)
                if source is None or source.get("type") != element.type:
                    raise ValueError(
                        f"multi-track element '{element.id}' source is invalid"
                    )
                rendered = deepcopy(
                    element.model_dump(
                        mode="json",
                        exclude_none=True,
                        exclude={"id", "source", "inline_text", "asset_id"},
                    )
                )
                _map_mediakit_visual_fields(
                    rendered,
                    kind=element.type,
                )
                target_time = rendered.get("target_time")
                if isinstance(target_time, dict):
                    rendered["target_time"] = [
                        target_time["start_ms"],
                        target_time["end_ms"],
                    ]
                source_trim = rendered.get("source_trim")
                if isinstance(source_trim, dict):
                    rendered["source_trim"] = [
                        source_trim["start_ms"],
                        source_trim["end_ms"],
                    ]
                if element.type == "text":
                    rendered["text"] = source["text"]
                else:
                    asset = resolved_assets[element.id]
                    access_url = self.asset_storage.signed_access_url(asset)
                    parsed = urlsplit(access_url or "")
                    if (
                        parsed.scheme not in {"http", "https"}
                        or not parsed.netloc
                    ):
                        raise ValueError(
                            f"multi-track element '{element.id}' has no accessible asset"
                        )
                    if element.type == "subtitle":
                        rendered["text"] = access_url
                    else:
                        rendered["source"] = access_url
                if track.muted and "volume" in rendered:
                    rendered["volume"] = 0
                provider_elements.append(rendered)
            if provider_elements:
                provider_tracks.append(provider_elements)

        if not provider_tracks:
            raise ValueError("multi-track project has no visible elements")

        provider_tracks.reverse()

        client = self.multitrack_client_factory()
        submitted = await client.submit(
            project={
                "canvas": project.canvas.model_dump(
                    mode="json",
                    exclude={"mode"},
                    exclude_none=True,
                ),
                "track": provider_tracks,
                "output": project.output.model_dump(mode="json"),
            },
            idempotency_key=task.task_id,
        )
        completed = await client.poll(
            task_id=submitted.task_id,
            timeout_seconds=self.multitrack_timeout_seconds,
            poll_interval_seconds=self.multitrack_poll_interval_seconds,
        )
        if completed.output_video_url is None:
            raise ValueError("multi-track provider output is missing")

        visible_tracks = [track for track in project.tracks if not track.hidden]
        duration_ms = max(
            element.target_time.end_ms
            for track in visible_tracks
            for element in track.elements
        )
        transforms = [
            element.transform
            for track in visible_tracks
            for element in track.elements
            if hasattr(element, "transform")
        ]
        width = project.canvas.width or max(
            (
                math.ceil(transform.x + transform.width)
                for transform in transforms
            ),
            default=1920,
        )
        height = project.canvas.height or max(
            (
                math.ceil(transform.y + transform.height)
                for transform in transforms
            ),
            default=1080,
        )
        try:
            output = await self.asset_storage.store_aigc_multitrack_video(
                self.repository,
                AigcMultiTrackAssetInput(
                    source_url=completed.output_video_url,
                    pipeline_id=task.pipeline_id,
                    run_id=task.run_id,
                    node_id=task.node_id,
                    task_id=task.task_id,
                    input_asset_ids={
                        slot: tuple(asset_ids)
                        for slot, asset_ids in input_asset_ids.items()
                    },
                    provider_task_id=completed.task_id,
                    provider_request_id=(
                        completed.request_id or submitted.request_id
                    ),
                    canvas=project.canvas.model_dump(mode="json"),
                    tracks=[
                        track.model_dump(mode="json")
                        for track in project.tracks
                    ],
                    duration_ms=duration_ms,
                    width=width,
                    height=height,
                    fps=project.output.fps,
                    executor_version=AIGC_MULTITRACK_EXECUTOR_VERSION,
                    naming_context=self._asset_naming_context(task),
                ),
            )
        except Exception as exc:
            raise AigcGatewayError(
                AigcTaskError(
                    code="asset_transfer_failed",
                    message="Multi-track video could not be stored",
                    request_id=completed.request_id or completed.task_id,
                    stage="asset_transfer",
                ),
                retryable=True,
            ) from exc

        visible = self.asset_storage.with_access_url(output)
        return AigcTaskResult(
            kind=AigcResultKind.ASSETS,
            assets=[
                AigcResultAsset(
                    asset_id=output.id,
                    ordinal=0,
                    mime_type=output.mime_type,
                    download_url=visible.url,
                    available=True,
                    metadata={
                        key: output.metadata[key]
                        for key in (
                            "provider",
                            "operation",
                            "provider_task_id",
                            "provider_request_id",
                            "track_count",
                            "element_count",
                            "duration_ms",
                            "width",
                            "height",
                            "fps",
                            "executor_version",
                        )
                        if key in output.metadata
                    },
                )
            ],
        )

    async def _execute_video_enhancement(
        self,
        task: AigcPipelineTaskAttempt,
    ) -> AigcTaskResult:
        params = AigcVideoEnhancementExecutionParams.model_validate(task.params)
        asset = self.repository.get_asset(params.input_asset_id)
        if (
            asset.asset_role != AssetRole.PUBLIC
            or asset.status != Status.SUCCEEDED
            or asset.type
            not in {
                AssetType.UPLOADED_VIDEO,
                AssetType.STORYBOARD_VIDEO,
                AssetType.FINAL_VIDEO,
            }
            or not asset.mime_type
            or not asset.mime_type.lower().startswith("video/")
        ):
            raise ValueError(
                "video enhancement input is not an available public video"
            )
        access_url = self.asset_storage.signed_access_url(asset)
        parsed_url = urlsplit(access_url or "")
        if (
            parsed_url.scheme not in {"http", "https"}
            or not parsed_url.netloc
        ):
            raise ValueError("video enhancement input has no accessible object")

        inspection = await self._ensure_media_inspection(
            asset,
            ReferenceAssetKind.VIDEO,
        )
        if inspection is None:
            raise MediaInspectionError(
                "video enhancement input could not be inspected"
            )
        _validate_video_enhancement_inspection(inspection)
        if inspection.duration_seconds is None:
            raise MediaInspectionError(
                "video enhancement input duration is unavailable"
            )
        try:
            params.validate_input_duration(inspection.duration_seconds)
        except ValueError as exc:
            raise MediaInspectionError(str(exc)) from exc

        try:
            self.repository.add_aigc_task_assets(
                [
                    AigcPipelineTaskAssetReference(
                        task_id=task.task_id,
                        direction=AigcAssetDirection.INPUT,
                        slot="video",
                        ordinal=0,
                        asset_id=asset.id,
                    )
                ]
            )
        except Exception as exc:
            raise AigcGatewayError(
                AigcTaskError(
                    code="input_recording_failed",
                    message="AIGC input references could not be recorded",
                    stage="input_recording",
                ),
                retryable=True,
            ) from exc

        client = self.video_enhancement_client_factory()
        submitted = await client.submit(
            video_url=access_url,
            idempotency_key=f"{task.pipeline_id}:{task.run_id}:{task.node_id}",
            tool_version=params.tool_version,
            scene=params.scene,
            enhance_style=params.enhance_style,
            resolution=params.resolution,
            resolution_limit=params.resolution_limit,
            fps=params.fps,
            bitrate_level=params.bitrate_level,
            bitrate=params.bitrate,
            bit_depth=params.bit_depth,
        )
        completed = await client.poll(
            task_id=submitted.task_id,
            timeout_seconds=self.video_enhancement_timeout_seconds,
            poll_interval_seconds=self.video_enhancement_poll_interval_seconds,
        )
        assert completed.output_video_url is not None
        try:
            output = await self.asset_storage.store_aigc_video_enhancement(
                self.repository,
                AigcVideoEnhancementAssetInput(
                    source_url=completed.output_video_url,
                    pipeline_id=task.pipeline_id,
                    run_id=task.run_id,
                    node_id=task.node_id,
                    task_id=task.task_id,
                    input_asset_id=asset.id,
                    provider_task_id=completed.task_id,
                    provider_request_id=(
                        completed.request_id or submitted.request_id
                    ),
                    tool_version=completed.tool_version or params.tool_version,
                    scene=params.scene,
                    enhance_style=params.enhance_style,
                    resolution_mode=params.resolution_mode,
                    resolution=completed.resolution or params.resolution,
                    resolution_limit=params.resolution_limit,
                    fps=completed.fps if completed.fps is not None else params.fps,
                    bitrate_mode=params.bitrate_mode,
                    bitrate_level=params.bitrate_level,
                    bitrate=params.bitrate,
                    bit_depth=params.bit_depth,
                    duration_seconds=completed.duration_seconds,
                    executor_version=AIGC_VIDEO_ENHANCEMENT_EXECUTOR_VERSION,
                    naming_context=self._asset_naming_context(task),
                ),
            )
        except Exception as exc:
            raise AigcGatewayError(
                AigcTaskError(
                    code="asset_transfer_failed",
                    message="Enhanced video could not be stored",
                    request_id=completed.request_id or completed.task_id,
                    stage="asset_transfer",
                ),
                retryable=True,
            ) from exc

        visible = self.asset_storage.with_access_url(output)
        return AigcTaskResult(
            kind=AigcResultKind.ASSETS,
            assets=[
                AigcResultAsset(
                    asset_id=output.id,
                    ordinal=0,
                    mime_type=output.mime_type,
                    download_url=visible.url,
                    available=True,
                    metadata={
                        key: output.metadata[key]
                        for key in (
                            "resolution",
                            "fps",
                            "duration_seconds",
                            "tool_version",
                            "bit_depth",
                        )
                        if key in output.metadata
                    },
                )
            ],
        )

    async def _execute_video_face_blur(
        self,
        task: AigcPipelineTaskAttempt,
    ) -> AigcTaskResult:
        params = AigcVideoFaceBlurExecutionParams.model_validate(task.params)
        asset = self.repository.get_asset(params.input_asset_id)
        if (
            asset.asset_role != AssetRole.PUBLIC
            or asset.status != Status.SUCCEEDED
            or asset.type
            not in {
                AssetType.UPLOADED_VIDEO,
                AssetType.STORYBOARD_VIDEO,
                AssetType.FINAL_VIDEO,
            }
            or not asset.mime_type
            or not asset.mime_type.lower().startswith("video/")
        ):
            raise ValueError(
                "video face blur input is not an available public video"
            )
        access_url = self.asset_storage.signed_access_url(asset)
        parsed_url = urlsplit(access_url or "")
        if parsed_url.scheme not in {"http", "https"} or not parsed_url.netloc:
            raise ValueError("video face blur input has no accessible object")

        inspection = await self._ensure_media_inspection(
            asset,
            ReferenceAssetKind.VIDEO,
        )
        if inspection is None:
            raise MediaInspectionError(
                "video face blur input could not be inspected"
            )
        _validate_video_face_blur_inspection(inspection)

        try:
            self.repository.add_aigc_task_assets(
                [
                    AigcPipelineTaskAssetReference(
                        task_id=task.task_id,
                        direction=AigcAssetDirection.INPUT,
                        slot="video",
                        ordinal=0,
                        asset_id=asset.id,
                    )
                ]
            )
        except Exception as exc:
            raise AigcGatewayError(
                AigcTaskError(
                    code="input_recording_failed",
                    message="AIGC input references could not be recorded",
                    stage="input_recording",
                ),
                retryable=True,
            ) from exc

        client = self.face_blur_client_factory()
        submitted = await client.submit(
            video_url=access_url,
            mask_mode=params.mask_mode,
            mask_strength=params.mask_strength,
            client_token=_face_blur_client_token(task),
        )
        self.repository.update_aigc_task_attempt(task.task_id, progress=10)
        completed = await self._poll_face_blur(client, task, submitted)
        assert completed.output_video_url is not None
        try:
            output = await self.asset_storage.store_aigc_video_face_blur(
                self.repository,
                AigcVideoFaceBlurAssetInput(
                    source_url=completed.output_video_url,
                    pipeline_id=task.pipeline_id,
                    run_id=task.run_id,
                    node_id=task.node_id,
                    task_id=task.task_id,
                    input_asset_id=asset.id,
                    provider_task_id=completed.task_id,
                    provider_request_id=(
                        completed.request_id or submitted.request_id
                    ),
                    mask_mode=params.mask_mode,
                    mask_strength=params.mask_strength,
                    duration_seconds=completed.duration_seconds,
                    executor_version=AIGC_VIDEO_FACE_BLUR_EXECUTOR_VERSION,
                    naming_context=self._asset_naming_context(task),
                ),
            )
        except Exception as exc:
            try:
                self.repository.remove_aigc_task_assets(task.task_id)
            except Exception:
                pass
            raise AigcGatewayError(
                AigcTaskError(
                    code="asset_transfer_failed",
                    message="Face-blurred video could not be stored",
                    request_id=completed.request_id or completed.task_id,
                    stage="asset_transfer",
                ),
                retryable=True,
            ) from exc

        visible = self.asset_storage.with_access_url(output)
        return AigcTaskResult(
            kind=AigcResultKind.ASSETS,
            assets=[
                AigcResultAsset(
                    asset_id=output.id,
                    ordinal=0,
                    mime_type=output.mime_type,
                    download_url=visible.url,
                    available=True,
                    metadata={
                        key: output.metadata[key]
                        for key in (
                            "provider_task_id",
                            "provider_request_id",
                            "duration_seconds",
                            "mask_mode",
                            "mask_strength",
                        )
                        if key in output.metadata
                    },
                )
            ],
        )

    async def _execute_video_subtitle_extraction(
        self,
        task: AigcPipelineTaskAttempt,
    ) -> AigcTaskResult:
        params = AigcVideoSubtitleExecutionParams.model_validate(task.params)
        asset = self.repository.get_asset(params.input_asset_id)
        if (
            asset.asset_role != AssetRole.PUBLIC
            or asset.status != Status.SUCCEEDED
            or asset.type
            not in {
                AssetType.UPLOADED_VIDEO,
                AssetType.STORYBOARD_VIDEO,
                AssetType.FINAL_VIDEO,
            }
            or not asset.mime_type
            or not asset.mime_type.lower().startswith("video/")
        ):
            raise ValueError(
                "video subtitle extraction input is not an available public video"
            )
        access_url = self.asset_storage.signed_access_url(asset)
        parsed_url = urlsplit(access_url or "")
        if parsed_url.scheme not in {"http", "https"} or not parsed_url.netloc:
            raise ValueError(
                "video subtitle extraction input has no accessible object"
            )
        inspection = await self._ensure_media_inspection(
            asset,
            ReferenceAssetKind.VIDEO,
        )
        if inspection is None:
            raise MediaInspectionError(
                "video subtitle extraction input could not be inspected"
            )
        _validate_video_ocr_inspection(inspection)
        try:
            self.repository.add_aigc_task_assets(
                [
                    AigcPipelineTaskAssetReference(
                        task_id=task.task_id,
                        direction=AigcAssetDirection.INPUT,
                        slot="video",
                        ordinal=0,
                        asset_id=asset.id,
                    )
                ]
            )
        except Exception as exc:
            raise AigcGatewayError(
                AigcTaskError(
                    code="input_recording_failed",
                    message="AIGC input references could not be recorded",
                    stage="input_recording",
                ),
                retryable=True,
            ) from exc

        client = self.video_ocr_client_factory()
        submitted = await client.submit(
            video_url=access_url,
            mode=params.mode,
            client_token=_video_ocr_client_token(task),
        )
        self.repository.update_aigc_task_attempt(task.task_id, progress=10)
        completed = await client.poll(
            task_id=submitted.task_id,
            timeout_seconds=self.video_ocr_timeout_seconds,
            poll_interval_seconds=self.video_ocr_poll_interval_seconds,
        )
        srt_text = segments_to_srt(completed.segments)
        common_metadata = {
            "provider": "mediakit",
            "operation": "video_ocr",
            "mode": params.mode,
            "segment_count": len(completed.segments),
            "duration_seconds": completed.duration_seconds,
            "provider_task_id": completed.task_id,
            "provider_request_id": (
                completed.request_id or submitted.request_id
            ),
            "discarded_segment_count": completed.discarded_segment_count,
        }
        if not srt_text:
            return AigcTaskResult(
                kind=AigcResultKind.NONE,
                metadata={
                    **common_metadata,
                    "empty": True,
                },
            )
        try:
            output = self.asset_storage.store_aigc_video_subtitles(
                self.repository,
                AigcVideoSubtitleAssetInput(
                    srt_text=srt_text,
                    pipeline_id=task.pipeline_id,
                    run_id=task.run_id,
                    node_id=task.node_id,
                    task_id=task.task_id,
                    input_asset_id=asset.id,
                    provider_task_id=completed.task_id,
                    provider_request_id=(
                        completed.request_id or submitted.request_id
                    ),
                    segment_count=len(completed.segments),
                    duration_seconds=completed.duration_seconds,
                    executor_version=(
                        AIGC_VIDEO_SUBTITLE_EXTRACTION_EXECUTOR_VERSION
                    ),
                    naming_context=self._asset_naming_context(task),
                ),
            )
        except Exception as exc:
            try:
                self.repository.remove_aigc_task_assets(task.task_id)
            except Exception:
                pass
            raise AigcGatewayError(
                AigcTaskError(
                    code="asset_storage_failed",
                    message="Extracted subtitles could not be stored",
                    request_id=completed.request_id or completed.task_id,
                    stage="asset_storage",
                ),
                retryable=True,
            ) from exc
        visible = self.asset_storage.with_access_url(output)
        return AigcTaskResult(
            kind=AigcResultKind.ASSETS,
            metadata=common_metadata,
            assets=[
                AigcResultAsset(
                    asset_id=output.id,
                    ordinal=0,
                    mime_type=output.mime_type,
                    download_url=visible.url,
                    available=True,
                    metadata={
                        key: output.metadata[key]
                        for key in (
                            "provider",
                            "operation",
                            "mode",
                            "segment_count",
                            "duration_seconds",
                            "provider_task_id",
                            "provider_request_id",
                            "discarded_segment_count",
                        )
                        if key in output.metadata
                    },
                )
            ],
        )

    async def _poll_face_blur(
        self,
        client: FaceBlurVideoClient,
        task: AigcPipelineTaskAttempt,
        submitted: FaceBlurVideoTask,
    ) -> FaceBlurVideoTask:
        if submitted.status is FaceBlurTaskStatus.SUCCEEDED:
            return submitted
        try:
            async with asyncio.timeout(self.face_blur_timeout_seconds):
                while True:
                    await asyncio.sleep(self.face_blur_poll_interval_seconds)
                    remote = await client.get_task(task_id=submitted.task_id)
                    if remote.status is FaceBlurTaskStatus.SUCCEEDED:
                        return remote
                    self.repository.update_aigc_task_attempt(
                        task.task_id,
                        progress=(
                            25
                            if remote.status is FaceBlurTaskStatus.QUEUED
                            else 50
                        ),
                    )
        except TimeoutError as exc:
            raise AigcGatewayError(
                AigcTaskError(
                    code="timeout",
                    message="MediaKit face blur polling timed out.",
                    request_id=submitted.request_id or submitted.task_id,
                    stage="poll",
                ),
                retryable=True,
            ) from exc

    async def _ensure_media_inspection(
        self,
        asset,
        kind: ReferenceAssetKind,
    ) -> MediaInspection | None:
        if self.media_inspector is None:
            return None
        existing = MediaInspection.from_metadata(
            kind,
            asset.mime_type,
            asset.metadata,
        )
        if existing is not None:
            return existing
        content = await self.asset_storage.read_asset_content(asset)
        filename = asset.metadata.get("name")
        inspection = await self.media_inspector.inspect(
            kind,
            content,
            filename=filename if isinstance(filename, str) else None,
            mime_type=asset.mime_type,
        )
        self.repository.update_asset(
            asset.id,
            mime_type=inspection.mime_type,
            size_bytes=len(content),
            metadata={**asset.metadata, **inspection.metadata()},
        )
        return inspection


def _map_mediakit_visual_fields(
    rendered: dict[str, object],
    *,
    kind: str,
) -> None:
    transform = rendered.pop("transform", None)
    if isinstance(transform, dict):
        extra = rendered.setdefault("extra", [])
        if not isinstance(extra, list):
            raise ValueError("multi-track element extra filters are invalid")
        extra.append(
            {
                "type": "transform",
                "pos_x": round(float(transform["x"])),
                "pos_y": round(float(transform["y"])),
                "width": max(1, round(float(transform["width"]))),
                "height": max(1, round(float(transform["height"]))),
                "rotation": round(float(transform.get("rotation", 0))),
            }
        )

    if kind not in {"text", "subtitle"}:
        return
    style = rendered.pop("style", None)
    if not isinstance(style, dict):
        return
    font_type = style.get("font_type")
    if font_type:
        rendered["font_type"] = font_type
    rendered.update(
        {
            "font_size": max(1, round(float(style["font_size"]))),
            "font_color": style["color"],
            "bold": style["bold"],
            "italic": style["italic"],
            "underline": style["underline"],
            "background_color": style["background_color"],
        }
    )


@dataclass(frozen=True)
class _DecompositionImageInfo:
    width: int
    height: int
    mime_type: str
    has_alpha: bool


def _validate_layer_composite_source(
    layer_set: AigcLayerSet,
    replacement: AigcEditedLayer,
) -> AigcLayer:
    if (
        replacement.layer_set_id != layer_set.id
        or replacement.layer_set_version != layer_set.version
        or replacement.layer_set_digest != layer_set.digest
    ):
        raise ValueError("edited layer source does not match the layer set")
    source_layer = next(
        (layer for layer in layer_set.layers if layer.id == replacement.layer_id),
        None,
    )
    if source_layer is None:
        raise ValueError("edited layer does not exist in the layer set")
    source_size = (
        source_layer.bbox_absolute[2] - source_layer.bbox_absolute[0],
        source_layer.bbox_absolute[3] - source_layer.bbox_absolute[1],
    )
    replacement_size = (
        replacement.bbox_absolute[2] - replacement.bbox_absolute[0],
        replacement.bbox_absolute[3] - replacement.bbox_absolute[1],
    )
    if source_size != replacement_size:
        raise ValueError("edited layer pixel dimensions do not match")
    return source_layer


def _validate_composite_asset(asset: Asset, *, base: bool = False) -> None:
    allowed_roles = (
        {AssetRole.INTERNAL_BASE, AssetRole.INTERNAL_LAYER}
        if base
        else {AssetRole.INTERNAL_LAYER}
    )
    allowed_mime_types = {"image/png", "image/jpeg"} if base else {"image/png"}
    if (
        asset.asset_role not in allowed_roles
        or asset.status != Status.SUCCEEDED
        or asset.type != AssetType.GENERATED_IMAGE
        or asset.mime_type not in allowed_mime_types
        or not asset.object_key
    ):
        raise ValueError("layer composite asset is invalid or unavailable")


def _aigc_layer_composite_asset(
    *,
    asset_storage: AssetStorageService,
    task: AigcPipelineTaskAttempt,
    layer_set: AigcLayerSet,
    content: bytes,
    naming_context: AigcAssetNamingContext,
) -> AssetCreate:
    asset = AssetCreate(
        tool_asset_role=ToolAssetRole.OUTPUT,
        type=AssetType.GENERATED_IMAGE,
        asset_role=AssetRole.PUBLIC,
        status=Status.SUCCEEDED,
        stage=Stage.IMAGE,
        mime_type="image/png",
        size_bytes=len(content),
        source_task_id=None,
        metadata={
            "origin": "aigc",
            "aigc_role": "layer_composite",
            "operation": "layer_composite",
            "pipeline_id": task.pipeline_id,
            "run_id": task.run_id,
            "task_id": task.task_id,
            "node_id": task.node_id,
            "layer_set_id": layer_set.id,
            "parent_layer_set_id": layer_set.parent_layer_set_id,
            "layer_set_version": layer_set.version,
            "layer_set_digest": layer_set.digest,
            "width": layer_set.canvas_width,
            "height": layer_set.canvas_height,
            "size": f"{layer_set.canvas_width}x{layer_set.canvas_height}",
            "format": "png",
            "model": f"Pillow {Image.__version__}",
            "executor_version": AIGC_LAYER_EXECUTOR_VERSION,
            **aigc_output_name_metadata(
                naming_context,
                mime_type="image/png",
            ),
            "storage_provider": "tos",
        },
    )
    object_key = asset_storage.generate_object_key(
        asset_id=asset.id,
        asset_type=asset.type,
        stage=asset.stage,
        mime_type=asset.mime_type,
    )
    return asset.model_copy(
        update={
            "object_key": object_key,
            "url": asset_storage.url_for_key(object_key),
        },
        deep=True,
    )


def _source_layer_alpha(
    content: bytes,
    *,
    target_width: int,
    target_height: int,
) -> Image.Image:
    if target_width <= 0 or target_height <= 0:
        raise ValueError("image layer bbox dimensions are invalid")
    try:
        with Image.open(io.BytesIO(content)) as source:
            source.load()
            if source.format != "PNG":
                raise ValueError("image layer source must be PNG")
            if "A" not in source.getbands() and "transparency" not in source.info:
                raise ValueError("image layer source must contain alpha")
            if source.size != (target_width, target_height):
                raise ValueError("image layer source dimensions do not match its bbox")
            return source.convert("RGBA").getchannel("A")
    except (UnidentifiedImageError, OSError) as exc:
        raise ValueError("image layer source cannot be decoded") from exc


def _normalize_edited_layer_content(
    downloaded: DownloadedAsset,
    *,
    source_content: bytes,
    target_width: int,
    target_height: int,
) -> DownloadedAsset:
    source_alpha = _source_layer_alpha(
        source_content,
        target_width=target_width,
        target_height=target_height,
    )
    try:
        with Image.open(io.BytesIO(downloaded.content)) as generated:
            generated.load()
            if generated.format not in {"PNG", "JPEG"}:
                raise ValueError("edited image must be PNG or JPEG")
            has_alpha = (
                "A" in generated.getbands() or "transparency" in generated.info
            )
            resized = generated.convert("RGBA").resize(
                (target_width, target_height),
                Image.Resampling.LANCZOS,
            )
    except (UnidentifiedImageError, OSError) as exc:
        raise ValueError("edited image cannot be decoded") from exc

    if has_alpha:
        resized.putalpha(
            ImageChops.multiply(resized.getchannel("A"), source_alpha)
        )
    else:
        resized.putalpha(source_alpha)
    output = io.BytesIO()
    resized.save(output, format="PNG", optimize=True)
    normalized = DownloadedAsset(output.getvalue(), "image/png")
    info = _inspect_decomposition_image(
        normalized,
        label="edited layer",
        require_alpha=True,
    )
    if (info.width, info.height) != (target_width, target_height):
        raise ValueError("edited image could not be normalized to its bbox")
    return normalized


def _aigc_edited_layer_asset(
    *,
    asset_storage: AssetStorageService,
    task: AigcPipelineTaskAttempt,
    layer: AigcImageLayer,
    source_asset_id: str,
    content: bytes,
    provider_metadata: dict[str, str | int | float | bool | None],
) -> AssetCreate:
    asset = AssetCreate(
        tool_asset_role=ToolAssetRole.OUTPUT,
        type=AssetType.GENERATED_IMAGE,
        asset_role=AssetRole.INTERNAL_LAYER,
        status=Status.DRAFT,
        stage=Stage.IMAGE,
        mime_type="image/png",
        size_bytes=len(content),
        source_task_id=None,
        metadata={
            **provider_metadata,
            "origin": "aigc",
            "aigc_role": "edited_layer",
            "pipeline_id": task.pipeline_id,
            "run_id": task.run_id,
            "task_id": task.task_id,
            "node_id": task.node_id,
            "layer_set_id": layer.layer_set_id,
            "layer_set_version": layer.layer_set_version,
            "layer_set_digest": layer.layer_set_digest,
            "layer_id": layer.layer_id,
            "source_asset_id": source_asset_id,
            "executor_version": AIGC_IMAGE_EXECUTOR_VERSION,
            "storage_provider": "tos",
        },
    )
    object_key = asset_storage.generate_object_key(
        asset_id=asset.id,
        asset_type=asset.type,
        stage=asset.stage,
        mime_type="image/png",
    )
    return asset.model_copy(
        update={
            "object_key": object_key,
            "url": asset_storage.url_for_key(object_key),
        },
        deep=True,
    )


def _inspect_decomposition_image(
    downloaded: DownloadedAsset,
    *,
    label: str,
    require_alpha: bool = False,
    enforce_input_limits: bool = False,
) -> _DecompositionImageInfo:
    if not downloaded.content or len(downloaded.content) >= MAX_LAYER_IMAGE_BYTES:
        raise ValueError(f"{label} image must be smaller than 30 MB")
    if downloaded.mime_type not in {"image/png", "image/jpeg"}:
        raise ValueError(f"{label} image must be PNG or JPEG")
    try:
        with Image.open(io.BytesIO(downloaded.content)) as image:
            image.load()
            width, height = image.size
            actual_format = (image.format or "").upper()
            has_alpha = "A" in image.getbands() or "transparency" in image.info
    except (UnidentifiedImageError, OSError, ValueError) as exc:
        raise ValueError(f"{label} image cannot be decoded") from exc
    expected_format = "PNG" if downloaded.mime_type == "image/png" else "JPEG"
    if actual_format != expected_format:
        raise ValueError(f"{label} image content does not match its MIME type")
    if width <= 0 or height <= 0:
        raise ValueError(f"{label} image dimensions are invalid")
    if enforce_input_limits:
        pixels = width * height
        if not MIN_LAYER_IMAGE_PIXELS <= pixels <= MAX_LAYER_IMAGE_PIXELS:
            raise ValueError(
                "source image pixel count is outside the supported range"
            )
        ratio = width / height
        if not 1 / 16 <= ratio <= 16:
            raise ValueError(
                "source image aspect ratio is outside the supported range"
            )
    if require_alpha and (
        downloaded.mime_type != "image/png" or not has_alpha
    ):
        raise ValueError("decomposed layers must be PNG images with alpha")
    return _DecompositionImageInfo(
        width=width,
        height=height,
        mime_type=downloaded.mime_type,
        has_alpha=has_alpha,
    )


def _validate_decomposition_result(result: LayerDecompositionResult) -> None:
    if not 1 <= len(result.layers) <= 16:
        raise ValueError("layer decomposition requires between 1 and 16 layers")
    indexes = [layer.z_index for layer in result.layers]
    if indexes != list(range(1, len(result.layers) + 1)):
        raise ValueError(
            "layer decomposition layers must have continuous z_index values"
        )


def _aigc_internal_layer_asset(
    *,
    asset_storage: AssetStorageService,
    task: AigcPipelineTaskAttempt,
    layer_set_id: str,
    source_asset_id: str,
    z_index: int,
    mime_type: str,
    content: bytes,
) -> AssetCreate:
    asset = AssetCreate(
        tool_asset_role=ToolAssetRole.OUTPUT,
        type=AssetType.GENERATED_IMAGE,
        asset_role=AssetRole.INTERNAL_LAYER,
        status=Status.SUCCEEDED,
        stage=Stage.IMAGE,
        mime_type=mime_type,
        size_bytes=len(content),
        source_task_id=None,
        metadata={
            "origin": "aigc",
            "aigc_role": "layer_base" if z_index == 0 else "layer",
            "pipeline_id": task.pipeline_id,
            "run_id": task.run_id,
            "task_id": task.task_id,
            "node_id": task.node_id,
            "layer_set_id": layer_set_id,
            "source_asset_id": source_asset_id,
            "z_index": z_index,
            "executor_version": AIGC_IMAGE_EXECUTOR_VERSION,
            "storage_provider": "tos",
        },
    )
    object_key = asset_storage.generate_object_key(
        asset_id=asset.id,
        asset_type=asset.type,
        stage=asset.stage,
        mime_type=mime_type,
    )
    return asset.model_copy(
        update={
            "object_key": object_key,
            "url": asset_storage.url_for_key(object_key),
        },
        deep=True,
    )


def _layer_set_digest(
    *,
    source_asset_id: str,
    base_asset_id: str,
    canvas_width: int,
    canvas_height: int,
    layers: list[AigcLayer],
) -> str:
    payload = {
        "source_asset_id": source_asset_id,
        "base_asset_id": base_asset_id,
        "canvas_width": canvas_width,
        "canvas_height": canvas_height,
        "layers": [
            layer.model_dump(mode="json")
            for layer in sorted(layers, key=lambda item: item.z_index)
        ],
    }
    return hashlib.sha256(
        json.dumps(
            payload,
            ensure_ascii=False,
            sort_keys=True,
            separators=(",", ":"),
        ).encode("utf-8")
    ).hexdigest()


def _text_digest(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _first_or_none(values: list[str]) -> str | None:
    return values[0] if values else None


def _is_retryable_provider_code(code: str) -> bool:
    normalized = code.replace("-", "_").casefold()
    return (
        normalized
        in {
            "429",
            "rate_limit",
            "ratelimit",
            "internal_error",
            "timeout",
            "tasktimeout",
            "service_unavailable",
            "serviceunavailable",
        }
        or normalized.startswith("5")
    )


def _is_retryable_mediakit_error(
    error: (
        MediaKitVideoEnhancementError
        | MediaKitMultiTrackError
        | MediaKitVideoOcrError
    ),
) -> bool:
    return (
        error.code
        in {
            "network_error",
            "request_timeout",
            "poll_timeout",
        }
        or error.status_code in {408, 409, 425, 429}
        or (
            error.status_code is not None
            and 500 <= error.status_code <= 599
        )
        or (
            error.provider_code is not None
            and _is_retryable_provider_code(error.provider_code)
        )
    )


def _asset_duration_ms(asset: Asset) -> int | None:
    duration_ms = asset.metadata.get("duration_ms")
    if (
        isinstance(duration_ms, (int, float))
        and not isinstance(duration_ms, bool)
        and math.isfinite(duration_ms)
        and duration_ms >= 0
    ):
        return round(duration_ms)
    for key in ("duration_seconds", "duration"):
        duration_seconds = asset.metadata.get(key)
        if (
            isinstance(duration_seconds, (int, float))
            and not isinstance(duration_seconds, bool)
            and math.isfinite(duration_seconds)
            and duration_seconds >= 0
        ):
            return round(duration_seconds * 1000)
    return None


def _validate_video_enhancement_inspection(
    inspection: MediaInspection,
) -> None:
    if inspection.width is None or inspection.height is None:
        raise MediaInspectionError(
            "video enhancement input dimensions are unavailable"
        )
    short_edge = min(inspection.width, inspection.height)
    long_edge = max(inspection.width, inspection.height)
    if not (
        VIDEO_ENHANCEMENT_MIN_SHORT_EDGE
        <= short_edge
        <= VIDEO_ENHANCEMENT_MAX_SHORT_EDGE
    ):
        raise MediaInspectionError(
            "video enhancement input short edge must be between 360 and 1440 px"
        )
    if not (
        VIDEO_ENHANCEMENT_MIN_LONG_EDGE
        <= long_edge
        <= VIDEO_ENHANCEMENT_MAX_LONG_EDGE
    ):
        raise MediaInspectionError(
            "video enhancement input long edge must be between 360 and 2560 px"
        )


def _validate_video_face_blur_inspection(
    inspection: MediaInspection,
) -> None:
    if inspection.width is None or inspection.height is None:
        raise MediaInspectionError(
            "video face blur input dimensions are unavailable"
        )
    if inspection.duration_seconds is None:
        raise MediaInspectionError(
            "video face blur input duration is unavailable"
        )
    if inspection.duration_seconds > VIDEO_FACE_BLUR_MAX_DURATION_SECONDS:
        raise MediaInspectionError(
            "video face blur input duration must not exceed 600 seconds"
        )
    if inspection.fps is None:
        raise MediaInspectionError("video face blur input FPS is unavailable")
    if not VIDEO_FACE_BLUR_MIN_FPS <= inspection.fps <= VIDEO_FACE_BLUR_MAX_FPS:
        raise MediaInspectionError(
            "video face blur input FPS must be between 25 and 60"
        )
    long_edge = max(inspection.width, inspection.height)
    short_edge = min(inspection.width, inspection.height)
    if long_edge > VIDEO_FACE_BLUR_MAX_LONG_EDGE:
        raise MediaInspectionError(
            "video face blur input long edge must not exceed 4096 px"
        )
    if short_edge > VIDEO_FACE_BLUR_MAX_SHORT_EDGE:
        raise MediaInspectionError(
            "video face blur input short edge must not exceed 2160 px"
        )


def _validate_video_ocr_inspection(inspection: MediaInspection) -> None:
    if inspection.width is None or inspection.height is None:
        raise MediaInspectionError(
            "video subtitle extraction input dimensions are unavailable"
        )
    if inspection.duration_seconds is None or inspection.duration_seconds <= 0:
        raise MediaInspectionError(
            "video subtitle extraction input duration is unavailable"
        )
    if inspection.duration_seconds > VIDEO_OCR_MAX_DURATION_SECONDS:
        raise MediaInspectionError(
            "video subtitle extraction input duration must not exceed 600 seconds"
        )
    short_edge = min(inspection.width, inspection.height)
    long_edge = max(inspection.width, inspection.height)
    if short_edge < VIDEO_OCR_MIN_SHORT_EDGE:
        raise MediaInspectionError(
            "video subtitle extraction input short edge must be at least 240 px"
        )
    if long_edge > VIDEO_OCR_MAX_LONG_EDGE:
        raise MediaInspectionError(
            "video subtitle extraction input long edge must not exceed 4096 px"
        )
    if short_edge > VIDEO_OCR_MAX_SHORT_EDGE:
        raise MediaInspectionError(
            "video subtitle extraction input short edge must not exceed 2160 px"
        )


def _video_ocr_client_token(task: AigcPipelineTaskAttempt) -> str:
    identity = (
        f"{task.pipeline_id}:{task.run_id}:{task.node_id}:attempt:{task.attempt}"
    )
    return f"aigc-video-ocr-{hashlib.sha256(identity.encode()).hexdigest()[:40]}"


def _is_retryable_video_ocr_error(error: MediaKitVideoOcrError) -> bool:
    return _is_retryable_mediakit_error(error)


def _face_blur_client_token(task: AigcPipelineTaskAttempt) -> str:
    identity = (
        f"{task.pipeline_id}:{task.run_id}:{task.node_id}:attempt:{task.attempt}"
    )
    return f"aigc-face-blur-{hashlib.sha256(identity.encode()).hexdigest()[:40]}"


def _face_blur_error_fields(
    error: MediaKitFaceBlurError,
) -> dict[str, str]:
    fields: dict[str, str] = {}
    for part in (error.detail or "").split(";"):
        key, separator, value = part.strip().partition("=")
        if (
            separator
            and key in {"phase", "reason", "status", "status_code", "code",
                        "request_id", "task_id"}
            and re.fullmatch(r"[A-Za-z0-9._:-]{1,128}", value)
        ):
            fields[key] = value
    return fields


def _is_retryable_face_blur_error(fields: dict[str, str]) -> bool:
    status_code = fields.get("status_code")
    code = fields.get("code", "").replace("-", "_").casefold()
    return (
        fields.get("reason") == "transport_error"
        or status_code in {"408", "409", "425", "429"}
        or (status_code is not None and status_code.startswith("5"))
        or code in {"internalerror", "serviceunavailable"}
        or _is_retryable_provider_code(code)
    )


def _normalized_provider_error_code(code: str) -> str:
    if code.replace("-", "_").casefold() == "tasktimeout":
        return "timeout"
    return code


def _safe_video_metadata(
    metadata: dict[str, str | int | float | bool | None],
) -> dict[str, str | int | float | bool | None]:
    allowed = {
        "provider",
        "provider_task_id",
        "provider_request_id",
        "model",
        "generation_mode",
        "task_type",
        "duration_seconds",
        "aspect_ratio",
        "resolution",
        "generate_audio",
        "uses_first_frame",
        "uses_last_frame",
        "reference_image_count",
        "reference_video_count",
        "reference_audio_count",
        "status",
    }
    return {key: value for key, value in metadata.items() if key in allowed}
