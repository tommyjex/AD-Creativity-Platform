import { getAigcConnectionValidationError } from "@/lib/aigc/connection-validation";
import type { AigcNode, AigcV2Node, AigcEdge } from "@/lib/aigc/types";

type Definition = {
  nodes: readonly (AigcNode | AigcV2Node)[];
  edges: readonly AigcEdge[];
};

export function effectiveValidationEdges(
  definition: Definition,
  nodeId: string,
  portId: string,
  { includeOverLimit = false } = {}
): AigcEdge[] {
  // Legacy definitions still enter these helpers before editor migration.
  const aliases: Record<string, string> = {
    text_input: "text", image_input: "image",
    video_input: "video", audio_input: "audio",
    text_output: "text", image_output: "image",
    video_output: "video", audio_output: "audio"
  };
  const nodes = definition.nodes.map((item) => ({
    ...item, type: aliases[item.type] ?? item.type
  })) as AigcV2Node[];
  return definition.edges.filter((edge) => {
    if (edge.targetNodeId !== nodeId || edge.targetHandle !== portId) return false;
    const error = getAigcConnectionValidationError({
      source: edge.sourceNodeId, sourceHandle: edge.sourceHandle,
      target: edge.targetNodeId, targetHandle: edge.targetHandle
    }, nodes, definition.edges.filter((candidate) => candidate.id !== edge.id));
    return error === null || (includeOverLimit && error === "target_connection_limit");
  });
}

export function effectiveValidationInput(
  definition: Definition,
  node: AigcNode | AigcV2Node,
  portId: string
): { count: number; assetIds: string[]; wired: boolean } {
  const edges = effectiveValidationEdges(definition, node.id, portId);
  if (edges.length) {
    return {
      wired: true,
      count: edges.length,
      assetIds: edges.flatMap((edge) => {
        const source = definition.nodes.find((item) => item.id === edge.sourceNodeId);
        return source && "asset_id" in source.config && source.config.asset_id
          ? [source.config.asset_id] : [];
      })
    };
  }
  const config = node.config as {
    local_prompt?: string | null;
    local_asset_ids?: Record<string, string[]>;
  };
  const assetIds = [...(config.local_asset_ids?.[portId] ?? [])];
  return {
    wired: false,
    count: portId === "prompt" ? Number(Boolean(config.local_prompt?.trim())) : assetIds.length,
    assetIds
  };
}
