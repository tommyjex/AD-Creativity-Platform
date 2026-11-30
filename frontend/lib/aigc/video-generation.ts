import { AIGC_NODE_REGISTRY_BY_TYPE } from "@/lib/aigc/node-registry";
import type {
  AigcEdge,
  AigcNode,
  AigcPipelineDefinition,
  AigcPipelineDefinitionV2,
  AigcV2Node,
  AigcPortDefinition,
  AigcVideoGenerationMode,
  VideoGenerationConfig,
  VideoMediaPort,
  VideoPromptPart,
  VideoReferencePort
} from "@/lib/aigc/types";
import type { Asset } from "@/lib/api-types";
import { imagePromptParts, imagePromptText, localImageEntries } from "@/lib/aigc/image-reference-mentions";
import { effectiveValidationEdges, effectiveValidationInput } from "@/lib/aigc/validation-inputs";
import {
  SEEDANCE_ASPECT_RATIOS,
  SEEDANCE_CAPABILITIES,
  isSeedanceDurationValid,
  seedanceInputDurationLimit,
  seedanceSupportsAudioOnlyReference,
  seedanceVideoInputMinimum
} from "@/lib/seedance";

type VideoGenerationNode = Extract<AigcNode, { type: "video_generation" }>;
type VideoDefinition =
  | Pick<AigcPipelineDefinition, "nodes" | "edges">
  | Pick<AigcPipelineDefinitionV2, "nodes" | "edges">;

const REFERENCE_PORTS = {
  reference_images: { kind: "image", label: "图片", token: "图" },
  reference_videos: { kind: "video", label: "视频", token: "视频" },
  reference_audios: { kind: "audio", label: "音频", token: "音频" }
} as const;

type VideoInventorySource = { key: string; assetId: string | null; edge: AigcEdge | null };
export type VideoReferenceEntry = VideoInventorySource & {
  port: VideoReferencePort;
  kind: "image" | "video" | "audio";
  index: number;
  label: string;
};
export type VideoMediaEntry = VideoReferenceEntry | (VideoInventorySource & {
  port: "first_frame" | "last_frame";
  kind: "image";
  index: null;
  label: string;
});

export function localVideoEntries(ids: readonly string[], slots?: readonly string[]) {
  return localImageEntries(ids, slots);
}

export function videoMediaInventory(
  definition: VideoDefinition,
  node: VideoGenerationNode
): VideoMediaEntry[] {
  const ports = AIGC_NODE_REGISTRY_BY_TYPE.get(node.type)?.inputs ?? [];
  return ports.flatMap((port): VideoMediaEntry[] => {
    if (port.id === "prompt" || !isVideoPortActive(port, node.config.generation_mode)) return [];
    const handle = port.id as VideoMediaPort;
    const edges = effectiveValidationEdges(definition, node.id, handle, { includeOverLimit: true });
    const reference = handle === "first_frame" || handle === "last_frame" ? null : handle;
    const ids = node.config.local_asset_ids?.[handle] ?? [];
    const sources: VideoInventorySource[] = edges.length
      ? edges.map((edge) => {
          const source = definition.nodes.find((candidate) => candidate.id === edge.sourceNodeId);
          return {
            key: `edge:${edge.id}`,
            assetId: source && "asset_id" in source.config ? source.config.asset_id : null,
            edge
          };
        })
      : localVideoEntries(ids, reference ? node.config.local_reference_slots?.[reference] : undefined)
          .map(({ id, slot }) => ({ key: `local:${handle}:${slot}`, assetId: id, edge: null }));
    return sources.map((source, index) => reference
      ? {
          ...source,
          port: reference,
          kind: REFERENCE_PORTS[reference].kind,
          index: index + 1,
          label: `@${REFERENCE_PORTS[reference].label}${index + 1}`
        }
      : { ...source, port: handle as "first_frame" | "last_frame", kind: "image", index: null, label: port.label });
  });
}

export function videoReferenceInventory(
  definition: VideoDefinition,
  node: VideoGenerationNode
): VideoReferenceEntry[] {
  return videoMediaInventory(definition, node).filter((item) => item.index !== null);
}

export function videoPromptText(parts: readonly VideoPromptPart[]): string {
  return imagePromptText(parts);
}

export function videoPromptParts(
  config: Pick<VideoGenerationConfig, "local_prompt" | "local_prompt_parts">
): VideoPromptPart[] {
  return imagePromptParts(config);
}

export function projectVideoPrompt(
  parts: readonly VideoPromptPart[],
  inventory: readonly VideoReferenceEntry[]
): string {
  const tokens = new Map(inventory.map(({ key, port, index }) => [
    key, `(参考@${REFERENCE_PORTS[port].token}${index})`
  ]));
  return parts.map((part) => part.type === "text" ? part.text : tokens.get(part.key) ?? part.name).join("");
}

export interface AigcVideoValidationIssue {
  code:
    | "audio_only_not_supported"
    | "input_connection_limit_exceeded"
    | "input_not_allowed_for_mode"
    | "invalid_aspect_ratio"
    | "invalid_duration"
    | "invalid_resolution"
    | "invalid_media_input"
    | "reference_input_required"
    | "required_input_missing"
    | "reference_video_required";
  message: string;
  nodeId: string;
  portId?: string;
}

export function isVideoPortActive(
  port: AigcPortDefinition,
  mode: AigcVideoGenerationMode
): boolean {
  return port.modes.length === 0 || port.modes.includes(mode);
}

export function videoInputLimit(
  node: VideoGenerationNode,
  port: AigcPortDefinition
): number {
  const capabilities = SEEDANCE_CAPABILITIES[node.config.model];
  if (port.id === "reference_images") {
    return capabilities.maxReferenceImages;
  }
  if (port.id === "reference_videos") {
    return capabilities.maxReferenceVideos;
  }
  if (port.id === "reference_audios") {
    return capabilities.maxReferenceAudios;
  }
  return port.max_connections;
}

export function videoInputCount(
  edges: readonly AigcEdge[],
  nodeId: string,
  handleId: string
): number {
  return edges.filter(
    (edge) =>
      edge.targetNodeId === nodeId && edge.targetHandle === handleId
  ).length;
}

export function isVideoEdgeIncompatible(
  edge: AigcEdge,
  nodes: readonly (AigcNode | AigcV2Node)[]
): boolean {
  const target = nodes.find((node) => node.id === edge.targetNodeId);
  if (target?.type !== "video_generation") return false;
  const port = AIGC_NODE_REGISTRY_BY_TYPE.get(target.type)?.inputs.find(
    (candidate) => candidate.id === edge.targetHandle
  );
  return Boolean(
    port && !isVideoPortActive(port, target.config.generation_mode)
  );
}

export function videoGenerationModeWarnings(definition: VideoDefinition): AigcVideoValidationIssue[] {
  const warnings = new Map<string, AigcVideoValidationIssue>();
  for (const edge of definition.edges) {
    if (!isVideoEdgeIncompatible(edge, definition.nodes)) continue;
    const port = AIGC_NODE_REGISTRY_BY_TYPE.get("video_generation")?.inputs.find(
      (candidate) => candidate.id === edge.targetHandle
    );
    if (!port) continue;
    warnings.set(`${edge.targetNodeId}\0${port.id}`, {
      code: "input_not_allowed_for_mode",
      nodeId: edge.targetNodeId,
      portId: port.id,
      message: `${port.label}不适用于当前生成模式，暂不参与生成`
    });
  }
  return [...warnings.values()];
}

export function validateVideoGenerationDefinition(
  definition:
    | Pick<AigcPipelineDefinition, "nodes" | "edges">
    | Pick<AigcPipelineDefinitionV2, "nodes" | "edges">
): AigcVideoValidationIssue[] {
  return definition.nodes.flatMap((node) =>
    node.type === "video_generation"
      ? validateVideoGenerationNode(node, definition)
      : []
  );
}

export function validateVideoGenerationAssets(
  definition:
    | Pick<AigcPipelineDefinition, "nodes" | "edges">
    | Pick<AigcPipelineDefinitionV2, "nodes" | "edges">,
  nodeId: string,
  assets: readonly Asset[]
): AigcVideoValidationIssue[] {
  const node = definition.nodes.find((candidate) => candidate.id === nodeId);
  if (node?.type !== "video_generation") return [];
  const assetById = new Map(assets.map((asset) => [asset.id, asset]));
  if (node.config.generation_mode !== "multimodal_reference") return [];
  const inventory = videoReferenceInventory(definition, node);
  const connected = (handle: VideoReferencePort) =>
    inventory.flatMap(({ port, assetId }) => {
      const asset = port === handle && assetId !== null ? assetById.get(assetId) : undefined;
      return asset ? [asset] : [];
    });
  const maximum = seedanceInputDurationLimit(node.config.model);
  const videoMinimum = seedanceVideoInputMinimum(
    node.config.model,
    node.config.task_type ?? "generate"
  );
  const videos = connected("reference_videos");
  const audios = connected("reference_audios");
  for (const [label, items, minimum] of [
    ["参考视频", videos, videoMinimum],
    ["参考音频", audios, 2]
  ] as const) {
    const inspected = items.filter(
      (asset) => asset.metadata.inspection_version === 1
    );
    for (const asset of inspected) {
      const duration = metadataNumber(asset, "duration_seconds");
      if (duration === null || duration < minimum || duration > maximum) {
        return [{
          code: "invalid_media_input",
          message: `${label}时长需为 ${minimum}-${maximum} 秒`,
          nodeId
        }];
      }
    }
    const total = inspected.reduce(
      (sum, asset) => sum + (metadataNumber(asset, "duration_seconds") ?? 0),
      0
    );
    if (total > maximum) {
      return [{
        code: "invalid_media_input",
        message: `${label}总时长 ${formatSeconds(total)}，不能超过 ${maximum} 秒`,
        nodeId
      }];
    }
  }
  return [];
}

function validateVideoGenerationNode(
  node: VideoGenerationNode,
  definition: Parameters<typeof validateVideoGenerationDefinition>[0]
): AigcVideoValidationIssue[] {
  const { edges } = definition;
  const registration = AIGC_NODE_REGISTRY_BY_TYPE.get("video_generation");
  if (!registration) return [];
  const wiredCounts = Object.fromEntries(
    registration.inputs.map((port) => [
      port.id,
      videoInputCount(edges, node.id, port.id)
    ])
  );
  const counts = Object.fromEntries(registration.inputs.map((port) => [
    port.id, isVideoPortActive(port, node.config.generation_mode)
      ? effectiveValidationInput(definition, node, port.id).count : 0
  ]));
  const issue = (
    code: AigcVideoValidationIssue["code"],
    message: string,
    portId?: string
  ): AigcVideoValidationIssue => ({
    code,
    message,
    nodeId: node.id,
    ...(portId ? { portId } : {})
  });

  for (const port of registration.inputs) {
    if (!isVideoPortActive(port, node.config.generation_mode)) continue;
    const limit = videoInputLimit(node, port);
    const count = Math.max(wiredCounts[port.id], counts[port.id]);
    if (count > limit) {
      return [
        issue(
          "input_connection_limit_exceeded",
          `${port.label}最多连接 ${limit} 个素材，当前为 ${count} 个`,
          port.id
        )
      ];
    }
  }

  const capabilities = SEEDANCE_CAPABILITIES[node.config.model];
  if (
    !(capabilities.resolutions as readonly string[]).includes(
      node.config.resolution
    )
  ) {
    return [issue("invalid_resolution", "当前模型不支持所选分辨率")];
  }
  if (!isSeedanceDurationValid(node.config.model, node.config.duration_seconds)) {
    return [issue("invalid_duration", "当前模型不支持所选视频时长")];
  }
  if (
    !(SEEDANCE_ASPECT_RATIOS as readonly string[]).includes(
      node.config.aspect_ratio
    )
  ) {
    return [issue("invalid_aspect_ratio", "宽高比配置无效")];
  }

  if (
    node.config.generation_mode === "text_to_video" &&
    counts.prompt === 0
  ) {
    return [issue("required_input_missing", "文生视频模式必须填写或连接提示词")];
  }
  if (
    (node.config.generation_mode === "first_frame" ||
      node.config.generation_mode === "first_last_frame") &&
    counts.first_frame === 0
  ) {
    return [issue("required_input_missing", "当前模式必须选择或连接首帧图片")];
  }
  if (
    node.config.generation_mode === "first_last_frame" &&
    counts.last_frame === 0
  ) {
    return [issue("required_input_missing", "首尾帧模式必须选择或连接尾帧图片")];
  }
  if (node.config.generation_mode === "multimodal_reference") {
    const referenceCount =
      counts.reference_images +
      counts.reference_videos +
      counts.reference_audios;
    if (counts.prompt + referenceCount === 0) {
      return [
        issue(
          "reference_input_required",
          "全模态参考模式至少需要提示词或一种参考素材"
        )
      ];
    }
    if (
      !seedanceSupportsAudioOnlyReference(node.config.model) &&
      counts.reference_audios > 0 &&
      counts.reference_images + counts.reference_videos === 0
    ) {
      return [
        issue(
          "audio_only_not_supported",
          "Seedance 2.0 系列仅有音频时，还需连接参考图片或参考视频"
        )
      ];
    }
    if (
      ((node.config.task_type ?? "generate") === "edit" ||
        (node.config.task_type ?? "generate") === "extend") &&
      counts.reference_videos === 0
    ) {
      return [
        issue(
          "reference_video_required",
          `${node.config.task_type === "edit" ? "编辑" : "延长"}任务必须连接参考视频`
        )
      ];
    }
  }
  return [];
}

export function videoGenerationPromptLengthWarning(
  definition: VideoDefinition,
  node: VideoGenerationNode
): string | null {
  const [wire] = effectiveValidationEdges(definition, node.id, "prompt");
  if (wire) {
    const source = definition.nodes.find((candidate) => candidate.id === wire.sourceNodeId);
    return source?.type === "text" || source?.type === "text_input"
      ? seedancePromptLengthWarning(source.config.text)
      : null;
  }
  return seedancePromptLengthWarning(projectVideoPrompt(
    videoPromptParts(node.config),
    videoReferenceInventory(definition, node)
  ));
}

export function seedancePromptLengthWarning(text: string): string | null {
  const maxCharacters = 12000;
  if (text.length > maxCharacters) {
    const characters = [...text].length;
    if (characters > maxCharacters) {
      return `实际生成提示词为 ${characters} 个字符，超过 ${maxCharacters} 字符上限`;
    }
  }
  const trimmed = text.trim();
  if (!trimmed) return null;
  const chineseCharacters = [...trimmed].filter((character) =>
    /[\u3400-\u9fff]/u.test(character)
  ).length;
  if (chineseCharacters > 500) {
    return `中文提示词约 ${chineseCharacters} 字，建议不超过 500 字`;
  }
  const englishWords = trimmed
    .replace(/[\u3400-\u9fff]/gu, " ")
    .match(/[A-Za-z]+(?:['’-][A-Za-z]+)*/g)?.length ?? 0;
  return englishWords > 1000
    ? `英文提示词约 ${englishWords} 词，建议不超过 1000 词`
    : null;
}

function metadataNumber(asset: Asset, key: string): number | null {
  const value = asset.metadata[key];
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : null;
}

function formatSeconds(value: number): string {
  return `${Math.round(value * 10) / 10} 秒`;
}
