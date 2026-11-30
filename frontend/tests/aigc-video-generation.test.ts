import { describe, expect, it } from "vitest";
import {
  isVideoEdgeIncompatible,
  localVideoEntries,
  projectVideoPrompt,
  validateVideoGenerationDefinition,
  videoGenerationModeWarnings,
  videoGenerationPromptLengthWarning,
  videoMediaInventory,
  videoPromptParts,
  videoPromptText,
  videoReferenceInventory
} from "@/lib/aigc/video-generation";
import { getAigcConnectionValidationError } from "@/lib/aigc/connection-validation";
import { serializeAigcEditorDefinition, readAigcRunDefinitionSnapshot } from "@/lib/aigc/editor-store";
import { getAigcProjectionNodeIds } from "@/lib/aigc/run-scope";
import type {
  AigcEdge,
  AigcNode,
  AigcPipelineDefinition,
  AigcVideoGenerationMode,
  VideoPromptPart
} from "@/lib/aigc/types";
import type { SeedanceModel } from "@/lib/seedance";

function videoNode(
  mode: AigcVideoGenerationMode,
  model: SeedanceModel = "doubao-seedance-2-5-260628"
): Extract<AigcNode, { type: "video_generation" }> {
  return {
    id: "video-model",
    type: "video_generation",
    position: { x: 320, y: 0 },
    size: { width: 240, height: 180 },
    config: {
      aspect_ratio: "adaptive",
      duration_seconds: -1,
      generate_audio: true,
      generation_mode: mode,
      model,
      resolution: "720p"
    }
  };
}

function sourceNode(
  id: string,
  type: "text_input" | "image_input" | "video_input" | "audio_input"
): AigcNode {
  const common = {
    id,
    position: { x: 0, y: 0 },
    size: { width: 240, height: 160 }
  };
  if (type === "text_input") {
    return { ...common, type, config: { text: "生成一段广告视频" } };
  }
  return { ...common, type, config: { asset_id: `${id}-asset` } };
}

function definition(
  mode: AigcVideoGenerationMode,
  handles: string[],
  model?: SeedanceModel
): AigcPipelineDefinition {
  const target = videoNode(mode, model);
  const nodes: AigcNode[] = [target];
  const edges: AigcEdge[] = handles.map((handle, index) => {
    const type = handle === "prompt"
      ? "text_input"
      : handle === "reference_videos"
        ? "video_input"
        : handle === "reference_audios"
          ? "audio_input"
          : "image_input";
    const source = sourceNode(`${handle}-${index}`, type);
    nodes.push(source);
    return {
      id: `edge-${index}`,
      sourceNodeId: source.id,
      sourceHandle:
        type === "text_input"
          ? "text"
          : type === "image_input"
            ? "image"
            : type === "video_input"
              ? "video"
              : "audio",
      targetNodeId: target.id,
      targetHandle: handle
    };
  });
  return {
    schemaVersion: 1,
    nodes,
    edges,
    viewport: { x: 0, y: 0, zoom: 1 }
  };
}

describe("AIGC video generation validation", () => {
  it.each([
    ["text_to_video", ["prompt"]],
    ["first_frame", ["first_frame"]],
    ["first_last_frame", ["first_frame", "last_frame"]],
    [
      "multimodal_reference",
      ["reference_images", "reference_videos", "reference_audios"]
    ]
  ] as const)("accepts %s mode inputs", (mode, handles) => {
    expect(
      validateVideoGenerationDefinition(definition(mode, [...handles]))
    ).toEqual([]);
  });

  it("warns about dormant wires, rejects new incompatible wires, and validates active requirements", () => {
    const current = definition("first_frame", ["first_frame"]);
    const switchedNode = videoNode("text_to_video");
    current.nodes = [
      switchedNode,
      ...current.nodes.filter((node) => node.id !== switchedNode.id)
    ];

    expect(isVideoEdgeIncompatible(current.edges[0], current.nodes)).toBe(true);
    expect(videoGenerationModeWarnings(current)[0]).toMatchObject({
      code: "input_not_allowed_for_mode",
      nodeId: "video-model",
      portId: "first_frame"
    });
    const migrated = serializeAigcEditorDefinition(current);
    expect(getAigcConnectionValidationError({
      source: current.edges[0].sourceNodeId, sourceHandle: "image",
      target: switchedNode.id, targetHandle: "first_frame"
    }, migrated.nodes, [])).toBe("input_not_allowed_for_mode");
    expect(validateVideoGenerationDefinition(current)[0]?.code).toBe("required_input_missing");
    switchedNode.config.local_prompt = "Generate";
    expect(validateVideoGenerationDefinition(current)).toEqual([]);
    expect([...getAigcProjectionNodeIds(current, switchedNode.id)]).toEqual([switchedNode.id]);
    expect(current.edges).toHaveLength(1);
  });

  it("uses model-specific reference limits", () => {
    const seedance25 = definition(
      "multimodal_reference",
      Array.from({ length: 30 }, () => "reference_images")
    );
    expect(validateVideoGenerationDefinition(seedance25)).toEqual([]);

    const seedance20 = definition(
      "multimodal_reference",
      Array.from({ length: 10 }, () => "reference_images"),
      "doubao-seedance-2-0-260128"
    );
    expect(validateVideoGenerationDefinition(seedance20)[0]).toMatchObject({
      code: "input_connection_limit_exceeded",
      message: expect.stringContaining("最多连接 9 个素材")
    });
  });

  it("still rejects cycles through a dormant edge", () => {
    const graph = serializeAigcEditorDefinition(definition("text_to_video", ["prompt", "reference_videos"]));
    const [prompt, dormant] = graph.edges;
    expect(getAigcConnectionValidationError({
      source: dormant.targetNodeId, sourceHandle: "video",
      target: dormant.sourceNodeId, targetHandle: "video"
    }, graph.nodes, [prompt, dormant])).toBe("cycle");
  });

  it("allows audio-only input for 2.5 and rejects it for 2.0 models", () => {
    expect(
      validateVideoGenerationDefinition(
        definition("multimodal_reference", ["reference_audios"])
      )
    ).toEqual([]);
    expect(
      validateVideoGenerationDefinition(
        definition(
          "multimodal_reference",
          ["reference_audios"],
          "doubao-seedance-2-0-fast-260128"
        )
      )[0]
    ).toMatchObject({ code: "audio_only_not_supported" });
  });
});

describe("AIGC video reference inventory and draft", () => {
  const ref = (key: string, name: string): VideoPromptPart => ({ type: "reference", key, name });

  it("numbers each port independently in actual wire order and restores covered local references", () => {
    const graph = definition("multimodal_reference", [
      "reference_videos", "reference_images", "reference_videos", "first_frame"
    ]);
    const node = graph.nodes[0] as ReturnType<typeof videoNode>;
    node.config.local_asset_ids = { reference_videos: ["local-video"], reference_audios: ["local-audio"] };
    node.config.local_reference_slots = { reference_videos: ["slot"], reference_audios: ["slot"] };
    const parts = [
      ref("edge:edge-2", "wired"), ref("local:reference_videos:slot", "local video"),
      ref("local:reference_audios:slot", "audio"), ref("edge:edge-3", "frame")
    ];
    const inventory = () => videoReferenceInventory(graph, node);
    expect(inventory().map(({ key, label }) => [key, label])).toEqual([
      ["edge:edge-1", "@图片1"],
      ["edge:edge-0", "@视频1"],
      ["edge:edge-2", "@视频2"],
      ["local:reference_audios:slot", "@音频1"]
    ]);
    expect(projectVideoPrompt(parts, inventory())).toBe("(参考@视频2)local video(参考@音频1)frame");
    graph.edges.reverse();
    expect(projectVideoPrompt(parts, inventory())).toBe("(参考@视频1)local video(参考@音频1)frame");
    graph.edges = graph.edges.filter(({ targetHandle }) => targetHandle !== "reference_videos");
    expect(projectVideoPrompt(parts, inventory())).toBe("wired(参考@视频1)(参考@音频1)frame");
    node.config.generation_mode = "first_frame";
    expect(videoMediaInventory(graph, node)).toMatchObject([{ port: "first_frame", index: null, label: "首帧" }]);
    expect(projectVideoPrompt(parts, inventory())).toBe("wiredlocal videoaudioframe");
    node.config.generation_mode = "multimodal_reference";
    expect(projectVideoPrompt(parts, inventory())).toBe("wired(参考@视频1)(参考@音频1)frame");
  });

  it("keeps duplicate assets distinct through reorder, removal, serialization and snapshots", () => {
    const graph = definition("multimodal_reference", []);
    const node = graph.nodes[0] as ReturnType<typeof videoNode>;
    node.config.local_asset_ids = { reference_images: ["same", "same"] };
    expect(localVideoEntries(["same", "same"])).toEqual([
      { id: "same", slot: "legacy:0:same" }, { id: "same", slot: "legacy:1:same" }
    ]);
    const parts = [ref("local:reference_images:a", "shoe")];
    node.config.local_prompt = videoPromptText(parts);
    node.config.local_prompt_parts = parts;
    node.config.local_reference_slots = { reference_images: ["b", "a"] };
    const saved = serializeAigcEditorDefinition(graph);
    const reloaded = readAigcRunDefinitionSnapshot(saved);
    const snapshot = reloaded.nodes[0] as ReturnType<typeof videoNode>;
    expect(projectVideoPrompt(videoPromptParts(snapshot.config), videoReferenceInventory(reloaded, snapshot)))
      .toBe("(参考@图2)");
    node.config.local_asset_ids = { reference_images: ["same"] };
    node.config.local_reference_slots = { reference_images: ["b"] };
    expect(projectVideoPrompt(parts, videoReferenceInventory(graph, node))).toBe("shoe");
    expect(saved.nodes[0].config).toMatchObject({ local_reference_slots: { reference_images: ["b", "a"] } });
    node.config.local_reference_slots.reference_images = ["b", "b"];
    expect(() => serializeAigcEditorDefinition(graph)).toThrow("invalid video reference slots");
  });

  it("keeps legacy text and accepts a plain-text replacement from older clients", () => {
    const graph = definition("multimodal_reference", ["reference_images"]);
    const node = graph.nodes[0] as ReturnType<typeof videoNode>;
    node.config.local_prompt = "手输 @图片1、(参考@图1) ";
    const inventory = videoReferenceInventory(graph, node);
    expect(projectVideoPrompt(videoPromptParts(node.config), inventory)).toBe(node.config.local_prompt);
    node.config.local_prompt_parts = [ref("edge:edge-0", "old")];
    expect(projectVideoPrompt(videoPromptParts(node.config), inventory)).toBe(node.config.local_prompt);
  });

  it("persists a promoted legacy slot for a maximum-length asset ID", () => {
    const graph = definition("multimodal_reference", []);
    const node = graph.nodes[0] as ReturnType<typeof videoNode>;
    const ids = Array<string>(30).fill("a".repeat(120));
    const slots = localVideoEntries(ids).map(({ slot }) => slot);
    expect(slots[29]).toHaveLength(130);
    node.config.local_asset_ids = { reference_images: ids };
    node.config.local_reference_slots = { reference_images: slots };
    expect(serializeAigcEditorDefinition(graph).nodes[0].config)
      .toMatchObject({ local_reference_slots: { reference_images: slots } });
  });

  it("warns about a compiled prompt that crosses 12000 characters without blocking the draft", () => {
    const graph = definition("multimodal_reference", ["reference_images", "prompt"]);
    const node = graph.nodes[0] as ReturnType<typeof videoNode>;
    const promptEdge = graph.edges.pop()!;
    const prefix = "x".repeat(11999);
    node.config.local_prompt = `${prefix}y`;
    node.config.local_prompt_parts = [{ type: "text", text: prefix }, ref("edge:edge-0", "y")];

    expect(videoGenerationPromptLengthWarning(graph, node)).toContain("12006");
    expect(validateVideoGenerationDefinition(graph)).toEqual([]);
    node.config.local_prompt_parts = undefined;
    expect(videoGenerationPromptLengthWarning(graph, node)).toBeNull();
    node.config.local_prompt_parts = [{ type: "text", text: prefix }, ref("edge:edge-0", "y")];

    graph.edges.push(promptEdge);
    expect(videoGenerationPromptLengthWarning(graph, node)).toBeNull();
    graph.edges.pop();
    node.config.generation_mode = "text_to_video";
    expect(videoGenerationPromptLengthWarning(graph, node)).toBeNull();
  });
});
