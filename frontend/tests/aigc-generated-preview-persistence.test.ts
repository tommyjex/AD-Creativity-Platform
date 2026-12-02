import { describe, expect, it } from "vitest";
import { projectAigcModalityRunResult } from "@/lib/aigc/result-projection";
import { createAigcRunProjection, selectAigcProjectionRunIds } from "@/lib/aigc/run-scope";
import { AIGC_DEFAULT_MODEL3D_CONFIG } from "@/lib/aigc/model3d-generation-contract";
import type {
  AigcPipelineDefinitionV2,
  AigcPipelineRunDetail,
  AigcPipelineRunStatus,
  AigcV2Node
} from "@/lib/aigc/types";

function fixture(modality: "image" | "video" | "audio" | "text" | "subtitle" | "model3d") {
  const base = { position: { x: 0, y: 0 }, size: { width: 240, height: 180 } };
  const producer: AigcV2Node = modality === "image" ? {
    ...base, id: "producer", type: "text_to_image",
    config: { model: "doubao-seedream-5-0-pro-260628", aspect_ratio: "1:1", size: "2K", format: "png" }
  } : modality === "video" ? {
    ...base, id: "producer", type: "video_generation",
    config: { model: "doubao-seedance-2-5-260628", generation_mode: "text_to_video", resolution: "1080p",
      aspect_ratio: "16:9", duration_seconds: 5, generate_audio: true }
  } : modality === "audio" ? {
    ...base, id: "producer", type: "audio_generation",
    config: { model: "seed-audio-1.0", format: "mp3", sample_rate: 44100, speech_rate: 0, loudness_rate: 0, pitch_rate: 0 }
  } : modality === "text" ? {
    ...base, id: "producer", type: "llm",
    config: { model: "doubao-seed-evolving", system_prompt: "", temperature: 0.7 }
  } : modality === "model3d" ? {
    ...base, id: "producer", type: "model3d_generation", config: AIGC_DEFAULT_MODEL3D_CONFIG
  } : {
    ...base, id: "producer", type: "video_subtitle_extraction",
    config: { mode: "Subtitle", local_asset_ids: { video: ["input-video"] } }
  };
  const generated = {
    ...base, id: "generated", type: modality,
    config: {
      ...(modality === "text" ? { text: "saved text", bbox_references: [] } : { asset_id: "saved-asset" }),
      ...(modality === "image" ? { bbox: null, bbox_asset_id: null } : {}),
      title: null, generated_by_model_node_id: producer.id,
      generated_output_handle: modality, generated_from_run_id: "origin"
    }
  } as AigcV2Node;
  const laterModel: AigcV2Node = {
    ...base, id: "later-model", type: "text_to_image",
    config: { model: "doubao-seedream-5-0-pro-260628", aspect_ratio: "1:1", size: "2K", format: "png" }
  };
  const snapshot: AigcPipelineDefinitionV2 = {
    schemaVersion: 2, nodes: [producer, laterModel], edges: [],
    viewport: { x: 0, y: 0, zoom: 1 }
  };
  const current: AigcPipelineDefinitionV2 = {
    ...snapshot, nodes: [producer, generated, laterModel],
    edges: [{ id: "generated-edge", sourceNodeId: producer.id, sourceHandle: modality,
      targetNodeId: generated.id, targetHandle: modality }]
  };
  const origin: AigcPipelineRunDetail = {
    run: {
      id: "origin", pipeline_id: "pipeline", run_number: 1, pipeline_revision: 1,
      mode: "from_node", start_node_id: producer.id, source_run_id: null, source_node_id: null,
      status: "succeeded", definition_snapshot: snapshot, input_snapshot: {}, error: null,
      cancellation_requested: false, created_at: "", updated_at: "", started_at: null, finished_at: null
    },
    nodes: [{
      node_id: producer.id, included_in_plan: true, status: "succeeded",
      current_task_id: null, reused_from_task_id: null, input_hash: null, attempts: [],
      result: {
        kind: modality === "text" ? "text" : "assets", text: modality === "text" ? "generated text" : null,
        text_digest: null, assets: modality === "text" ? [] : [{
          asset_id: "saved-asset", ordinal: 0, available: true, download_url: "/api/assets/saved-asset/content",
          metadata: modality === "model3d" ? { asset_type: "generated_model3d", model_format: "obj" } : {},
          mime_type: modality === "model3d" ? "application/zip" : modality === "subtitle" ? "application/x-subrip" : modality === "audio" ? "audio/mpeg" : `${modality}/${modality === "image" ? "png" : "mp4"}`
        }]
      }
    }]
  };
  const later: AigcPipelineRunDetail = {
    run: { ...origin.run, id: "later", run_number: 2, status: "running",
      start_node_id: laterModel.id, definition_snapshot: current },
    nodes: []
  };
  return { current, origin, later };
}

describe.each(["image", "video", "audio", "text", "subtitle", "model3d"] as const)(
  "previous generated %s preview",
  (modality) => {
    it.each(["queued", "running", "succeeded", "failed", "canceled"] as const)(
      "keeps its provenance and content when an unrelated %s Run is selected",
      (status: AigcPipelineRunStatus) => {
        const { current, origin, later } = fixture(modality);
        later.run.status = status;
        const runs = [later.run, origin.run];
        const details = new Map([[origin.run.id, origin], [later.run.id, later]]);
        expect(selectAigcProjectionRunIds(current, runs, later.run.id)).toContain(origin.run.id);
        const display = createAigcRunProjection(current, runs, details, later.run.id).displayRunForNode("generated");
        expect(display?.run.id).toBe(origin.run.id);
        expect(projectAigcModalityRunResult(display!, "generated", current)).toMatchObject({
          available: true,
          ...(modality === "text" ? { text: "generated text" } : { asset: { asset_id: "saved-asset" } })
        });
      }
    );

    it("keeps the preview while the selected sibling Run detail is loading", () => {
      const { current, origin, later } = fixture(modality);
      const display = createAigcRunProjection(
        current, [later.run, origin.run], new Map([[origin.run.id, origin]]), later.run.id
      ).displayRunForNode("generated");
      expect(display?.run.id).toBe(origin.run.id);
    });

    it("still hides future output when selecting its own producer's earlier history", () => {
      const { current, origin } = fixture(modality);
      const history: AigcPipelineRunDetail = {
        ...origin, run: { ...origin.run, id: "history", run_number: 0 }
      };
      const display = createAigcRunProjection(
        current, [origin.run, history.run], new Map([[origin.run.id, origin], [history.run.id, history]]), history.run.id
      ).displayRunForNode("generated");
      expect(display).toBeNull();
    });
  }
);
