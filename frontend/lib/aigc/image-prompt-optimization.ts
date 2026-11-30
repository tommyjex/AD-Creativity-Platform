import { getAigcConnectionValidationError } from "./connection-validation";
import { imagePromptParts, localImageEntries } from "./image-reference-mentions";
import { resolvePromptOptimizationSourceImage } from "./prompt-optimization-context";
import {
  enableSeedreamAutoRoute,
  isSeedreamImageInputActive,
  seedreamImageOperation
} from "./seedream-image";
import type {
  AigcPipelineDefinitionV2,
  AigcPipelineRunDetail,
  AigcPromptOptimizeRequest,
  AigcV2Node,
  ImagePromptPart
} from "./types";

type ImageNode = Extract<AigcV2Node, { type: "text_to_image" | "image_to_image" }>;
type ImageReference = Extract<ImagePromptPart, { type: "reference" }>;

export function supportsImagePromptOptimization(node: AigcV2Node): node is ImageNode {
  return node.type === "text_to_image" || (node.type === "image_to_image" &&
    ["image_to_image", "text_to_image"].includes(seedreamImageOperation(node)));
}

export function imagePromptOptimizationInput(
  definition: AigcPipelineDefinitionV2,
  nodeId: string,
  compact: boolean,
  runDetail: AigcPipelineRunDetail | null
) {
  const node = definition.nodes.find(({ id }) => id === nodeId);
  if (!node || !supportsImagePromptOptimization(node)) return null;
  const effective = node.type === "image_to_image" && compact
    ? { ...node, config: enableSeedreamAutoRoute(node.config) }
    : node;
  const incoming = definition.edges.filter((edge) => edge.targetNodeId === nodeId);
  const valid = incoming.filter((edge) => ["prompt", "image"].includes(edge.targetHandle) &&
    !getAigcConnectionValidationError({
    source: edge.sourceNodeId, sourceHandle: edge.sourceHandle,
    target: nodeId, targetHandle: edge.targetHandle
  }, definition.nodes, definition.edges.filter(({ id }) => id !== edge.id)));
  if (valid.some((edge) => edge.targetHandle === "prompt")) return null;

  const usesImages = effective.type === "image_to_image" &&
    isSeedreamImageInputActive(effective, "image", definition.edges);
  const wired = usesImages ? valid.filter((edge) => edge.targetHandle === "image") : [];
  const local = usesImages && !wired.length
    ? localImageEntries(node.config.local_asset_ids?.image ?? [], node.config.local_image_slots)
    : [];
  const count = wired.length || local.length;
  const targetType = usesImages && count ? "image_to_image" : "text_to_image";
  const sourceImage = wired.length === 1 && incoming.filter((edge) =>
    ["image", "edit_image", "edit_layer"].includes(edge.targetHandle)
  ).length === 1 ? resolvePromptOptimizationSourceImage(definition, nodeId, runDetail) : null;
  const parts = imagePromptParts(node.config);
  const commonConfig = {
    model: effective.config.model,
    aspect_ratio: effective.config.aspect_ratio,
    size: effective.config.size === "auto" ? "2K" as const : effective.config.size,
    generation_mode: effective.config.generation_mode
  };
  const bindings = wired.map((edge) => {
    const source = definition.nodes.find(({ id }) => id === edge.sourceNodeId);
    const result = runDetail?.nodes.find(({ node_id }) => node_id === edge.sourceNodeId);
    return [edge, source?.type === "image" ? source.config.asset_id : null,
      result?.result.assets.map(({ asset_id, available }) => [asset_id, available])];
  });
  return {
    bindings: new Set([...wired.map(({ id }) => `edge:${id}`), ...local.map(({ slot }) => `local:${slot}`)]),
    commonConfig,
    count,
    parts,
    sourceImage,
    targetType,
    signature: JSON.stringify([node.type, node.config, commonConfig, targetType, local, incoming, bindings, sourceImage])
  };
}

export function encodeImagePrompt(parts: readonly ImagePromptPart[]) {
  const references = new Map<string, ImageReference>();
  const original = parts.map((part) => part.type === "text" ? part.text : part.name).join("");
  let prefix = "[[AIGC_IMAGE_REF_";
  while (original.includes(prefix)) prefix += "_";
  const text = parts.map((part) => {
    if (part.type === "text") return part.text;
    const marker = `${prefix}${references.size + 1}]]`;
    references.set(marker, part);
    return marker;
  }).join("");
  return { prefix, references, text };
}

export function decodeImagePrompt(text: string, encoded: ReturnType<typeof encodeImagePrompt>): ImagePromptPart[] | null {
  if (!text.trim()) return null;
  const { prefix, references } = encoded;
  if (references.size === 0) return [{ type: "text", text }];
  const remaining = new Map(references);
  const parts: ImagePromptPart[] = [];
  let cursor = 0;
  for (let start = text.indexOf(prefix); start !== -1; start = text.indexOf(prefix, cursor)) {
    const end = text.indexOf("]]", start + prefix.length);
    if (end === -1) return null;
    const marker = text.slice(start, end + 2);
    const reference = remaining.get(marker);
    if (!reference) return null;
    if (start > cursor) parts.push({ type: "text", text: text.slice(cursor, start) });
    parts.push(reference);
    remaining.delete(marker);
    cursor = end + 2;
  }
  if (remaining.size > 0) return null;
  if (cursor < text.length) parts.push({ type: "text", text: text.slice(cursor) });
  return parts;
}

export function buildLocalImagePromptOptimizationRequest(
  nodeId: string,
  input: NonNullable<ReturnType<typeof imagePromptOptimizationInput>>,
  encoded: ReturnType<typeof encodeImagePrompt>,
  pipeline?: { id: string; revision: number; definition: AigcPipelineDefinitionV2 }
): AigcPromptOptimizeRequest {
  const common = {
    optimization_direction: encoded.references.size
      ? `以 ${encoded.prefix} 开头、以 ]] 结尾的标记表示绑定的参考图。每个标记必须原样保留且只出现一次，勿翻译、增加或替换；保留每张图与其描述的对应关系。`
      : "",
    reference_instructions: [],
    target_node_id: nodeId,
    text: encoded.text
  };
  if (input.targetType === "text_to_image") {
    return { ...common, target_type: "text_to_image", target_config: { ...input.commonConfig, reference_image_count: 0 } };
  }
  return {
    ...common,
    target_type: "image_to_image",
    target_config: { ...input.commonConfig, operation: "image_to_image", reference_image_count: input.count },
    ...(pipeline && input.sourceImage ? {
      pipeline_context: {
        base_revision: pipeline.revision,
        pipeline_id: pipeline.id,
        definition_snapshot: pipeline.definition,
        source_image: input.sourceImage
      }
    } : {})
  };
}
