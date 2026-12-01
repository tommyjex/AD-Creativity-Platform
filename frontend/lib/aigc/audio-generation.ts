import { imagePromptParts, imagePromptText } from "./image-reference-mentions";
import { AIGC_AUDIO_DEFAULT_SAMPLE_RATES, AIGC_AUDIO_SAMPLE_RATES } from "./audio-generation-contract";
import { detectAigcMediaFileKind, validateAigcMediaFile, type MediaCompatibility } from "./media-validation";
import type { Asset } from "@/lib/api-types";
import type {
  AigcEdge, AigcPipelineDefinitionV2, AigcV2Node, AudioGenerationConfig,
  AudioGenerationFormat, AudioGenerationSampleRate, AudioPromptPart
} from "./types";

export type AudioGenerationNode = Extract<AigcV2Node, { type: "audio_generation" }>;
export interface AudioReferenceEntry {
  key: string;
  kind: "audio" | "image";
  label: string;
  assetId: string | null;
  speaker: string | null;
  edge: AigcEdge | null;
}

export const AUDIO_SAMPLE_RATES = AIGC_AUDIO_SAMPLE_RATES;

export function audioFormatPatch(
  format: AudioGenerationFormat,
  currentSampleRate?: AudioGenerationSampleRate
): Pick<AudioGenerationConfig, "format" | "sample_rate"> {
  // 已显式选择且在新格式中合法的采样率可保留，否则切换为该格式默认值。
  const sample_rate = currentSampleRate !== undefined && AUDIO_SAMPLE_RATES[format].includes(currentSampleRate)
    ? currentSampleRate
    : AIGC_AUDIO_DEFAULT_SAMPLE_RATES[format];
  return { format, sample_rate };
}

export function audioReferenceInventory(
  definition: Pick<AigcPipelineDefinitionV2, "nodes" | "edges">,
  node: AudioGenerationNode
): AudioReferenceEntry[] {
  return (["audio", "image"] as const).flatMap((kind) => {
    const port = kind === "audio" ? "reference_audios" : "reference_images";
    const edges = definition.edges.filter((edge) => edge.targetNodeId === node.id && edge.targetHandle === port);
    // A connected but unavailable source still owns its port; never reveal the local fallback.
    const sources = edges.length ? edges.map((edge) => {
      const source = definition.nodes.find((candidate) => candidate.id === edge.sourceNodeId);
      return { key: `edge:${edge.id}`, edge, speaker: null,
        assetId: source && "asset_id" in source.config &&
          !definition.edges.some((candidate) => candidate.targetNodeId === source.id)
          ? source.config.asset_id : null };
    }) : kind === "audio" ? (node.config.local_audio_slots ?? []).map((slot) => ({
      key: `local:${slot.id}`, edge: null,
      speaker: slot.type === "speaker" ? slot.speaker : null,
      assetId: slot.type === "asset" ? slot.asset_id : null
    })) : (node.config.local_asset_ids?.reference_images ?? []).map((id, index) => ({
      key: `image:${index}:${id}`, edge: null, speaker: null, assetId: id
    }));
    return sources.map((source, index) => ({
      ...source, kind, label: kind === "audio" ? `@音频${index + 1}` : "参考图片"
    }));
  });
}

export const audioPromptParts = imagePromptParts;
export const audioPromptText = imagePromptText;

export function projectAudioPrompt(parts: readonly AudioPromptPart[], inventory: readonly AudioReferenceEntry[]): string {
  const labels = new Map(inventory.filter((entry) => entry.kind === "audio").map((entry) => [entry.key, entry.label]));
  return parts.map((part) => part.type === "text" ? part.text : labels.get(part.key) ?? part.name).join("");
}

export function audioReferenceConflict(inventory: readonly AudioReferenceEntry[]): string | null {
  const audios = inventory.filter((entry) => entry.kind === "audio").length;
  const images = inventory.length - audios;
  if (audios && images) return "参考图片与音频或音色 ID 互斥，请移除冲突素材或断开对应连线；已有素材已保留。";
  if (audios > 3) return "音频和音色 ID 合计最多 3 个参考槽位。";
  if (images > 1) return "最多使用 1 张参考图片，请移除多余素材。";
  return null;
}

export const AUDIO_REFERENCE_ACCEPT = ".mp3,.wav,.jpg,.jpeg,.png,.webp,audio/mpeg,audio/wav,audio/x-wav,image/jpeg,image/png,image/webp";

export function audioReferenceFileError(file: Pick<File, "name" | "size" | "type">): string | null {
  const kind = detectAigcMediaFileKind(file);
  const extension = file.name.split(".").pop()?.toLowerCase();
  if ((kind !== "audio" && kind !== "image") ||
    !["mp3", "wav", "jpg", "jpeg", "png", "webp"].includes(extension ?? "") ||
    validateAigcMediaFile(kind, file)) return "参考素材仅支持 MP3/WAV 或 JPEG/PNG/WebP。";
  return file.size > 10 * 1024 * 1024 ? "每个参考素材不超过 10 MB。" : null;
}

export function audioReferenceAssetCompatibility(asset: Asset): MediaCompatibility {
  const mime = asset.mime_type?.split(";", 1)[0].trim().toLowerCase();
  if (mime && !["audio/mpeg", "audio/wav", "audio/x-wav", "image/jpeg", "image/png", "image/webp"].includes(mime)) {
    return { state: "incompatible", message: "仅支持 MP3/WAV 或 JPEG/PNG/WebP" };
  }
  if (asset.size_bytes != null && asset.size_bytes > 10 * 1024 * 1024) {
    return { state: "incompatible", message: "每个参考素材不超过 10 MB" };
  }
  const duration = asset.metadata?.duration_seconds ?? asset.metadata?.duration;
  if ((mime?.startsWith("audio/") || asset.type === "generated_audio" || asset.type === "uploaded_audio") &&
    typeof duration === "number" && duration > 30) return { state: "incompatible", message: "参考音频每条不超过 30 秒" };
  return { state: "pending", message: "执行前检测" };
}
