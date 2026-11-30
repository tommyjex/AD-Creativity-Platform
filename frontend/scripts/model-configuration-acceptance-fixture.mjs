import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { makePng } from "./seedream55-acceptance-fixture.mjs";

export { makePng };
export const MODEL_ID = "controlled-model";
export const IMAGE_IDS = ["controlled-image-one", "controlled-image-two"];
export const VIDEO_ID = "controlled-video";
export const SRT = "1\n00:00:00,000 --> 00:00:01,000\nControlled subtitle\n";
export const families = [
  { type: "llm", output: "text", prompt: true, assetPort: "image" },
  { type: "image_to_image", output: "image", prompt: true, assetPort: "image" },
  { type: "video_generation", output: "video", prompt: true, assetPort: "first_frame" },
  { type: "video_enhancement", output: "video", assetPort: "video" },
  { type: "video_face_blur", output: "video", assetPort: "video" },
  { type: "video_subtitle_extraction", output: "subtitle", assetPort: "video" },
  { type: "text_to_image", output: "image", prompt: true }
];
const configs = {
  llm: { model: "doubao-seed-evolving", system_prompt: "", temperature: 0.7 },
  image_to_image: { model: "doubao-seedream-5-0-pro-260628", operation: "image_to_image",
    generation_mode: "basic", aspect_ratio: "1:1", size: "2K", format: "png" },
  text_to_image: { model: "doubao-seedream-5-0-pro-260628",
    generation_mode: "basic", aspect_ratio: "1:1", size: "2K", format: "png" },
  video_generation: { model: "doubao-seedance-2-5-260628", generation_mode: "first_frame",
    task_type: "generate", resolution: "720p", aspect_ratio: "16:9",
    duration_seconds: 5, generate_audio: false },
  video_enhancement: { tool_version: "standard", scene: "common", enhance_style: "hd",
    resolution_mode: "preset", resolution: "720p", resolution_limit: null,
    fps: null, bit_depth: 8, bitrate_mode: "level", bitrate_level: "medium", bitrate: null },
  video_face_blur: { mask_mode: "mosaic", mask_strength: "medium" },
  video_subtitle_extraction: {}
};
export function edge(id, sourceNodeId, sourceHandle, targetNodeId, targetHandle) {
  return { id, sourceNodeId, sourceHandle, targetNodeId, targetHandle };
}
export function node(id, type, x, y, config) {
  return { id, type, position: { x, y }, size: { width: 260, height: 220 }, config };
}
export function makeFixture(type = "llm", scenario = "direct", mode = "pipeline") {
  const family = families.find((item) => item.type === type);
  assert(family);
  const definition = {
    schemaVersion: 2,
    nodes: [node(MODEL_ID, type, 50, 30, {
      ...configs[type], ...(family.prompt ? { local_prompt: "" } : {})
    }), node("unrelated-model", "llm", 750, 320, {
      ...configs.llm, local_prompt: "Unrelated branch must not execute"
    })],
    edges: [], viewport: { x: 20, y: 20, zoom: 1 }
  };
  if (scenario === "wired") {
    definition.nodes[0].config.local_prompt = "Retained local fallback";
    definition.nodes.push(node("wired-prompt", "text", 50, 330, {
      text: "Historical wired prompt", title: null, bbox_references: [], upstream_text_override: null
    }));
    definition.edges.push(edge("historical-prompt-edge", "wired-prompt", "text", MODEL_ID, "prompt"));
    if (family.assetPort === "image") {
      definition.nodes[0].config.local_asset_ids = { image: [IMAGE_IDS[1]] };
      definition.nodes.push(node("wired-image", "image", 370, 330, {
        asset_id: IMAGE_IDS[0], title: null, bbox: null, bbox_asset_id: null
      }));
      definition.edges.push(edge("historical-image-edge", "wired-image", "image", MODEL_ID, "image"));
    }
  }
  if (scenario === "downstream") {
    definition.nodes.push(node("manual-output", family.output, 700, 30, outputConfig(family.output)));
    definition.edges.push(edge("existing-manual-edge", MODEL_ID, family.output, "manual-output", family.output));
  }
  const timestamp = new Date().toISOString();
  const entity = {
    id: `model-config-controlled-${randomUUID()}`,
    name: `[Model configuration acceptance] ${type} ${scenario}`,
    description: "Isolated browser fixture. No database or provider access.",
    definition, revision: 1, latest_run_status: null,
    source_template_id: null, source_template_revision: null,
    thumbnail_asset_id: null, thumbnail: null, created_at: timestamp, updated_at: timestamp,
    ...(mode === "template" ? { is_active: true, created_by: "controlled-user" } : {})
  };
  return { entity, family, scenario, mode };
}
function outputConfig(type) {
  if (type === "text") return { text: "", title: null, bbox_references: [], upstream_text_override: null };
  return { asset_id: null, title: null,
    ...(type === "image" ? { bbox: null, bbox_asset_id: null } : {}) };
}
export function mediaAsset(id, kind = "image", output = false) {
  const mime = kind === "image" ? "image/png" : kind === "video" ? "video/mp4" : "application/x-subrip";
  return {
    id, project_id: null, task_id: null, type: `${output ? "generated" : "uploaded"}_${kind}`,
    status: "succeeded", mime_type: mime, url: `/api/assets/${id}/content`,
    tool_asset_role: output ? "output" : "input", asset_role: null,
    created_at: "2026-11-23T00:00:00Z", updated_at: "2026-11-23T00:00:00Z",
    metadata: { origin: "aigc", name: `${id}.${kind === "image" ? "png" : kind === "video" ? "mp4" : "srt"}`,
      width: kind === "image" ? 64 : 640, height: kind === "image" ? 32 : 360,
      duration_seconds: 5, subtitle_text: kind === "subtitle" ? SRT : undefined }
  };
}

// This is a mock server response, not evidence of backend materialization.
export function mockSuccess(entity, family, number) {
  const snapshot = structuredClone(entity.definition);
  const runId = `${entity.id}-run-${number}`;
  const assetId = `${entity.id}-result-${number}`;
  const managed = entity.definition.nodes.filter((item) =>
    item.config.generated_by_model_node_id === MODEL_ID &&
    item.config.generated_output_handle === family.output);
  assert(managed.length <= 1);
  let output = managed[0];
  if (!output) {
    output = node(`${entity.id}-managed-output`, family.output, 390, 30, outputConfig(family.output));
    entity.definition.nodes.push(output);
    entity.definition.edges.push(edge(`${entity.id}-managed-edge`, MODEL_ID, family.output, output.id, family.output));
  }
  Object.assign(output.config, {
    generated_by_model_node_id: MODEL_ID, generated_output_handle: family.output,
    generated_from_run_id: runId,
    ...(family.output === "text" ? { text: `Controlled text result ${number}` } : { asset_id: assetId })
  });
  entity.revision += 1;
  const asset = mediaAsset(assetId, family.output, true);
  const result = {
    kind: family.output === "text" ? "text" : "assets", metadata: {},
    naming: null, text: family.output === "text" ? output.config.text : null,
    text_digest: null, assets: family.output === "text" ? [] : [{
      asset_id: assetId, ordinal: 0, mime_type: asset.mime_type,
      download_url: asset.url, available: true, metadata: asset.metadata
    }]
  };
  const timestamp = new Date().toISOString();
  const detail = {
    run: {
      id: runId, pipeline_id: entity.id, run_number: number, pipeline_revision: entity.revision - 1,
      mode: "from_node", start_node_id: MODEL_ID, source_run_id: null, source_node_id: null,
      status: "succeeded", definition_snapshot: snapshot, input_snapshot: {}, error: null,
      cancellation_requested: false, created_at: timestamp, updated_at: timestamp,
      started_at: timestamp, finished_at: timestamp
    },
    nodes: [MODEL_ID, ...snapshot.edges.filter((item) => item.sourceNodeId === MODEL_ID).map((item) => item.targetNodeId)]
      .map((id) => ({
        node_id: id, included_in_plan: true, status: "succeeded", current_task_id: null,
        reused_from_task_id: null, input_hash: "controlled-browser-only",
        result: structuredClone(result), error: null, attempts: []
      }))
  };
  return { detail, asset, output: structuredClone(output) };
}
