import { AIGC_NODE_REGISTRY_BY_TYPE } from "@/lib/aigc/node-registry";
import {
  SeedreamImageDimensionError,
  isSeedreamImagePresetSize,
  normalizeSeedreamImageSize
} from "@/lib/aigc/image-dimensions";
import {
  SEEDREAM_PRO_MODEL,
  SEEDREAM_LAYER_DECOMPOSITION_DEFAULT_MODEL,
  isSeedreamGenerationMode,
  isSeedreamModel,
  isSeedreamOperation,
  seedreamModelSupportsGenerationMode,
  seedreamModelSupportsOperation
} from "@/lib/aigc/seedream-models";
import type {
  AigcEdge,
  AigcImageOperation,
  AigcImageToImageSize,
  AigcNode,
  AigcPipelineDefinition,
  AigcPipelineDefinitionV2,
  AigcV2Node,
  AigcPortDefinition,
  ImageToImageConfig
} from "@/lib/aigc/types";
import { layerDecompositionAssetError } from "@/lib/aigc/media-validation";
import type { Asset } from "@/lib/api-types";
import { effectiveValidationInput } from "@/lib/aigc/validation-inputs";

type SeedreamImageNode = Extract<AigcNode, { type: "image_to_image" }>;
type SeedreamEditTarget = "image" | "layer" | null;

export interface AigcSeedreamValidationIssue {
  code:
    | "input_connection_limit_exceeded"
    | "input_not_allowed_for_mode"
    | "invalid_media_input"
    | "output_not_allowed_for_mode"
    | "required_input_missing"
    | "edit_target_conflict"
    | "invalid_image_size"
    | "size_not_allowed_for_mode";
  message: string;
  nodeId: string;
}

const OPERATION_LABELS: Record<AigcImageOperation, string> = {
  text_to_image: "文生图",
  image_to_image: "图生图",
  image_edit: "图片编辑",
  layer_decomposition: "图层拆分"
};

export function seedreamImageOperation(
  node: SeedreamImageNode
): AigcImageOperation {
  return node.config.operation ?? "image_to_image";
}

export function seedreamImageTitle(node: SeedreamImageNode): string {
  // Operation label for validation; canvas titles belong to node-display-name.
  return node.config.auto_route ? "生成图片" : OPERATION_LABELS[seedreamImageOperation(node)];
}

export function enableSeedreamAutoRoute(config: ImageToImageConfig): ImageToImageConfig {
  return config.operation === "image_edit" || config.operation === "layer_decomposition"
    ? config
    : { ...config, operation: "image_to_image", auto_route: true };
}

export function normalizeSeedreamImageSizeForStorage(
  size: AigcImageToImageSize
): AigcImageToImageSize {
  try {
    return normalizeSeedreamImageSize(size);
  } catch {
    return size;
  }
}

export function normalizeSeedreamImageConfig(
  config: ImageToImageConfig,
  previousOperation?: AigcImageOperation
): ImageToImageConfig {
  const { auto_route: autoRoute, ...baseConfig } = config;
  const operation = config.operation === undefined ? "image_to_image" : config.operation;
  const requestedMode = config.generation_mode === undefined
    ? "basic" : config.generation_mode;
  if (!isSeedreamOperation(operation) || !isSeedreamModel(config.model) ||
      !isSeedreamGenerationMode(requestedMode)) {
    throw new Error("invalid image generation config");
  }
  const model = seedreamModelSupportsOperation(config.model, operation)
    ? config.model
    : operation === "layer_decomposition" ? SEEDREAM_LAYER_DECOMPOSITION_DEFAULT_MODEL : SEEDREAM_PRO_MODEL;
  let size: AigcImageToImageSize = config.size;

  if (
    operation === "layer_decomposition" &&
    previousOperation !== undefined &&
    previousOperation !== operation
  ) {
    size = "auto";
  } else if (
    operation === "image_edit" &&
    previousOperation !== undefined &&
    previousOperation !== operation &&
    !isSeedreamImagePresetSize(size)
  ) {
    size = "2K";
  } else if (operation === "image_to_image" || operation === "text_to_image") {
    size =
      size === "auto" ? "2K" : normalizeSeedreamImageSizeForStorage(size);
  }

  const generationMode = seedreamModelSupportsGenerationMode(
    model, operation, requestedMode
  ) ? requestedMode : "basic";
  return {
    ...baseConfig,
    ...(operation === "image_to_image" && autoRoute ? { auto_route: true } : {}),
    model,
    operation,
    size,
    generation_mode: generationMode,
    format: generationMode === "rgba" ? "png" : config.format
  } as ImageToImageConfig;
}

export function seedreamImageInputCount(
  edges: readonly AigcEdge[],
  nodeId: string,
  handleId: string
): number {
  return edges.filter(
    (edge) =>
      edge.targetNodeId === nodeId && edge.targetHandle === handleId
  ).length;
}

export function seedreamReferenceCount(node: SeedreamImageNode, edges: readonly AigcEdge[]): number {
  if (seedreamImageOperation(node) === "text_to_image") return 0;
  return seedreamImageInputCount(edges, node.id, "image") ||
    (node.config.local_asset_ids?.image?.length ?? 0);
}

export function seedreamImageEditTarget(
  node: SeedreamImageNode,
  edges: readonly AigcEdge[]
): SeedreamEditTarget {
  if (seedreamImageOperation(node) !== "image_edit") return null;
  const imageCount = seedreamImageInputCount(edges, node.id, "edit_image");
  const layerCount = seedreamImageInputCount(edges, node.id, "edit_layer");
  if (imageCount > 0 && layerCount === 0) return "image";
  if (layerCount > 0 && imageCount === 0) return "layer";
  if (imageCount === 0 && layerCount === 0 &&
      node.config.local_asset_ids?.edit_image?.length) return "image";
  return null;
}

export function isSeedreamImageInputActive(
  node: SeedreamImageNode,
  portId: string,
  edges: readonly AigcEdge[]
): boolean {
  const operation = seedreamImageOperation(node);
  if (operation === "text_to_image") return portId === "prompt";
  if (operation === "image_to_image") {
    return portId === "image" || portId === "prompt";
  }
  if (operation === "layer_decomposition") {
    return portId === "image" || portId === "prompt";
  }
  if (portId === "prompt") return true;
  if (portId !== "edit_image" && portId !== "edit_layer") return false;
  const imageCount = seedreamImageInputCount(edges, node.id, "edit_image");
  const layerCount = seedreamImageInputCount(edges, node.id, "edit_layer");
  if (imageCount > 0 && layerCount > 0) return false;
  // A retained local edit image must not prevent connecting an edit layer.
  if (imageCount === 0 && layerCount === 0) return true;
  const target = seedreamImageEditTarget(node, edges);
  return (
    target === null ||
    (target === "image" && portId === "edit_image") ||
    (target === "layer" && portId === "edit_layer")
  );
}

export function isSeedreamImageOutputActive(
  node: SeedreamImageNode,
  portId: string,
  edges: readonly AigcEdge[]
): boolean {
  const operation = seedreamImageOperation(node);
  if (operation === "text_to_image" || operation === "image_to_image") {
    return portId === "image";
  }
  if (operation === "layer_decomposition") return portId === "layers";
  const target = seedreamImageEditTarget(node, edges);
  return (
    (target === "image" && portId === "image") ||
    (target === "layer" && portId === "edited_layer")
  );
}

export function seedreamImageInputLimit(
  node: SeedreamImageNode,
  port: AigcPortDefinition
): number {
  if (
    port.id === "image" &&
    seedreamImageOperation(node) === "layer_decomposition"
  ) {
    return 1;
  }
  return port.max_connections;
}

export function isSeedreamImageEdgeIncompatible(
  edge: AigcEdge,
  nodes: readonly (AigcNode | AigcV2Node)[],
  edges: readonly AigcEdge[]
): boolean {
  const source = nodes.find((node) => node.id === edge.sourceNodeId);
  if (
    source?.type === "image_to_image" &&
    !isSeedreamImageOutputActive(source, edge.sourceHandle, edges)
  ) {
    return true;
  }
  const target = nodes.find((node) => node.id === edge.targetNodeId);
  return Boolean(
    target?.type === "image_to_image" &&
      !isSeedreamImageInputActive(target, edge.targetHandle, edges)
  );
}

export function validateSeedreamImageDefinition(
  definition:
    | Pick<AigcPipelineDefinition, "nodes" | "edges">
    | Pick<AigcPipelineDefinitionV2, "nodes" | "edges">
): AigcSeedreamValidationIssue[] {
  return definition.nodes.flatMap((node) => {
    const sizeIssue = validateSeedreamImageNodeSize(node);
    if (sizeIssue) return [sizeIssue];
    return node.type === "image_to_image"
      ? validateSeedreamImageNode(node, definition)
      : [];
  });
}

export function validateLayerDecompositionAssets(
  definition:
    | Pick<AigcPipelineDefinition, "nodes" | "edges">
    | Pick<AigcPipelineDefinitionV2, "nodes" | "edges">,
  nodeId: string,
  assets: readonly Asset[]
): AigcSeedreamValidationIssue[] {
  const node = definition.nodes.find((candidate) => candidate.id === nodeId);
  if (
    node?.type !== "image_to_image" ||
    seedreamImageOperation(node) !== "layer_decomposition"
  ) {
    return [];
  }
  const assetById = new Map(assets.map((asset) => [asset.id, asset]));
  const connectedAssets = effectiveValidationInput(definition, node, "image")
    .assetIds.flatMap((id) => {
      const asset = assetById.get(id);
      return asset ? [asset] : [];
    });

  for (const asset of connectedAssets) {
    const message = layerDecompositionAssetError(asset);
    if (message) {
      return [{ code: "invalid_media_input", message, nodeId }];
    }
  }
  return [];
}

function validateSeedreamImageNode(
  node: SeedreamImageNode,
  definition: Parameters<typeof validateSeedreamImageDefinition>[0]
): AigcSeedreamValidationIssue[] {
  const { edges } = definition;
  const registration = AIGC_NODE_REGISTRY_BY_TYPE.get("image_to_image");
  if (!registration) return [];
  const issue = (
    code: AigcSeedreamValidationIssue["code"],
    message: string
  ): AigcSeedreamValidationIssue => ({ code, message, nodeId: node.id });
  const wiredCounts = Object.fromEntries(
    registration.inputs.map((port) => [
      port.id,
      seedreamImageInputCount(edges, node.id, port.id)
    ])
  );
  const counts = Object.fromEntries(registration.inputs.map((port) => [
    port.id,
    isSeedreamImageInputActive(node, port.id, edges)
      ? effectiveValidationInput(definition, node, port.id).count : 0
  ]));

  if (wiredCounts.edit_image > 0 && wiredCounts.edit_layer > 0) {
    return [
      issue(
        "edit_target_conflict",
        "图片编辑只能连接编辑图片或编辑图层中的一个，请断开多余连线"
      )
    ];
  }

  for (const port of registration.inputs) {
    if (
      wiredCounts[port.id] > 0 &&
      !isSeedreamImageInputActive(node, port.id, edges)
    ) {
      return [
        issue(
          "input_not_allowed_for_mode",
          `${port.label}输入不适用于${seedreamImageTitle(node)}模式，请断开对应连线`
        )
      ];
    }
    const limit = seedreamImageInputLimit(node, port);
    const count = Math.max(wiredCounts[port.id], counts[port.id]);
    if (count > limit) {
      return [
        issue(
          "input_connection_limit_exceeded",
          `${port.label}输入最多连接 ${limit} 个，当前为 ${count} 个`
        )
      ];
    }
  }

  const incompatibleOutput = edges.find(
    (edge) =>
      edge.sourceNodeId === node.id &&
      !isSeedreamImageOutputActive(node, edge.sourceHandle, edges)
  );
  if (incompatibleOutput) {
    const port = registration.outputs.find(
      (candidate) => candidate.id === incompatibleOutput.sourceHandle
    );
    return [
      issue(
        "output_not_allowed_for_mode",
        `${port?.label ?? incompatibleOutput.sourceHandle}输出不适用于当前编辑目标或模式，请断开对应连线`
      )
    ];
  }

  const operation = seedreamImageOperation(node);
  if (operation === "text_to_image") {
    return counts.prompt === 0
      ? [issue("required_input_missing", "文生图模式必须填写或连接提示词")]
      : [];
  }
  if (operation === "image_to_image") {
    if (!node.config.auto_route && counts.image === 0) {
      return [issue("required_input_missing", "图生图模式必须选择或连接至少一张图片")];
    }
    if (counts.prompt === 0) {
      return [issue("required_input_missing", "请填写或连接提示词")];
    }
    return [];
  }
  if (operation === "layer_decomposition") {
    return counts.image === 0
      ? [issue("required_input_missing", "图层拆分模式必须选择或连接一张图片")]
      : [];
  }
  if (counts.edit_image + counts.edit_layer === 0) {
    return [
      issue(
        "required_input_missing",
        "图片编辑模式必须选择编辑图片或连接编辑图片／图层"
      )
    ];
  }
  if (counts.prompt === 0) {
    return [issue("required_input_missing", "图片编辑模式必须填写或连接提示词")];
  }

  return [];
}

function validateSeedreamImageNodeSize(
  node: AigcNode | AigcV2Node
): AigcSeedreamValidationIssue | null {
  if (node.type !== "text_to_image" && node.type !== "image_to_image") {
    return null;
  }
  const issue = (
    code: "invalid_image_size" | "size_not_allowed_for_mode",
    message: string
  ): AigcSeedreamValidationIssue => ({ code, message, nodeId: node.id });
  const size: unknown = node.config.size;

  if (node.type === "image_to_image") {
    const operation = seedreamImageOperation(node);
    if (
      ((operation === "image_to_image" || operation === "text_to_image") &&
        size === "auto") ||
      (operation === "image_edit" && !isSeedreamImagePresetSize(size)) ||
      (operation === "layer_decomposition" &&
        size !== "auto" &&
        !isSeedreamImagePresetSize(size))
    ) {
      return issue(
        "size_not_allowed_for_mode",
        `${seedreamImageTitle(node)}模式不支持尺寸 ${String(size)}`
      );
    }
  }

  if (size === "auto") return null;
  try {
    normalizeSeedreamImageSize(size);
    return null;
  } catch (error) {
    return issue(
      "invalid_image_size",
      seedreamImageDimensionErrorMessage(error)
    );
  }
}

function seedreamImageDimensionErrorMessage(error: unknown): string {
  if (!(error instanceof SeedreamImageDimensionError)) {
    return "图片尺寸无效";
  }
  if (error.code === "invalid_format") {
    return "图片尺寸格式必须为 WIDTHxHEIGHT";
  }
  if (error.code === "non_positive") {
    return "图片宽度和高度必须为正整数";
  }
  if (error.code === "pixel_count_out_of_range") {
    return "图片总像素必须在 921,600–4,624,220 之间";
  }
  return "图片宽高比必须在 1:16–16:1 之间";
}
