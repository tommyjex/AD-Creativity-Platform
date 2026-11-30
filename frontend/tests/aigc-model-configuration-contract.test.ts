import { describe, expect, it } from "vitest";
import { migrateAigcDefinitionV2, migrateAigcRunSnapshotV2 } from "@/lib/aigc/definition-migration";
import { normalizeModelLocalInputs } from "@/lib/aigc/model-local-inputs";
import { AIGC_V2_NODE_REGISTRY } from "@/lib/aigc/node-registry";
import { createAigcEditorStore } from "@/lib/aigc/editor-store";
import { isValidAigcConnection } from "@/lib/aigc/connection-validation";
import { normalizeVideoEnhancementConfig } from "@/lib/aigc/video-enhancement";

function node(type: string, config: Record<string, unknown> = {}, id = "model") {
  return { id, type, config, position: { x: 0, y: 0 }, size: { width: 240, height: 160 } };
}

function definition(...nodes: ReturnType<typeof node>[]) {
  return { schemaVersion: 2, nodes, edges: [] };
}

const managed = (handle: string) => ({
  generated_by_model_node_id: "model",
  generated_output_handle: handle,
  generated_from_run_id: "run"
});

describe("model configuration contracts", () => {
  it.each([
    ["llm", { image: ["a"] }],
    ["text_to_image", { image: ["b", "a", "b"], edit_image: ["a"] }],
    ["image_to_image", { image: ["b", "a"], edit_image: ["a"] }],
    ["video_generation", {
      first_frame: ["a"], last_frame: ["b"], reference_images: ["b", "a"],
      reference_videos: ["v"], reference_audios: ["s"]
    }],
    ["video_enhancement", { video: ["v"] }],
    ["video_face_blur", { video: ["v"] }],
    ["video_subtitle_extraction", { video: ["v"] }]
  ] as const)("roundtrips %s local inputs without mutation", (type, assets) => {
    const config: Record<string, unknown> = { local_asset_ids: assets };
    if (["llm", "text_to_image", "image_to_image", "video_generation"].includes(type)) {
      config.local_prompt = " \nPrompt <bbox> left untouched\n ";
    }
    const source = definition(node(type, config));
    const before = structuredClone(source);
    const migrated = migrateAigcDefinitionV2(source);
    expect(migrated.nodes[0].config).toMatchObject(config);
    expect(migrateAigcRunSnapshotV2(JSON.parse(JSON.stringify(migrated)))).toEqual(migrated);
    expect(source).toEqual(before);
    expect(migrateAigcDefinitionV2(definition(node(type))).nodes[0].config).not.toHaveProperty("local_asset_ids");
  });

  it.each([
    { local_asset_ids: { unknown: ["a"] } },
    { local_asset_ids: { image: "a" } },
    { local_asset_ids: { image: [" "] } },
    { local_asset_ids: { image: [1] } },
    { local_asset_ids: { image: [{ asset_id: "a", url: "signed" }] } },
    { local_asset_ids: { image: ["a", "b"] } },
    { local_asset_ids: null },
    { local_prompt: 1 }
  ])("rejects malformed local input %j", (config) => {
    expect(() => migrateAigcDefinitionV2(definition(node("llm", config)))).toThrow();
  });

  it("trims asset IDs without changing ordering or prompt content", () => {
    expect(normalizeModelLocalInputs({
      local_prompt: "  ",
      local_asset_ids: { image: [" b ", " a ", " b "] }
    }, "image_to_image")).toEqual({
      local_prompt: "  ", local_asset_ids: { image: ["b", "a", "b"] }
    });
    expect(() => normalizeModelLocalInputs({ local_prompt: "" }, "video_face_blur")).toThrow();
  });

  it.each([["llm", "text"], ["video_subtitle_extraction", "subtitle"]])(
    "accepts managed %s output and enforces unique source keys", (type, modality) => {
      const source = definition(node(type), node(modality, managed(modality), "out"));
      const migrated = migrateAigcDefinitionV2(source);
      expect(migrateAigcRunSnapshotV2(migrated)).toEqual(migrated);
      expect(() => migrateAigcDefinitionV2({
        ...source, nodes: [...source.nodes, node(modality, managed(modality), "duplicate")]
      })).toThrow(/keys must be unique/);
      expect(() => migrateAigcDefinitionV2(
        definition(node(type === "llm" ? "video_face_blur" : "llm"), source.nodes[1])
      )).toThrow(/source is invalid/);
    }
  );

  it.each([
    { ...managed("text"), generated_by_parser_node_id: "parser", generated_item_index: 0 },
    { generated_by_model_node_id: "model" },
    { generated_output_handle: "text" },
    { ...managed("text"), generated_from_run_id: " " },
    managed("subtitle")
  ])("rejects partial or conflicting text provenance %j", (config) => {
    expect(() => migrateAigcDefinitionV2(definition(node("llm"), node("text", config, "out")))).toThrow();
  });

  it("registers subtitle assets on both sides and leaves connected local inputs dormant", () => {
    const subtitle = AIGC_V2_NODE_REGISTRY.find((item) => item.type === "subtitle")!;
    expect(subtitle.inputs[0]).toMatchObject({ id: "subtitle", type: "subtitle_asset", required: false });
    expect(subtitle.outputs[0]).toMatchObject({ id: "subtitle", type: "subtitle_asset" });
    const source = {
      ...definition(node("llm", { local_prompt: "local", local_asset_ids: { image: ["a"] } }), node("text", { text: "wired" }, "text")),
      edges: [{ id: "edge", sourceNodeId: "text", sourceHandle: "text", targetNodeId: "model", targetHandle: "prompt" }]
    };
    expect(migrateAigcDefinitionV2(source)).toMatchObject(source);
  });

  it("creates valid subtitle defaults and permits typed multitrack connections", () => {
    const store = createAigcEditorStore();
    store.getState().addNode("subtitle");
    store.getState().addNode("multi_track_edit");
    const nodes = store.getState().definition.nodes;
    expect(nodes[0]).toMatchObject({ type: "subtitle", config: { asset_id: null, title: null } });
    expect(migrateAigcDefinitionV2(store.getState().definition)).toEqual(store.getState().definition);
    expect(isValidAigcConnection({
      source: nodes[0].id, sourceHandle: "subtitle",
      target: nodes[1].id, targetHandle: "subtitles"
    }, nodes, [])).toBe(true);
    expect(isValidAigcConnection({
      source: nodes[0].id, sourceHandle: "subtitle",
      target: nodes[1].id, targetHandle: "videos"
    }, nodes, [])).toBe(false);
  });

  it("retains video enhancement references through editor normalization and updates", () => {
    const config = normalizeVideoEnhancementConfig({ local_asset_ids: { video: ["v"] } });
    const store = createAigcEditorStore();
    store.getState().addNode("video_enhancement");
    const id = store.getState().definition.nodes[0].id;
    store.getState().updateNodeConfig(id, config);
    expect(store.getState().definition.nodes[0].config).toMatchObject({ local_asset_ids: { video: ["v"] } });
    expect(normalizeVideoEnhancementConfig({ ...config, tool_version: "professional" })).toMatchObject({
      local_asset_ids: { video: ["v"] }
    });
  });
});
