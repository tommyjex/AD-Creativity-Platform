import { describe, expect, it } from "vitest";
import { AIGC_DEFAULT_VIDEO_CONFIG } from "@/lib/aigc/node-registry";
import { SEEDREAM_PRO_MODEL } from "@/lib/aigc/seedream-models";
import {
  isSeedreamImageOutputActive, validateLayerDecompositionAssets,
  validateSeedreamImageDefinition
} from "@/lib/aigc/seedream-image";
import {
  validateVideoGenerationAssets, validateVideoGenerationDefinition,
  seedancePromptLengthWarning
} from "@/lib/aigc/video-generation";
import { validateVideoFaceBlurDefinition } from "@/lib/aigc/video-face-blur";
import { effectiveValidationInput } from "@/lib/aigc/validation-inputs";
import type { AigcEdge, AigcPipelineDefinitionV2, AigcV2Node } from "@/lib/aigc/types";
import type { Asset } from "@/lib/api-types";

const box = { position: { x: 0, y: 0 }, size: { width: 320, height: 240 } };
function image(operation: "text_to_image" | "image_to_image" | "image_edit" | "layer_decomposition"): AigcV2Node {
  return { ...box, id: "model", type: "image_to_image", config: {
    model: SEEDREAM_PRO_MODEL, operation, size: operation === "layer_decomposition" ? "auto" : "2K",
    aspect_ratio: "1:1", format: "png", local_prompt: "Local input"
  } };
}
function video(mode: "text_to_video" | "first_frame" | "first_last_frame" | "multimodal_reference"): AigcV2Node {
  return { ...box, id: "model", type: "video_generation",
    config: { ...AIGC_DEFAULT_VIDEO_CONFIG, generation_mode: mode, local_prompt: "Local input" } };
}
function graph(node: AigcV2Node, sources: AigcV2Node[] = [], edges: AigcEdge[] = []): AigcPipelineDefinitionV2 {
  return { schemaVersion: 2, nodes: [node, ...sources], edges, viewport: { x: 0, y: 0, zoom: 1 } };
}
function wire(port: string, kind: "text" | "image" | "video" | "audio", id = "source"): AigcEdge {
  return { id: `${id}-${port}`, sourceNodeId: id, sourceHandle: kind, targetNodeId: "model", targetHandle: port };
}
function source(kind: "text" | "image" | "video" | "audio", id = "source"): AigcV2Node {
  return { ...box, id, type: kind, config: kind === "text" ? { text: "Wired input" } : { asset_id: id } } as AigcV2Node;
}
function asset(id: string, kind: "image" | "video" | "audio", duration = 5): Asset {
  return { id, project_id: null, type: `uploaded_${kind}`, category: null,
    status: "succeeded", stage: null, url: `/assets/${id}`, object_key: id,
    mime_type: kind === "image" ? "image/png" : kind === "video" ? "video/mp4" : "audio/mpeg",
    size_bytes: 1024, source_task_id: null,
    metadata: { inspection_version: 1, duration_seconds: duration, width: 1024, height: 1024 },
    created_at: "2026-11-23T00:00:00Z", updated_at: "2026-11-23T00:00:00Z" };
}

describe("Task7 effective model preflight inputs", () => {
  it.each(["text_to_image", "image_to_image", "image_edit", "layer_decomposition"] as const)(
    "accepts standalone image operation %s", (operation) => {
      const node = image(operation);
      if (node.type !== "image_to_image") throw new Error("image fixture");
      node.config.local_asset_ids = operation === "image_edit"
        ? { edit_image: ["edit"] } : operation === "text_to_image" ? {} : { image: ["reference"] };
      const definition = graph(node);
      expect(validateSeedreamImageDefinition(definition)).toEqual([]);
      if (operation === "image_edit") {
        expect(isSeedreamImageOutputActive(node, "image", [])).toBe(true);
        expect(isSeedreamImageOutputActive(node, "edited_layer", [])).toBe(false);
        definition.nodes.push(source("image", "output"));
        definition.edges.push({ id: "output", sourceNodeId: node.id, sourceHandle: "image",
          targetNodeId: "output", targetHandle: "image" });
        expect(validateSeedreamImageDefinition(definition)).toEqual([]);
      }
    }
  );

  it.each(["text_to_video", "first_frame", "first_last_frame", "multimodal_reference"] as const)(
    "accepts standalone video mode %s", (mode) => {
      const node = video(mode);
      if (node.type !== "video_generation") throw new Error("video fixture");
      node.config.local_asset_ids = mode === "first_frame" ? { first_frame: ["first"] }
        : mode === "first_last_frame" ? { first_frame: ["first"], last_frame: ["last"] }
        : mode === "multimodal_reference" ? {
          reference_images: ["second", "first"], reference_videos: ["video"], reference_audios: ["audio"]
        } : {};
      expect(validateVideoGenerationDefinition(graph(node))).toEqual([]);
      expect(validateVideoGenerationAssets(graph(node), node.id, [
        asset("first", "image"), asset("second", "image"), asset("video", "video"), asset("audio", "audio")
      ])).toEqual([]);
    }
  );

  it.each([
    ["image", "image"], ["edit_image", "image"], ["prompt", "text"],
    ["first_frame", "image"], ["last_frame", "image"],
    ["reference_images", "image"], ["reference_videos", "video"], ["reference_audios", "audio"]
  ] as const)("valid %s wire exclusively overrides dormant local values", (port, kind) => {
    const node = port === "image" || port === "edit_image"
      ? image(port === "image" ? "image_to_image" : "image_edit")
      : video(port === "first_frame" ? "first_frame" : port === "last_frame" ? "first_last_frame" : "multimodal_reference");
    Object.assign(node.config, { local_prompt: "Dormant", local_asset_ids: {
      [port]: ["unused-2", "unused-1"]
    } });
    const definition = graph(node, [source(kind)], [wire(port, kind)]);
    expect(effectiveValidationInput(definition, node, port)).toEqual({
      wired: true, count: 1, assetIds: kind === "text" ? [] : ["source"]
    });
  });

  it.each(["missing-source", "wrong-type", "missing-handle"] as const)(
    "falls back to ordered local assets for %s edges", (scenario) => {
      const node = video("multimodal_reference");
      Object.assign(node.config, { local_asset_ids: { reference_videos: ["second", "first"] } });
      const edge = wire("reference_videos", "video");
      if (scenario === "missing-handle") edge.sourceHandle = "absent";
      const definition = graph(node, scenario === "missing-source" ? [] : [
        source(scenario === "wrong-type" ? "image" : "video")
      ], [edge]);
      expect(effectiveValidationInput(definition, node, "reference_videos")).toEqual({
        wired: false, count: 2, assetIds: ["second", "first"]
      });
      expect(validateVideoGenerationDefinition(definition)).toEqual([]);
    }
  );

  it("ignores inactive local ports without erasing them", () => {
    const node = video("text_to_video");
    Object.assign(node.config, { local_asset_ids: { reference_videos: Array(20).fill("dormant") } });
    const definition = graph(node);
    const before = structuredClone(definition);
    expect(validateVideoGenerationDefinition(definition)).toEqual([]);
    expect(validateVideoGenerationAssets(definition, node.id, [asset("dormant", "video", 100)])).toEqual([]);
    expect(definition).toEqual(before);
  });

  it("enforces existing model-specific limits on effective local references", () => {
    const node = video("multimodal_reference");
    if (node.type !== "video_generation") throw new Error("video fixture");
    node.config.model = "doubao-seedance-2-0-260128";
    node.config.local_asset_ids = { reference_images: Array(10).fill("local") };
    expect(validateVideoGenerationDefinition(graph(node))[0]?.code).toBe("input_connection_limit_exceeded");
    const definition = graph(node, [source("image")], [wire("reference_images", "image")]);
    expect(validateVideoGenerationDefinition(definition)).toEqual([]);
  });

  it("retains local audio-only and edit/extend video requirements", () => {
    const node = video("multimodal_reference");
    if (node.type !== "video_generation") throw new Error("video fixture");
    node.config.model = "doubao-seedance-2-0-260128";
    node.config.local_asset_ids = { reference_audios: ["audio"] };
    expect(validateVideoGenerationDefinition(graph(node))[0]?.code).toBe("audio_only_not_supported");
    node.config.local_asset_ids.reference_images = ["image"];
    node.config.task_type = "edit";
    expect(validateVideoGenerationDefinition(graph(node))[0]?.code).toBe("reference_video_required");
    node.config.local_asset_ids.reference_videos = ["video"];
    expect(validateVideoGenerationDefinition(graph(node))).toEqual([]);
  });

  it("applies existing inspected duration checks only to effective assets", () => {
    const node = video("multimodal_reference");
    Object.assign(node.config, { local_asset_ids: { reference_videos: ["bad"] } });
    expect(validateVideoGenerationAssets(graph(node), node.id, [asset("bad", "video", 100)])[0]?.code)
      .toBe("invalid_media_input");
    const definition = graph(node, [source("video")], [wire("reference_videos", "video")]);
    expect(validateVideoGenerationAssets(definition, node.id, [
      asset("bad", "video", 100), asset("source", "video")
    ])).toEqual([]);
  });

  it("applies existing decomposition checks to local assets with wired precedence", () => {
    const node = image("layer_decomposition");
    Object.assign(node.config, { local_asset_ids: { image: ["bad"] } });
    const bad = { ...asset("bad", "image"), mime_type: "image/webp" };
    expect(validateLayerDecompositionAssets(graph(node), node.id, [bad])[0]?.code).toBe("invalid_media_input");
    expect(validateLayerDecompositionAssets(
      graph(node, [source("image")], [wire("image", "image")]), node.id, [bad, asset("source", "image")]
    )).toEqual([]);
  });

  it("lets a wired edit layer select its output despite a retained local edit image", () => {
    const node = image("image_edit");
    if (node.type !== "image_to_image") throw new Error("image fixture");
    node.config.local_asset_ids = { edit_image: ["dormant"] };
    const layer: AigcV2Node = { ...box, id: "source", type: "layer_canvas", config: {
      source_layer_set: null, transform_patches: [], selected_layer_id: "layer"
    } };
    const edge = { ...wire("edit_layer", "image"), sourceHandle: "selected_layer" };
    const definition = graph(node, [layer], [edge]);
    expect(validateSeedreamImageDefinition(definition)).toEqual([]);
    expect(isSeedreamImageOutputActive(node, "edited_layer", definition.edges)).toBe(true);
    expect(isSeedreamImageOutputActive(node, "image", definition.edges)).toBe(false);
    expect(node.config.local_asset_ids.edit_image).toEqual(["dormant"]);
  });

  it("does not require provider results or add prompt-content hard validation", () => {
    const node = video("text_to_video");
    Object.assign(node.config, { local_prompt: "a".repeat(20_000) });
    const upstream: AigcV2Node = { ...box, id: "source", type: "llm",
      config: { model: "doubao-seed-evolving", system_prompt: "", temperature: 0.7 } };
    const definition = graph(node, [upstream], [wire("prompt", "text")]);
    expect(effectiveValidationInput(definition, node, "prompt")).toMatchObject({ wired: true, count: 1 });
    expect(validateVideoGenerationDefinition(definition)).toEqual([]);
    expect(seedancePromptLengthWarning("word ".repeat(1001))).not.toBeNull();
    expect(validateVideoGenerationDefinition(graph(node))).toEqual([]);
  });

  it("retains the historical wired bbox prompt and image pair", () => {
    const node = image("image_to_image");
    Object.assign(node.config, { local_asset_ids: { image: ["dormant"] } });
    const prompt = source("text", "prompt");
    if (prompt.type !== "text") throw new Error("text fixture");
    prompt.config.bbox_references = [{ source_node_id: "reference", instruction: "Edit selected area" }];
    const definition = graph(node, [prompt, source("image", "reference")], [
      wire("prompt", "text", "prompt"), wire("image", "image", "reference")
    ]);
    const before = structuredClone(definition);
    expect(effectiveValidationInput(definition, node, "prompt")).toMatchObject({ wired: true, count: 1 });
    expect(effectiveValidationInput(definition, node, "image").assetIds).toEqual(["reference"]);
    expect(validateSeedreamImageDefinition(definition)).toEqual([]);
    expect(definition).toEqual(before);
  });

  it("keeps face blur parameter checks independent from local video inputs", () => {
    const node: AigcV2Node = { ...box, id: "model", type: "video_face_blur",
      config: { mask_mode: "mosaic", mask_strength: "medium", local_asset_ids: { video: ["clip"] } } };
    expect(validateVideoFaceBlurDefinition(graph(node))).toEqual([]);
    expect(effectiveValidationInput(graph(node), node, "video")).toMatchObject({ assetIds: ["clip"], count: 1 });
  });

  it("rejects empty local prompts and missing required local frame inputs", () => {
    const node = video("text_to_video");
    Object.assign(node.config, { local_prompt: "  " });
    expect(validateVideoGenerationDefinition(graph(node))[0]?.code).toBe("required_input_missing");
    expect(validateVideoGenerationDefinition(graph(video("first_frame")))[0]?.code).toBe("required_input_missing");
    expect(validateSeedreamImageDefinition(graph(image("image_to_image")))[0]?.code).toBe("required_input_missing");
  });
});
