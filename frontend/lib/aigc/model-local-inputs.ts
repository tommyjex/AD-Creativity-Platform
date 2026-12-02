import type { ModelLocalAssetConfig, VideoGenerationConfig, VideoPromptPart } from "@/lib/aigc/types";

export const AIGC_LOCAL_ASSET_PORTS: Record<string, Readonly<Record<string, number>>> = {
  llm: { image: 1 },
  text_to_image: { image: 10, edit_image: 1 },
  image_to_image: { image: 10, edit_image: 1 },
  // Audio assets/speakers live in local_audio_slots; limits are run-time checks.
  audio_generation: { reference_images: Number.POSITIVE_INFINITY },
  model3d_generation: { reference_images: Number.POSITIVE_INFINITY, mesh_to_texture: 1 },
  video_generation: {
    first_frame: 1, last_frame: 1, reference_images: 30,
    reference_videos: 10, reference_audios: 10
  },
  video_enhancement: { video: 1 },
  video_face_blur: { video: 1 },
  video_subtitle_extraction: { video: 1 }
};

export function normalizeModelLocalInputs(
  config: Record<string, unknown>,
  nodeType: string
): { local_prompt?: string | null } & ModelLocalAssetConfig<string> {
  const result: { local_prompt?: string | null } & ModelLocalAssetConfig<string> = {};
  const ports = AIGC_LOCAL_ASSET_PORTS[nodeType];
  if (!ports) return result;
  if (config.local_prompt !== undefined) {
    if (!["llm", "text_to_image", "image_to_image", "video_generation", "audio_generation"].includes(nodeType)) {
      throw new Error("local_prompt is unsupported");
    }
    if (config.local_prompt !== null && typeof config.local_prompt !== "string") {
      throw new Error("local_prompt must be text");
    }
    result.local_prompt = config.local_prompt as string | null;
  }
  if (config.local_asset_ids !== undefined) {
    const assets = config.local_asset_ids;
    if (typeof assets !== "object" || assets === null || Array.isArray(assets)) {
      throw new Error("local_asset_ids must be a port map");
    }
    result.local_asset_ids = {};
    for (const [port, ids] of Object.entries(assets)) {
      if (!Object.hasOwn(ports, port)) throw new Error("unsupported local asset port");
      if (!Array.isArray(ids) || ids.length > ports[port] || ids.some(
        (id) => typeof id !== "string" || !id.trim() || id.trim().length > 120
      )) {
        throw new Error("invalid local asset list");
      }
      result.local_asset_ids[port] = ids.map((id: string) => id.trim());
    }
  }
  return result;
}

export function normalizeVideoPromptFields(config: Record<string, unknown>): Pick<
  VideoGenerationConfig, "local_prompt_parts" | "local_reference_slots"
> {
  const { local_prompt_parts: parts, local_reference_slots: slots } = config;
  const result: ReturnType<typeof normalizeVideoPromptFields> = {};
  if (parts !== undefined) {
    if (!Array.isArray(parts) || !parts.every(isVideoPromptPart)) {
      throw new Error("invalid video prompt parts");
    }
    if (parts.length) result.local_prompt_parts = parts;
  }
  if (slots !== undefined) {
    if (!slots || typeof slots !== "object" || Array.isArray(slots)) {
      throw new Error("invalid video reference slots");
    }
    const ports = AIGC_LOCAL_ASSET_PORTS.video_generation;
    for (const [port, ids] of Object.entries(slots)) {
      if (!port.startsWith("reference_") || !Object.hasOwn(ports, port) ||
        !Array.isArray(ids) || ids.length > ports[port] || new Set(ids).size !== ids.length || ids.some(
          // Legacy slots include the asset ID and its original ordinal.
          (id) => typeof id !== "string" || !id.length || [...id].length > 130
        )) {
        throw new Error("invalid video reference slots");
      }
    }
    if (Object.keys(slots).length) {
      result.local_reference_slots = slots as VideoGenerationConfig["local_reference_slots"];
    }
  }
  return result;
}

function isVideoPromptPart(value: unknown): value is VideoPromptPart {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const part = value as Record<string, unknown>;
  const keys = Object.keys(part).length;
  if (part.type === "text") return keys === 2 && typeof part.text === "string";
  return part.type === "reference" && keys === 3 &&
    typeof part.key === "string" && part.key.length > 0 && [...part.key].length <= 160 &&
    typeof part.name === "string" && part.name.length > 0;
}
