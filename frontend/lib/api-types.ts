import type {
  SeedanceAspectRatio,
  SeedanceModel,
  SeedanceResolution
} from "@/lib/seedance";

export type DateTimeString = string;

export const USER_ROLES = ["admin", "creator", "viewer"] as const;

export type UserRole = (typeof USER_ROLES)[number];

export interface AuthUser {
  id: string;
  username: string;
  display_name: string;
  role: UserRole;
  is_enabled: boolean;
  must_change_password: boolean;
  created_at: DateTimeString;
  updated_at: DateTimeString;
  last_login_at: DateTimeString | null;
}

export interface SetupStatusResponse {
  initialized: boolean;
}

export interface SetupRequest {
  username: string;
  display_name: string;
  password: string;
}

export interface LoginRequest {
  username: string;
  password: string;
}

export interface ChangePasswordRequest {
  current_password: string;
  new_password: string;
}

export interface CreateUserRequest extends SetupRequest {
  role: UserRole;
}

export interface UpdateUserRoleRequest {
  role: UserRole;
}

export interface UpdateUserStatusRequest {
  is_enabled: boolean;
}

export interface ResetPasswordRequest {
  password: string;
}

export const STATUSES = [
  "draft",
  "queued",
  "running",
  "succeeded",
  "skipped",
  "failed",
  "cancelled",
  "expired",
  "stale"
] as const;

export type Status = (typeof STATUSES)[number];

export const STAGES = [
  "brief",
  "story",
  "character",
  "script",
  "storyboard",
  "image",
  "video",
  "compose"
] as const;

export type Stage = (typeof STAGES)[number];

export type GenerationStage = Exclude<Stage, "brief">;
export type TextStreamStage = Extract<
  GenerationStage,
  "script" | "story" | "storyboard"
>;

export const ASSET_TYPES = [
  "uploaded_image",
  "uploaded_video",
  "uploaded_audio",
  "generated_audio",
  "generated_model3d",
  "generated_image",
  "storyboard_video",
  "final_video",
  "subtitle"
] as const;

export type AssetType = (typeof ASSET_TYPES)[number];
export type AssetRole = "public" | "internal_base" | "internal_layer";
export type ToolAssetRole = "input" | "output";
export type ToolTaskType =
  | "face_blur_video"
  | "multimodal_video_generation"
  | "video_subtitle_translation";

export const ASSET_CATEGORIES = ["character", "scene", "reference"] as const;

export type AssetCategory = (typeof ASSET_CATEGORIES)[number];

export const REFERENCE_ASSET_KINDS = ["image", "video", "audio"] as const;

export interface Model3DPreviewItem {
  asset_id: string;
  model_format: import("@/lib/aigc/model3d-generation-contract").Model3DAssetFormat;
  storage_format: import("@/lib/aigc/model3d-generation-contract").Model3DAssetFormat | "zip";
  mime_type: string;
  size_bytes: number;
  content_version: string;
  texture_resolution: "4K" | "8K" | null;
  texture?: boolean | null;
  task_mode?: import("@/lib/aigc/model3d-generation-contract").Seed3DTaskMode | null;
  preview_available: boolean;
  preview_unavailable_reason: string | null;
  cover_url: string | null;
  glb_url: string | null;
  download_url: string | null;
  archive_url: string | null;
}

export type ReferenceAssetKind = (typeof REFERENCE_ASSET_KINDS)[number];

export const CHARACTER_ASSET_ITERATION_OPERATIONS = [
  "edit",
  "regenerate"
] as const;

export type CharacterAssetIterationOperation =
  (typeof CHARACTER_ASSET_ITERATION_OPERATIONS)[number];

export const ERROR_CODES = [
  "authentication_failed",
  "authentication_required",
  "current_password_invalid",
  "last_admin_required",
  "login_rate_limited",
  "origin_forbidden",
  "password_change_required",
  "password_policy_failed",
  "permission_denied",
  "setup_completed",
  "user_not_found",
  "username_conflict",
  "validation_error",
  "not_found",
  "dependency_missing",
  "task_conflict",
  "revision_conflict",
  "invalid_state",
  "generation_failed",
  "external_service_error",
  "unknown"
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export type AssetMetadataValue =
  | string
  | number
  | boolean
  | null
  | AssetMetadataValue[]
  | { [key: string]: AssetMetadataValue };
export type AssetMetadata = Record<string, AssetMetadataValue>;

export type TargetLanguage = "zh" | "en";
export type ProjectType = "video_ad" | "image_asset";
export type ImagePurpose = "ecommerce_main" | "poster";

export interface BriefCreate {
  prompt: string;
  target_language?: TargetLanguage;
  target_platform?: string;
  aspect_ratio?: "9:16" | "16:9" | "1:1" | "4:3" | "3:4";
  duration_seconds?: number | null;
  image_purpose?: ImagePurpose | null;
  style?: string | null;
  audience?: string | null;
  product_name?: string | null;
  selling_points?: string[];
}

export interface Brief extends Required<Pick<BriefCreate, "prompt">> {
  target_language: TargetLanguage;
  target_platform: string;
  aspect_ratio: "9:16" | "16:9" | "1:1" | "4:3" | "3:4";
  duration_seconds: number | null;
  image_purpose: ImagePurpose | null;
  style: string | null;
  audience: string | null;
  product_name: string | null;
  summary: string | null;
  selling_points: string[];
}

export interface BriefUpdate {
  prompt?: string;
  target_language?: TargetLanguage;
  target_platform?: string;
  aspect_ratio?: Brief["aspect_ratio"];
  duration_seconds?: number | null;
  image_purpose?: ImagePurpose | null;
  style?: string | null;
  audience?: string | null;
  product_name?: string | null;
  selling_points?: string[];
}

export interface ProjectCreate {
  name?: string | null;
  project_type?: ProjectType;
  brief: BriefCreate;
}

export interface ProjectUpdate {
  name?: string;
  brief?: BriefUpdate;
}

export interface ProjectListItem {
  id: string;
  name: string;
  project_type: ProjectType;
  brief: Brief;
  status: Status;
  current_stage: Stage;
  current_image_prompt_version_id: string | null;
  image_prompt_status: Status;
  current_image_asset_id: string | null;
  image_revision: number;
  image_reference_asset_ids?: string[];
  created_at: DateTimeString;
  updated_at: DateTimeString;
}

export interface Project {
  id: string;
  name: string;
  project_type: ProjectType;
  brief: Brief;
  status: Status;
  current_stage: Stage;
  current_image_prompt_version_id: string | null;
  image_prompt_status: Status;
  current_image_asset_id: string | null;
  image_revision: number;
  image_reference_asset_ids?: string[];
  character_cards?: CharacterCard[];
  text_artifacts: TextArtifact[];
  storyboard: StoryboardShot[];
  tasks: GenerationTask[];
  assets: Asset[];
  created_at: DateTimeString;
  updated_at: DateTimeString;
}

export interface ImagePromptVersion {
  id: string;
  project_id: string;
  version: number;
  prompt: string;
  aspect_ratio: Brief["aspect_ratio"];
  target_language: TargetLanguage;
  image_purpose: ImagePurpose;
  created_at: DateTimeString;
}

export interface ImagePromptVersionSave {
  prompt: string;
}

export interface ImagePromptSuggestionRequest {
  current_prompt?: string | null;
}

export interface ImagePromptSuggestion {
  prompt: string;
  model: string;
}

export type ImageGenerationSize = "1K" | "1.5K" | "2K";
export type ImageOutputFormat = "png" | "jpeg";
export type ImageEditMode = "single_region" | "reference_replace";
export type ImageEditAnnotation =
  | { type: "point"; x: number; y: number }
  | {
      type: "bbox";
      x1: number;
      y1: number;
      x2: number;
      y2: number;
    };

export interface ImageReferenceRegion {
  asset_id: string;
  image_index: number;
  bbox: Extract<ImageEditAnnotation, { type: "bbox" }>;
}

export type CanvasNodeKind = "reference" | "output";
export type CanvasNodeSource =
  | "text_to_image"
  | "image_to_image"
  | "layer_decomposition";

export interface CanvasNode {
  id: string;
  kind: CanvasNodeKind;
  x: number;
  y: number;
  width: number;
  height: number;
  z: number;
  asset_id?: string | null;
  order_index?: number;
  bbox?: Extract<ImageEditAnnotation, { type: "bbox" }> | null;
  task_id?: string | null;
  source?: CanvasNodeSource | null;
}

export interface CanvasLayout {
  project_id: string;
  nodes: CanvasNode[];
  revision: number;
  updated_at: DateTimeString;
}

export interface CanvasLayoutUpdate {
  expected_revision: number;
  nodes: CanvasNode[];
}

export interface TextToImageGenerationRequest {
  operation: "text_to_image";
  prompt_version_id: string;
  reference_asset_ids?: string[];
  /** @deprecated Use reference_asset_ids. */
  reference_asset_id?: string;
  size: ImageGenerationSize;
  format: ImageOutputFormat;
}

export interface ImageToImageGenerationRequest {
  operation: "image_to_image";
  source_asset_id: string;
  prompt: string;
  prompt_version_id?: string;
  annotation?: ImageEditAnnotation | null;
  edit_mode?: ImageEditMode;
  target_bbox?: Extract<ImageEditAnnotation, { type: "bbox" }> | null;
  reference_regions?: ImageReferenceRegion[];
  size: ImageGenerationSize;
  format: ImageOutputFormat;
}

export type ImageGenerationRequest =
  | TextToImageGenerationRequest
  | ImageToImageGenerationRequest;

export interface ImageReferenceSelectionUpdate {
  asset_ids: string[];
}

export type ImageLayerDecompositionSize = "auto" | ImageGenerationSize;

export interface ImageLayerDecompositionRequest {
  source_asset_id: string;
  prompt?: string | null;
  bbox?: Extract<ImageEditAnnotation, { type: "bbox" }> | null;
  size: ImageLayerDecompositionSize;
  format: ImageOutputFormat;
}

export interface ImageLayer {
  id: string;
  set_id: string;
  asset_id: string;
  z_index: number;
  name: string;
  description: string;
  bbox_absolute: [number, number, number, number];
  bbox_normalized: [number, number, number, number];
  visible: boolean;
  x: number;
  y: number;
  scale: number;
}

export interface ImageLayerSet {
  id: string;
  project_id: string;
  source_asset_id: string;
  base_asset_id: string;
  canvas_width: number;
  canvas_height: number;
  status: Status;
  revision: number;
  layers: ImageLayer[];
  created_at: DateTimeString;
  updated_at: DateTimeString;
}

export interface ImageLayerSetDetail extends ImageLayerSet {
  base_asset: Asset;
  layers_assets: Asset[];
}

export interface ImageLayerUpdate {
  id: string;
  z_index: number;
  visible: boolean;
  x: number;
  y: number;
  scale: number;
}

export interface ImageLayerSetUpdate {
  expected_revision: number;
  layers: ImageLayerUpdate[];
}

export interface ImageLayerCompositionRequest {
  layer_set_id: string;
  expected_revision: number;
  set_current?: boolean;
}

export interface ImageLayerContentEditRequest {
  expected_revision: number;
  layer_id: string;
  prompt: string;
  size: ImageGenerationSize;
  format: ImageOutputFormat;
}

export interface SetCurrentImageRequest {
  asset_id: string;
  expected_image_revision: number;
}

export interface TextArtifact {
  id: string;
  project_id: string;
  stage: Stage;
  title: string | null;
  content: string;
  version: number;
  status: Status;
  created_at: DateTimeString;
  updated_at: DateTimeString;
}

export type TextArtifactUpdateStage = Extract<
  Stage,
  "story" | "script" | "storyboard"
>;

export interface TextArtifactUpdate {
  content: string;
  title?: string | null;
}

export interface StoryboardShot {
  id: string;
  project_id: string;
  index: number;
  title: string | null;
  description: string;
  visual_prompt: string;
  narration: string | null;
  duration_seconds: number;
  status: Status;
  image_asset_id: string | null;
  first_frame_asset_id: string | null;
  first_frame_source_video_asset_id: string | null;
  video_asset_id: string | null;
  video_prompt: string | null;
  reference_image_asset_ids: string[];
  reference_video_asset_ids: string[];
  reference_audio_asset_ids: string[];
  is_merged: boolean;
  merge_source_count: number;
  created_at: DateTimeString;
  updated_at: DateTimeString;
}

export interface StoryboardShotVideoConfig {
  shot_id: string;
  shot_index: number;
  video_prompt: string | null;
  effective_video_prompt: string;
  first_frame_asset_id: string | null;
  first_frame_source_video_asset_id: string | null;
  reference_image_asset_ids: string[];
  reference_video_asset_ids: string[];
  reference_audio_asset_ids: string[];
  video_asset_id: string | null;
}

export type StoryboardShotFirstFrameRequest =
  | {
      asset_id: string;
      source_video_asset_id?: never;
    }
  | {
      asset_id?: never;
      source_video_asset_id: string;
    };

export interface StoryboardShotVideoConfigUpdate {
  video_prompt?: string | null;
}

export interface StoryboardShotVideoPromptOptimizeRequest {
  video_prompt: string | null;
}

export interface StoryboardShotVideoPromptOptimizeResponse {
  optimized_prompt: string;
}

export interface StoryboardShotVideoEditRequest {
  prompt: string;
}

export interface StoryboardShotVideoSelectionRequest {
  asset_id: string;
}

export interface StoryboardShotReferenceRequest {
  asset_id: string;
  kind: ReferenceAssetKind;
}

export interface StoryboardShotMergeRequest {
  shot_ids: string[];
}

export interface StoryboardShotReferenceUploadResponse {
  asset_id: string;
  config: StoryboardShotVideoConfig;
}

export type StoryboardTailFrameReferenceSkipReason =
  | "has_first_frame"
  | "already_attached";

export interface StoryboardTailFrameReferenceSkip {
  shot_id: string;
  shot_index: number;
  reason: StoryboardTailFrameReferenceSkipReason;
}

export interface StoryboardTailFrameReferenceApplyResponse {
  source_shot_id: string;
  source_video_asset_id: string;
  reference_asset_id: string;
  applied_shot_ids: string[];
  skipped: StoryboardTailFrameReferenceSkip[];
}

export interface StoryboardShotGenerateVideoRequest {
  shot_id?: string;
  shot_index?: number;
}

export interface TaskError {
  code: ErrorCode;
  message: string;
  detail: string | null;
}

export interface GenerationTask {
  id: string;
  project_id: string;
  stage: Stage;
  status: Status;
  progress: number;
  progress_message: string | null;
  error: TaskError | null;
  input_hash: string | null;
  frozen_input?: Record<string, unknown> | null;
  retry_of_task_id?: string | null;
  output_asset_ids: string[];
  output_text_artifact_id: string | null;
  created_at: DateTimeString;
  updated_at: DateTimeString;
  started_at: DateTimeString | null;
  finished_at: DateTimeString | null;
}

export type GenerationStreamEvent =
  | { type: "task"; task: GenerationTask }
  | { type: "delta"; text: string }
  | { type: "complete"; task: GenerationTask }
  | { type: "error"; error: ApiErrorPayload };

export type PromptOptimizationStreamEvent =
  | { type: "delta"; text: string }
  | { type: "complete"; optimized_prompt: string }
  | { type: "error"; error: ApiErrorPayload };

export interface TextGenerationStreamState {
  stage: TextStreamStage | null;
  status: "completed" | "failed" | "idle" | "streaming";
  text: string;
  task: GenerationTask | null;
  error: string | null;
}

export interface Asset {
  id: string;
  project_id: string | null;
  tool_task_id?: string | null;
  tool_asset_role?: ToolAssetRole | null;
  type: AssetType;
  category: AssetCategory | null;
  asset_role?: AssetRole;
  status: Status;
  stage: Stage | null;
  url: string | null;
  object_key: string | null;
  mime_type: string | null;
  size_bytes: number | null;
  source_task_id: string | null;
  metadata: AssetMetadata;
  created_at: DateTimeString;
  updated_at: DateTimeString;
}

export interface AssetRenameRequest {
  name: string;
}

export interface ToolTask {
  id: string;
  type: ToolTaskType;
  status: Status;
  input_snapshot: Record<string, unknown>;
  provider_task_id: string | null;
  error?: TaskError | null;
  retry_of_task_id?: string | null;
  created_at: DateTimeString;
  updated_at: DateTimeString;
  started_at: DateTimeString | null;
  finished_at: DateTimeString | null;
  input_assets?: ToolTaskInputAsset[];
}

export interface ToolTaskInputAsset {
  task_id: string;
  asset_id: string;
  kind: ReferenceAssetKind;
  created_at: DateTimeString;
}

export interface ToolTaskCreate {
  type: ToolTaskType;
  input_snapshot?: Record<string, unknown>;
  retry_of_task_id?: string | null;
}

export interface FaceBlurVideoRequest {
  video_asset_id: string;
  mask_mode: "mosaic" | "blur";
  mask_strength: "low" | "medium" | "high";
}

export interface ToolVideoGenerationRequest {
  model: SeedanceModel;
  prompt: string;
  duration_seconds: number;
  resolution: SeedanceResolution;
  aspect_ratio: SeedanceAspectRatio;
  reference_image_asset_ids: string[];
  reference_video_asset_ids: string[];
  reference_audio_asset_ids: string[];
}

export interface ToolVideoPromptOptimizeRequest {
  prompt: string;
  reference_image_count?: number;
  reference_video_count?: number;
  reference_audio_count?: number;
}

export interface ToolVideoPromptOptimizeResponse {
  optimized_prompt: string;
}

export type SubtitleLanguage = "en" | "de" | "fr" | "es" | "it" | "pt" | "zh" | "ja";
export type SubtitleOperation = "extract" | "translate" | "render";
export type SubtitleRenderMode = "png" | "text";
export type SubtitleEffectiveRenderMode = SubtitleRenderMode | "mixed";
export interface SubtitleRenderSummary {
  render_mode?: SubtitleRenderMode;
  effective_render_mode?: SubtitleEffectiveRenderMode;
  encoding_policy_version?: string;
  video_codec?: string;
  crf?: number;
}
export interface SubtitleRenderInputPayload {
  render_mode: SubtitleRenderMode;
  crf: number;
  encoding_policy_version: "configurable-crf-h264-v3";
}
export interface SubtitleStyle {
  font?: string | null;
  font_size_px?: number | null;
  text_color?: string | null;
  background_color?: string | null;
  alignment?: "left" | "center" | "right" | null;
}
export interface SubtitleSegment {
  segment_id: string;
  text: string;
  translated_text: string | null;
  translation_status: "pending" | "succeeded" | "failed";
  start_ms: number;
  end_ms: number;
  bbox_normalized: [number, number, number, number];
  bbox_pixels: [number, number, number, number];
  visual_role: string;
  font_height_ratio: number;
  alignment: "left" | "center" | "right";
  block_id: string;
  line_index: number;
  background_color: string | null;
  estimated_font_size_px?: number | null;
  effective_font_size_px?: number | null;
  recommended_text_color?: string | null;
  render_bbox_pixels?: [number, number, number, number] | null;
  font_type?: string | null;
  font_sha256?: string | null;
  warnings: string[];
  excluded: boolean;
  style: SubtitleStyle;
  product_names_enabled?: boolean;
  product_mentions?: SubtitleProductMention[];
  product_text_sha256?: string | null;
  product_recognition_sha256?: string | null;
  text_runs?: { start: number; end: number; kind: string; font_type: string; font_sha256: string; baseline_px: number; font_size_px: number }[] | null;
  render_layer_asset_id?: string | null;
  render_layer_url?: string | null;
  effective_render_mode?: SubtitleRenderMode | null;
}
export interface SubtitleProductMention {
  start: number;
  end: number;
  model: string;
  spec: string;
  origin: "catalog" | "model_pattern" | "manual";
  status: "confirmed";
  catalog_id: string | null;
  context_model?: string;
}
export interface SubtitleVideoMetadata {
  width: number;
  height: number;
  duration_ms: number;
  rotation: number;
  fps?: number | null;
  has_audio: boolean;
  video_bit_rate?: number | null;
  video_bit_rate_probed?: boolean;
}
export type SubtitleVideoCategory = "product" | "unboxing";

export interface SubtitleWorkspace {
  id: string;
  name: string;
  video_category: SubtitleVideoCategory;
  render_mode?: SubtitleRenderMode;
  crf?: number;
  reference_video_asset_id: string | null;
  clean_video_asset_id: string | null;
  source_language: SubtitleLanguage | "auto";
  target_language: SubtitleLanguage;
  reference_video: SubtitleVideoMetadata | null;
  clean_video: SubtitleVideoMetadata | null;
  segments: SubtitleSegment[];
  revision: number;
  stage: "draft" | "extracting" | "extracted" | "translating" | "review_ready" | "rendering" | "succeeded" | "failed";
  active_task_id: string | null;
  stage_task_ids: Partial<Record<SubtitleOperation, string>>;
  output_asset_id: string | null;
  warnings: string[];
  created_at: DateTimeString;
  updated_at: DateTimeString;
}
export interface SubtitleWorkspaceCreate {
  name?: string;
  video_category?: SubtitleVideoCategory;
  render_mode?: SubtitleRenderMode;
  crf?: number;
  reference_video_asset_id?: string | null;
  clean_video_asset_id?: string | null;
  source_language?: SubtitleLanguage | "auto";
  target_language: SubtitleLanguage;
}
export interface SubtitleWorkspacePatch extends Partial<SubtitleWorkspaceCreate> {
  expected_revision: number;
  segments?: SubtitleSegment[];
}

export interface CharacterCard {
  id: string;
  project_id: string;
  name: string;
  description: string;
  sort_order: number;
  asset_id: string | null;
  status: Status;
  created_at: DateTimeString;
  updated_at: DateTimeString;
}

export interface CharacterCardUpdate {
  name?: string;
  description?: string;
  sort_order?: number;
  asset_id?: string | null;
  status?: Status;
}

export interface CharacterCardImageGenerationResponse {
  character_card: CharacterCard;
  task: GenerationTask;
  asset: Asset;
}

export interface CharacterAssetIterationRequest {
  asset_id: string;
  prompt: string;
  operation_type: CharacterAssetIterationOperation;
}

export interface CharacterAssetIterationResponse {
  source_asset_id: string;
  prompt: string;
  operation_type: CharacterAssetIterationOperation;
  task: GenerationTask;
  asset: Asset;
}

export interface ApiErrorPayload {
  code: ErrorCode;
  message: string;
  detail?: string;
}
