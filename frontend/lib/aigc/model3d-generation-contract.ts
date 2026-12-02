import { normalizeModelLocalInputs } from "@/lib/aigc/model-local-inputs";
import type { AigcEdge, Model3DGenerationConfig, Model3DModeSettings } from "@/lib/aigc/types";

// Internal product options, not a declaration of the provider's wire fields.
export const SEED3D_MODEL = "doubao-seed3d-3-0-261128";
export const SEED3D_GEOMETRY_QUALITIES = ["low", "medium", "high", "xhigh", "ultra"] as const;
export const SEED3D_TEXTURE_RESOLUTIONS = ["4K", "8K"] as const;
export const SEED3D_FILE_FORMATS = ["glb", "fbx", "obj", "3mf", "usd", "usdz"] as const;
export const MODEL3D_ASSET_FORMATS = [...SEED3D_FILE_FORMATS, "stl"] as const;
export const SEED3D_TASK_MODES = ["image_to_mesh", "image_to_textured", "mesh_to_texture"] as const;
export const SEED3D_DEFAULT_MODE = "image_to_textured";
export const SEED3D_MESH_PORT = "mesh_to_texture";
export const SEED3D_MODE_LABELS = {
  image_to_mesh: "图生白模", image_to_textured: "图生带纹理模型", mesh_to_texture: "白模贴纹理"
} as const;
export const SEED3D_DETAILS = ["smooth", "micro"] as const;
export const SEED3D_FACE_RANGES = {
  low: [10000, 500000], medium: [30000, 1000000], high: [30000, 2000000],
  xhigh: [1500000, 2500000], ultra: [2000000, 3500000]
} as const;
export const SEED3D_REFERENCE_ROLES = ["front_view", "back_view", "left_view", "right_view", "top_view", "bottom_view"] as const;
export const SEED3D_MIN_REFERENCE_IMAGES = 1;
export const SEED3D_MAX_REFERENCE_IMAGES = 6;
export type Seed3DModel = typeof SEED3D_MODEL;
export type Seed3DGeometryQuality = (typeof SEED3D_GEOMETRY_QUALITIES)[number];
export type Seed3DReferenceRole = (typeof SEED3D_REFERENCE_ROLES)[number];
export type Model3DAssetFormat = (typeof MODEL3D_ASSET_FORMATS)[number];
export type Seed3DTextureResolution = (typeof SEED3D_TEXTURE_RESOLUTIONS)[number];
export type Seed3DFileFormat = (typeof MODEL3D_ASSET_FORMATS)[number];
export type Seed3DTaskMode = (typeof SEED3D_TASK_MODES)[number];
export type Seed3DGeometryDetail = (typeof SEED3D_DETAILS)[number];

export const AIGC_DEFAULT_MODEL3D_CONFIG: Model3DGenerationConfig = {
  model: SEED3D_MODEL,
  geometry_quality: "medium",
  texture_resolution: "4K",
  file_format: "glb"
};

function option<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw new Error("invalid model3d option");
  }
  return value as T;
}

const settingsKeys = ["geometry_quality", "texture_resolution", "file_format", "geometry_detail", "face", "preserve_uv"];

function normalizeSettings(value: Record<string, unknown>): Model3DModeSettings {
  const result: Model3DModeSettings = {
    geometry_quality: option(value.geometry_quality, SEED3D_GEOMETRY_QUALITIES, "medium"),
    texture_resolution: option(value.texture_resolution, SEED3D_TEXTURE_RESOLUTIONS, "4K"),
    file_format: option(value.file_format, MODEL3D_ASSET_FORMATS, "glb")
  };
  if (value.geometry_detail != null) result.geometry_detail = option(value.geometry_detail, SEED3D_DETAILS, "micro");
  if (value.face != null) {
    if (typeof value.face !== "number" || !Number.isSafeInteger(value.face)) throw new Error("invalid model3d face");
    result.face = value.face;
  }
  if (value.preserve_uv != null) {
    if (typeof value.preserve_uv !== "boolean") throw new Error("invalid preserve_uv");
    result.preserve_uv = value.preserve_uv;
  }
  return result;
}

export function seed3DTaskMode(config: Model3DGenerationConfig): Seed3DTaskMode {
  return config.task_mode ?? SEED3D_DEFAULT_MODE;
}

export function switchSeed3DTaskMode(config: Model3DGenerationConfig, mode: Seed3DTaskMode): Model3DGenerationConfig {
  const current = seed3DTaskMode(config);
  if (current === mode) return config;
  const { geometry_quality, texture_resolution, file_format, face, geometry_detail, preserve_uv, ...shared } = config;
  const previous = { geometry_quality, texture_resolution, file_format, face, geometry_detail, preserve_uv };
  const next = normalizeSettings({ ...config.mode_settings?.[mode] });
  if (mode !== "image_to_mesh" && next.file_format === "stl") next.file_format = "glb";
  return { ...shared, ...next, task_mode: mode, mode_settings: { ...config.mode_settings, [current]: previous } };
}

export function seed3DMeshInputInactive(node: { type: string; config: object }, handle: string): boolean {
  return node.type === "model3d_generation" && handle === SEED3D_MESH_PORT &&
    (node.config as Model3DGenerationConfig).task_mode !== SEED3D_MESH_PORT;
}

export function isSeed3DMeshEdgeInactive(edge: AigcEdge, nodes: readonly { id: string; type: string; config: object }[]): boolean {
  if (edge.targetHandle !== SEED3D_MESH_PORT) return false;
  const target = nodes.find((node) => node.id === edge.targetNodeId);
  return Boolean(target && seed3DMeshInputInactive(target, edge.targetHandle));
}

export function seed3DFaceError(config: Model3DGenerationConfig): string | null {
  if (seed3DTaskMode(config) === SEED3D_MESH_PORT || config.face == null) return null;
  const [min, max] = SEED3D_FACE_RANGES[config.geometry_quality];
  return config.face < min || config.face > max ? `当前档位允许 ${min.toLocaleString("zh-CN")}–${max.toLocaleString("zh-CN")} 面。` : null;
}

// Save-time structure only: empty, unavailable and over-limit drafts survive.
export function normalizeModel3DGenerationConfig(value: unknown): Model3DGenerationConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("invalid model3d config");
  }
  const config = value as Record<string, unknown>;
  const keys = [
    "model", ...settingsKeys, "task_mode", "mode_settings",
    "local_asset_ids", "reference_image_order", "reference_image_roles"
  ];
  if (Object.keys(config).some((key) => !keys.includes(key))) {
    throw new Error("unknown model3d config field");
  }
  const result: Model3DGenerationConfig = {
    model: option(config.model, [SEED3D_MODEL], SEED3D_MODEL),
    ...normalizeSettings(config),
    ...normalizeModelLocalInputs(config, "model3d_generation")
  };
  if (config.task_mode != null) result.task_mode = option(config.task_mode, SEED3D_TASK_MODES, SEED3D_DEFAULT_MODE);
  if (result.file_format === "stl" && result.task_mode !== "image_to_mesh") throw new Error("STL only supports white mesh");
  if (config.mode_settings !== undefined) {
    if (!config.mode_settings || typeof config.mode_settings !== "object" || Array.isArray(config.mode_settings)) {
      throw new Error("invalid model3d mode settings");
    }
    const modes: NonNullable<Model3DGenerationConfig["mode_settings"]> = {};
    for (const [key, settings] of Object.entries(config.mode_settings)) {
      const mode = option(key, SEED3D_TASK_MODES, SEED3D_DEFAULT_MODE);
      if (!settings || typeof settings !== "object" || Array.isArray(settings) ||
        Object.keys(settings).some((field) => !settingsKeys.includes(field))) throw new Error("invalid model3d mode draft");
      modes[mode] = normalizeSettings(settings);
    }
    if (Object.keys(modes).length) result.mode_settings = modes;
  }
  if (result.local_asset_ids && !Object.keys(result.local_asset_ids).length) {
    delete result.local_asset_ids;
  }
  if (config.reference_image_order !== undefined) {
    const order = config.reference_image_order;
    if (!Array.isArray(order) || order.some(
      (id) => typeof id !== "string" || !id.trim() || [...id.trim()].length > 120
    )) {
      throw new Error("invalid reference image order");
    }
    const normalized = order.map((id: string) => id.trim());
    if (new Set(normalized).size !== normalized.length) {
      throw new Error("reference image order must be unique");
    }
    if (normalized.length) result.reference_image_order = normalized;
  }
  if (config.reference_image_roles !== undefined) {
    const roles = config.reference_image_roles;
    if (!roles || typeof roles !== "object" || Array.isArray(roles)) throw new Error("invalid reference image roles");
    result.reference_image_roles = {};
    for (const [key, role] of Object.entries(roles)) {
      if (!/^(local|edge):\S.{0,119}$/.test(key) || typeof role !== "string" ||
        !SEED3D_REFERENCE_ROLES.includes(role as Seed3DReferenceRole)) throw new Error("invalid reference image role");
      result.reference_image_roles[key] = role as Seed3DReferenceRole;
    }
  }
  return result;
}

export type Model3DReferenceSource =
  | { source_type: "edge"; edge: AigcEdge; ordinal: number }
  | { source_type: "local"; asset_id: string; ordinal: number };

export function effectiveModel3DReferenceSources(
  node: { id: string; config: Model3DGenerationConfig },
  edges: readonly AigcEdge[]
): Model3DReferenceSource[] {
  const incoming = edges.filter(
    (edge) => edge.targetNodeId === node.id && edge.targetHandle === "reference_images"
  );
  if (incoming.length) {
    const order = new Map((node.config.reference_image_order ?? []).map((id, index) => [id, index]));
    incoming.sort((a, b) => {
      const rank = (order.get(a.id) ?? order.size) - (order.get(b.id) ?? order.size);
      return rank || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    });
    // Keep unresolved wires, so a missing/failed result cannot activate backups.
    return incoming.map((edge, ordinal) => ({ source_type: "edge", edge, ordinal }));
  }
  return (node.config.local_asset_ids?.reference_images ?? []).map(
    (asset_id, ordinal) => ({ source_type: "local", asset_id, ordinal })
  );
}

export function model3DReferenceCountError(count: number): string | null {
  if (count < SEED3D_MIN_REFERENCE_IMAGES) return "model3d_reference_images_required";
  if (count > SEED3D_MAX_REFERENCE_IMAGES) return "model3d_reference_images_limit_exceeded";
  return null;
}

export function model3DReferenceKey(source: Model3DReferenceSource): string {
  return source.source_type === "local" ? `local:${source.asset_id}` : `edge:${source.edge.id}`;
}

export function model3DReferenceRole(
  config: Model3DGenerationConfig, source: Model3DReferenceSource, count: number
): Seed3DReferenceRole | undefined {
  return config.reference_image_roles?.[model3DReferenceKey(source)] ?? (count === 1 ? "front_view" : undefined);
}

export function model3DReferenceError(config: Model3DGenerationConfig, sources: Model3DReferenceSource[]): string | null {
  if (sources.length === 0) return "请添加至少 1 张参考图片。";
  if (sources.length > 6) return "参考图片最多 6 张；草稿已保留，请在生成前移除多余图片。";
  const roles = sources.map((source) => model3DReferenceRole(config, source, sources.length));
  if (roles.some((role) => !role)) return "多图生成需要为每张图片明确选择视角。";
  if (new Set(roles).size !== roles.length) return "每种视角最多使用一张图片。";
  if (!roles.includes("front_view")) return "参考图片必须包含主视图。";
  return null;
}

export function isModel3DAsset(asset: {
  type?: string; metadata?: Record<string, unknown> | null;
}): boolean {
  return asset.type === "generated_model3d" || asset.metadata?.asset_type === "generated_model3d";
}
