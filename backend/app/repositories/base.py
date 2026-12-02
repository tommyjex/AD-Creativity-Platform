from __future__ import annotations

import hashlib
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import datetime
from typing import Protocol

from backend.app.schemas import (
    AigcAssetDirection,
    AigcPipeline,
    AigcPipelineAssetReference,
    AigcPipelineCreate,
    AigcPipelineRun,
    AigcPipelineRunDetail,
    AigcPipelineRunNode,
    AigcPipelineTaskAssetReference,
    AigcPipelineTaskAttempt,
    AigcPipelineTemplate,
    AigcPipelineTemplateCreate,
    AigcPipelineTemplateUpdate,
    AigcPipelineUpdate,
    AigcTaskError,
    AigcTaskMetrics,
    AigcTaskResult,
    AigcTaskStatus,
    AigcWorkerLease,
    Asset,
    AssetCategory,
    AssetCreate,
    AssetRole,
    CanvasLayout,
    CanvasNode,
    CharacterCard,
    CharacterCardCreate,
    GenerationTask,
    GenerationTaskCreate,
    ImageLayerCreate,
    ImageLayerSet,
    ImageLayerSetCreate,
    ImageLayerUpdate,
    ImagePromptVersion,
    ImagePromptVersionCreate,
    Project,
    ProjectCreate,
    ProjectListItem,
    ProjectUpdate,
    StoryboardShot,
    StoryboardShotCreate,
    StoryboardShotVideoConfigUpdate,
    TextArtifact,
    TextArtifactCreate,
    ToolTask,
    ToolTaskCreate,
    ToolTaskInputAsset,
)
from backend.app.repositories.aigc_model_output import (
    ModelOutputMaterialization,
)
from backend.app.schemas.auth import AuthSession, UserRecord, UserRole
from backend.app.schemas.enums import ReferenceAssetKind, Stage, Status, ToolTaskType
from backend.app.schemas.subtitle_translation import SubtitleWorkspace


class NotFoundError(KeyError):
    """Raised when a requested repository entity is not present."""


class RevisionConflictError(RuntimeError):
    """Raised when an optimistic-lock revision no longer matches."""


class ActiveRunConflictError(RuntimeError):
    """Raised when a pipeline already has an active run."""


class AssetReferenceConflictError(RuntimeError):
    """Raised when an asset is still referenced by an active AIGC entity."""


class PipelineRunConflictError(RuntimeError):
    """Raised when a pipeline is still referenced by an AIGC run."""


class UserConflictError(RuntimeError):
    """Raised when a normalized username already exists."""


class SetupCompletedError(RuntimeError):
    """Raised when first-admin initialization has already completed."""


class LastAdminError(RuntimeError):
    """Raised when an operation would remove the last enabled admin."""


@dataclass(frozen=True)
class AigcPipelineThumbnailOutput:
    pipeline_id: str
    run_id: str
    node_id: str
    asset: Asset


def multitrack_subtitle_asset_slot(track_id: str, element_id: str) -> str:
    identity = f"{track_id}\0{element_id}".encode()
    return f"subtitle:{hashlib.sha256(identity).hexdigest()}"


class Repository(Protocol):
    def create_subtitle_workspace(self, workspace: SubtitleWorkspace) -> SubtitleWorkspace: ...

    def get_subtitle_workspace(self, workspace_id: str) -> SubtitleWorkspace: ...

    def list_subtitle_workspaces(self) -> list[SubtitleWorkspace]: ...

    def list_subtitle_workspace_history(self, workspace_id: str) -> list[dict]: ...

    def mutate_subtitle_workspace(self, workspace_id: str, mutation) -> SubtitleWorkspace: ...

    def create_subtitle_output_asset(self, data: AssetCreate) -> Asset: ...

    def count_users(self) -> int: ...

    def create_initial_admin(
        self,
        user: UserRecord,
        auth_session: AuthSession | None = None,
    ) -> UserRecord: ...

    def create_user(self, user: UserRecord) -> UserRecord: ...

    def get_user(self, user_id: str) -> UserRecord: ...

    def get_user_by_username(self, username: str) -> UserRecord | None: ...

    def list_users(self) -> list[UserRecord]: ...

    def update_user_login(
        self, user_id: str, *, logged_in_at: datetime
    ) -> UserRecord: ...

    def update_user_password(
        self,
        user_id: str,
        *,
        password_hash: str,
        must_change_password: bool,
        updated_at: datetime,
    ) -> UserRecord: ...

    def update_user_role(
        self,
        user_id: str,
        *,
        role: UserRole,
        updated_at: datetime,
    ) -> UserRecord: ...

    def update_user_status(
        self,
        user_id: str,
        *,
        is_enabled: bool,
        updated_at: datetime,
    ) -> UserRecord: ...

    def create_auth_session(self, auth_session: AuthSession) -> AuthSession: ...

    def get_auth_session_by_digest(
        self,
        token_digest: str,
    ) -> AuthSession | None: ...

    def touch_auth_session(
        self,
        session_id: str,
        *,
        last_activity_at: datetime,
        idle_expires_at: datetime,
    ) -> AuthSession: ...

    def revoke_auth_session(
        self,
        session_id: str,
        *,
        revoked_at: datetime,
    ) -> None: ...

    def revoke_user_sessions(
        self,
        user_id: str,
        *,
        revoked_at: datetime,
        exclude_session_id: str | None = None,
    ) -> None: ...

    def get_login_failure_count(
        self,
        username: str,
        source_digest: str,
        *,
        window_started_after: datetime,
    ) -> int: ...

    def record_login_failure(
        self,
        username: str,
        source_digest: str,
        *,
        failed_at: datetime,
        window_started_after: datetime,
    ) -> int: ...

    def clear_login_failures(self, username: str, source_digest: str) -> None: ...

    def create_aigc_template(
        self,
        data: AigcPipelineTemplateCreate,
    ) -> AigcPipelineTemplate: ...

    def get_aigc_template(self, template_id: str) -> AigcPipelineTemplate: ...

    def list_aigc_templates(
        self,
        q: str | None = None,
    ) -> list[AigcPipelineTemplate]: ...

    def update_aigc_template(
        self,
        template_id: str,
        data: AigcPipelineTemplateUpdate,
    ) -> AigcPipelineTemplate: ...

    def delete_aigc_template(self, template_id: str) -> None: ...

    def create_aigc_pipeline(self, data: AigcPipelineCreate) -> AigcPipeline: ...

    def get_aigc_pipeline(self, pipeline_id: str) -> AigcPipeline: ...

    def list_aigc_pipelines(self, q: str | None = None) -> list[AigcPipeline]: ...

    def update_aigc_pipeline(
        self,
        pipeline_id: str,
        data: AigcPipelineUpdate,
    ) -> AigcPipeline: ...

    def materialize_aigc_model_output(
        self,
        pipeline_id: str,
        *,
        source_node_id: str,
        run_id: str,
        result: AigcTaskResult,
    ) -> ModelOutputMaterialization: ...

    def update_aigc_pipeline_thumbnail(
        self,
        pipeline_id: str,
        *,
        asset_id: str | None,
    ) -> AigcPipeline: ...

    def list_aigc_pipeline_thumbnail_outputs(
        self,
        pipeline_ids: Iterable[str],
    ) -> dict[str, list[AigcPipelineThumbnailOutput]]: ...

    def patch_aigc_pipeline_node_custom_name(
        self,
        pipeline_id: str,
        node_id: str,
        custom_name: str,
    ) -> AigcPipeline: ...

    def delete_aigc_pipeline(self, pipeline_id: str) -> None: ...

    def list_aigc_pipeline_assets(
        self,
        pipeline_id: str,
    ) -> list[AigcPipelineAssetReference]: ...

    def create_aigc_run(
        self,
        run: AigcPipelineRun,
        *,
        idempotency_key: str,
        nodes: Iterable[AigcPipelineRunNode],
    ) -> AigcPipelineRunDetail: ...

    def get_aigc_run(self, run_id: str) -> AigcPipelineRunDetail: ...

    def list_aigc_runs(self, pipeline_id: str) -> list[AigcPipelineRun]: ...

    def get_aigc_run_asset(
        self,
        pipeline_id: str,
        run_id: str,
        asset_id: str,
    ) -> Asset: ...

    def update_aigc_run(
        self,
        run_id: str,
        **changes: object,
    ) -> AigcPipelineRun: ...

    def update_aigc_run_node(
        self,
        run_id: str,
        node_id: str,
        **changes: object,
    ) -> AigcPipelineRunNode: ...

    def create_aigc_task_attempt(
        self,
        task: AigcPipelineTaskAttempt,
        *,
        idempotency_key: str,
        retry_of_task_id: str | None = None,
    ) -> AigcPipelineTaskAttempt: ...

    def get_aigc_task_attempt(
        self,
        task_id: str,
    ) -> AigcPipelineTaskAttempt: ...

    def update_aigc_task_attempt(
        self,
        task_id: str,
        **changes: object,
    ) -> AigcPipelineTaskAttempt: ...

    def list_aigc_task_attempts(
        self,
        *,
        statuses: set[AigcTaskStatus] | None = None,
    ) -> list[AigcPipelineTaskAttempt]: ...

    def claim_aigc_task_attempt(
        self,
        task_id: str,
        *,
        fencing_token: int,
    ) -> AigcPipelineTaskAttempt | None: ...

    def commit_aigc_task_attempt(
        self,
        task_id: str,
        *,
        fencing_token: int,
        status: AigcTaskStatus,
        result: AigcTaskResult,
        error: AigcTaskError | None,
        metrics: AigcTaskMetrics,
    ) -> tuple[AigcPipelineTaskAttempt, bool]: ...

    def commit_aigc_generated_media_task_attempt(
        self,
        task_id: str,
        *,
        fencing_token: int,
        result: AigcTaskResult,
        metrics: AigcTaskMetrics,
    ) -> tuple[AigcPipelineTaskAttempt, bool]: ...

    def commit_aigc_json_parser_task_attempt(
        self,
        task_id: str,
        *,
        fencing_token: int,
        result: AigcTaskResult,
        metrics: AigcTaskMetrics,
    ) -> tuple[AigcPipelineTaskAttempt, bool]: ...

    def add_aigc_task_assets(
        self,
        references: Iterable[AigcPipelineTaskAssetReference],
    ) -> list[AigcPipelineTaskAssetReference]: ...

    def list_aigc_task_assets(
        self,
        task_id: str,
    ) -> list[AigcPipelineTaskAssetReference]: ...

    def remove_aigc_task_assets(
        self,
        task_id: str,
        *,
        direction: AigcAssetDirection | None = None,
        slot: str | None = None,
    ) -> list[AigcPipelineTaskAssetReference]: ...

    def acquire_aigc_worker_lease(
        self,
        owner_id: str,
        *,
        now: datetime,
        lease_seconds: int,
    ) -> AigcWorkerLease | None: ...

    def renew_aigc_worker_lease(
        self,
        owner_id: str,
        fencing_token: int,
        *,
        now: datetime,
        lease_seconds: int,
    ) -> AigcWorkerLease | None: ...

    def create_project(self, data: ProjectCreate) -> Project: ...

    def get_project(self, project_id: str) -> Project: ...

    def list_projects(self) -> list[Project]: ...

    def list_project_summaries(self, q: str | None = None) -> list[ProjectListItem]: ...

    def delete_project(self, project_id: str) -> None: ...

    def update_project(self, project_id: str, **changes: object) -> Project: ...

    def update_project_details(
        self,
        project_id: str,
        data: ProjectUpdate,
    ) -> Project: ...

    def save_image_prompt_version(
        self,
        data: ImagePromptVersionCreate,
    ) -> ImagePromptVersion: ...

    def get_image_prompt_version(
        self,
        project_id: str,
        version_id: str,
    ) -> ImagePromptVersion: ...

    def list_image_prompt_versions(
        self,
        project_id: str,
    ) -> list[ImagePromptVersion]: ...

    def mark_image_prompt_stale(self, project_id: str) -> Project: ...

    def set_image_reference_asset_ids(
        self,
        project_id: str,
        asset_ids: list[str],
    ) -> Project: ...

    def set_current_image_asset(
        self,
        project_id: str,
        asset_id: str,
        *,
        expected_revision: int,
    ) -> Project: ...

    def create_task(self, data: GenerationTaskCreate) -> GenerationTask: ...

    def create_task_if_no_active_hash(
        self,
        data: GenerationTaskCreate,
    ) -> tuple[GenerationTask, bool]: ...

    def get_task(self, task_id: str) -> GenerationTask: ...

    def list_project_tasks(self, project_id: str) -> list[GenerationTask]: ...

    def find_active_task(
        self,
        project_id: str,
        stage: Stage,
    ) -> GenerationTask | None: ...

    def update_task(self, task_id: str, **changes: object) -> GenerationTask: ...

    def create_tool_task(self, data: ToolTaskCreate) -> ToolTask: ...

    def create_tool_task_with_input_assets(
        self,
        data: ToolTaskCreate,
        inputs: Iterable[ToolTaskInputAsset],
    ) -> ToolTask: ...

    def get_tool_task(self, task_id: str) -> ToolTask: ...

    def list_tool_task_input_assets(
        self,
        task_id: str,
    ) -> list[ToolTaskInputAsset]: ...

    def list_tool_tasks(
        self,
        *,
        task_type: ToolTaskType | None = None,
    ) -> list[ToolTask]: ...

    def update_tool_task(self, task_id: str, **changes: object) -> ToolTask: ...

    def delete_tool_task(self, task_id: str) -> ToolTask: ...

    def create_asset(self, data: AssetCreate) -> Asset: ...

    def create_assets(self, items: Iterable[AssetCreate]) -> list[Asset]: ...

    def create_aigc_output_asset(
        self,
        data: AssetCreate,
        *,
        references: Iterable[AigcPipelineTaskAssetReference],
    ) -> Asset: ...

    def create_asset_and_set_current_image(
        self,
        data: AssetCreate,
        *,
        expected_revision: int,
    ) -> Asset: ...

    def get_asset(self, asset_id: str) -> Asset: ...

    def list_project_assets(self, project_id: str) -> list[Asset]: ...

    def list_assets(
        self,
        *,
        project_id: str | None = None,
        category: AssetCategory | None = None,
        status: Status | None = None,
        asset_role: AssetRole | None = AssetRole.PUBLIC,
    ) -> list[Asset]: ...

    def update_asset(self, asset_id: str, **changes: object) -> Asset: ...

    def commit_model3d_cover(
        self, asset_id: str, *, content_version: str, render_version: str,
        object_key: str, size_bytes: int,
    ) -> tuple[Asset, str | None]: ...

    def rename_asset(self, asset_id: str, *, name: str) -> Asset: ...

    def delete_asset(self, project_id: str, asset_id: str) -> Asset: ...

    def delete_tool_asset(self, asset_id: str) -> Asset: ...

    def create_image_layer_set(
        self,
        data: ImageLayerSetCreate,
        *,
        layers: Iterable[ImageLayerCreate],
        assets: Iterable[AssetCreate],
    ) -> ImageLayerSet: ...

    def get_image_layer_set(
        self,
        project_id: str,
        set_id: str,
    ) -> ImageLayerSet: ...

    def list_image_layer_sets(self, project_id: str) -> list[ImageLayerSet]: ...

    def update_image_layer_set(
        self,
        project_id: str,
        set_id: str,
        *,
        expected_revision: int,
        layers: Iterable[ImageLayerUpdate],
    ) -> ImageLayerSet: ...

    def replace_image_layer_asset(
        self,
        project_id: str,
        set_id: str,
        *,
        expected_revision: int,
        layer_id: str,
        asset: AssetCreate,
    ) -> ImageLayerSet: ...

    def get_canvas_layout(self, project_id: str) -> CanvasLayout: ...

    def save_canvas_layout(
        self,
        project_id: str,
        *,
        expected_revision: int,
        nodes: Iterable[CanvasNode],
    ) -> CanvasLayout: ...

    def create_character_card(self, data: CharacterCardCreate) -> CharacterCard: ...

    def get_character_card(
        self,
        project_id: str,
        card_id: str,
    ) -> CharacterCard: ...

    def list_project_character_cards(self, project_id: str) -> list[CharacterCard]: ...

    def mark_character_cards_stale(
        self,
        project_id: str,
    ) -> list[CharacterCard]: ...

    def update_character_card(
        self,
        project_id: str,
        card_id: str,
        **changes: object,
    ) -> CharacterCard: ...

    def delete_character_card(
        self,
        project_id: str,
        card_id: str,
    ) -> CharacterCard: ...

    def replace_project_storyboard(
        self,
        project_id: str,
        shots: Iterable[StoryboardShotCreate],
    ) -> list[StoryboardShot]: ...

    def list_project_storyboard(self, project_id: str) -> list[StoryboardShot]: ...

    def mark_storyboard_shots_stale(
        self,
        project_id: str,
    ) -> list[StoryboardShot]: ...

    def get_storyboard_shot(self, project_id: str, shot_id: str) -> StoryboardShot: ...

    def get_storyboard_shot_by_index(
        self,
        project_id: str,
        shot_index: int,
    ) -> StoryboardShot: ...

    def save_storyboard_shot_video_config(
        self,
        project_id: str,
        shot_id: str,
        data: StoryboardShotVideoConfigUpdate,
    ) -> StoryboardShot: ...

    def attach_storyboard_shot_reference(
        self,
        project_id: str,
        shot_id: str,
        *,
        kind: ReferenceAssetKind,
        asset_id: str,
    ) -> StoryboardShot: ...

    def remove_storyboard_shot_reference(
        self,
        project_id: str,
        shot_id: str,
        *,
        kind: ReferenceAssetKind,
        asset_id: str,
    ) -> StoryboardShot: ...

    def set_storyboard_shot_first_frame(
        self,
        project_id: str,
        shot_id: str,
        *,
        asset_id: str | None,
        source_video_asset_id: str | None,
    ) -> StoryboardShot: ...

    def set_storyboard_shot_video_asset(
        self,
        project_id: str,
        shot_id: str,
        asset_id: str,
    ) -> StoryboardShot: ...

    def delete_storyboard_shot(
        self,
        project_id: str,
        shot_id: str,
    ) -> StoryboardShot: ...

    def merge_storyboard_shots(
        self,
        project_id: str,
        shot_ids: Iterable[str],
    ) -> StoryboardShot: ...

    def split_storyboard_shot(
        self,
        project_id: str,
        shot_id: str,
    ) -> list[StoryboardShot]: ...

    def create_text_artifact(self, data: TextArtifactCreate) -> TextArtifact: ...

    def get_text_artifact(self, artifact_id: str) -> TextArtifact: ...

    def list_project_text_artifacts(self, project_id: str) -> list[TextArtifact]: ...

    def get_latest_text_artifact(
        self,
        project_id: str,
        stage: Stage,
        *,
        include_stale: bool = False,
    ) -> TextArtifact | None: ...

    def update_text_artifact(
        self,
        artifact_id: str,
        **changes: object,
    ) -> TextArtifact: ...

    def delete_text_artifact(
        self,
        project_id: str,
        artifact_id: str,
    ) -> TextArtifact: ...

    def mark_text_artifacts_stale(
        self,
        project_id: str,
        stages: Iterable[Stage],
    ) -> list[TextArtifact]: ...

    def mark_assets_stale(
        self,
        project_id: str,
        stages: Iterable[Stage],
    ) -> list[Asset]: ...

    def mark_storyboard_video_assets_stale(
        self,
        project_id: str,
        shot_ids: Iterable[str],
        *,
        asset_ids: Iterable[str] | None = None,
    ) -> list[Asset]: ...
