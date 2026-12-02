import { describe, expect, it } from "vitest";
import {
  AIGC_DEFAULT_MODEL3D_CONFIG, MODEL3D_ASSET_FORMATS, SEED3D_FILE_FORMATS, SEED3D_GEOMETRY_QUALITIES,
  effectiveModel3DReferenceSources, isModel3DAsset, model3DReferenceError,
  model3DReferenceRole, normalizeModel3DGenerationConfig
} from "@/lib/aigc/model3d-generation-contract";
import { createAigcEditorStore, mergeAigcServerRevision, serializeAigcEditorDefinition } from "@/lib/aigc/editor-store";
import { getAigcModel3DDownload } from "@/lib/aigc/download";
import { isSelectableMediaAsset } from "@/lib/aigc/media-assets";
import type { Asset } from "@/lib/api-types";
import { AIGC_MODEL_OUTPUT_MATERIALIZATION, type AigcEdge, type AigcPipelineDefinitionV2, type AigcV2Node } from "@/lib/aigc/types";

const base = { position: { x: 0, y: 0 }, size: { width: 240, height: 180 } };
function model(): Extract<AigcV2Node, { type: "model3d_generation" }> {
  return { ...base, id: "model", type: "model3d_generation", config: structuredClone(AIGC_DEFAULT_MODEL3D_CONFIG) };
}
function definition(nodes: AigcV2Node[], edges: AigcEdge[] = []): AigcPipelineDefinitionV2 {
  return { schemaVersion: 2, nodes, edges, viewport: { x: 0, y: 0, zoom: 1 } };
}
describe("Seed3D corrected frontend contract", () => {
  it("uses five geometry qualities and six textured generation formats, with seven stored formats", () => {
    expect(normalizeModel3DGenerationConfig({})).toEqual(AIGC_DEFAULT_MODEL3D_CONFIG);
    expect(SEED3D_FILE_FORMATS).not.toContain("stl");
    expect(MODEL3D_ASSET_FORMATS).toContain("stl");
    for (const geometry_quality of SEED3D_GEOMETRY_QUALITIES) {
      for (const file_format of SEED3D_FILE_FORMATS) {
        expect(normalizeModel3DGenerationConfig({ geometry_quality, file_format, texture_resolution: "8K" }))
          .toMatchObject({ geometry_quality, file_format, texture_resolution: "8K" });
      }
    }
    for (const invalid of [{ subdivision_level: "high" }, { file_format: "stl" }, { local_prompt: "" }, { model: "seed3d-2" }]) {
      expect(() => normalizeModel3DGenerationConfig(invalid)).toThrow();
    }
    const store = createAigcEditorStore();
    store.getState().addNode("model3d_generation");
    store.getState().addNode("model3d");
    expect(store.getState().definition.nodes[0].config).toEqual(AIGC_DEFAULT_MODEL3D_CONFIG);
    expect(AIGC_MODEL_OUTPUT_MATERIALIZATION.model3d_generation).toEqual({ nodeType: "model3d", outputHandle: "model3d" });
  });

  it("persists empty, excess and unassigned drafts; only single missing roles default to front", () => {
    for (const count of [0, 1, 6, 7]) {
      const node = model();
      node.config.local_asset_ids = { reference_images: Array.from({ length: count }, (_, i) => `image-${i}`) };
      const refs = effectiveModel3DReferenceSources(node, []);
      expect(serializeAigcEditorDefinition(definition([node])).nodes[0].config).toMatchObject(node.config);
      expect(model3DReferenceError(node.config, refs) === null).toBe(count === 1);
      if (count) expect(model3DReferenceRole(node.config, refs[0], count)).toBe(count === 1 ? "front_view" : undefined);
    }
  });

  it("binds roles to stable identities through reorder and upstream takeover without fallback", () => {
    const node = model();
    node.config.local_asset_ids = { reference_images: ["a", "b"] };
    node.config.reference_image_roles = { "local:a": "front_view", "local:b": "back_view", "edge:e1": "left_view", "edge:e2": "front_view" };
    node.config.reference_image_order = ["e2", "e1"];
    const edges = ["e1", "e2"].map((id) => ({
      id, sourceNodeId: id, sourceHandle: "image", targetNodeId: node.id, targetHandle: "reference_images"
    }));
    const sources = effectiveModel3DReferenceSources(node, edges);
    expect(sources.map((source) => source.source_type === "edge" && source.edge.id)).toEqual(["e2", "e1"]);
    expect(sources.map((source) => model3DReferenceRole(node.config, source, 2))).toEqual(["front_view", "left_view"]);
    expect(model3DReferenceError(node.config, sources)).toBeNull();
    node.config.local_asset_ids.reference_images!.reverse();
    const local = effectiveModel3DReferenceSources(node, []);
    expect(local.map((source) => model3DReferenceRole(node.config, source, 2))).toEqual(["back_view", "front_view"]);
    node.config.reference_image_roles["local:b"] = "front_view";
    expect(model3DReferenceError(node.config, local)).toMatch(/最多使用一张/);
  });

  it("identifies ZIP by category and preserves actual download format including existing STL", () => {
    expect(isModel3DAsset({ type: "generated_model3d" })).toBe(true);
    expect(isModel3DAsset({ metadata: { asset_type: "generated_model3d" } })).toBe(true);
    expect(isModel3DAsset({ metadata: { model_format: "obj" } })).toBe(false);
    for (const kind of ["image", "video", "audio"] as const) {
      expect(isSelectableMediaAsset({ type: "generated_model3d", status: "succeeded", mime_type: `${kind}/invalid`, metadata: {} } as Asset, kind)).toBe(false);
    }
    const asset = { asset_id: "asset", available: true, ordinal: 0, download_url: "/api/assets/asset/content?content_version=v1",
      mime_type: "application/zip", metadata: { asset_type: "generated_model3d", model_format: "obj", storage_format: "zip" } };
    expect(getAigcModel3DDownload(asset, "模型.obj")?.filename).toBe("模型.zip");
    expect(getAigcModel3DDownload({ ...asset, mime_type: "model/stl", metadata: { storage_format: "stl" } }, "模型")?.filename).toBe("模型.stl");
    for (const format of MODEL3D_ASSET_FORMATS) {
      expect(getAigcModel3DDownload({ ...asset, metadata: { storage_format: format } }, "模型")?.filename).toBe(`模型.${format}`);
    }
  });

  it("merges materialized outputs, detaches their provenance and clears template asset identities", () => {
    const producer = model();
    const output: Extract<AigcV2Node, { type: "model3d" }> = { ...base, id: "out", type: "model3d", config: {
      title: null, asset_id: "zip", generated_by_model_node_id: "model", generated_output_handle: "model3d", generated_from_run_id: "run"
    } };
    const edge: AigcEdge = { id: "out-edge", sourceNodeId: "model", sourceHandle: "model3d", targetNodeId: "out", targetHandle: "model3d" };
    const snapshot = { definition: definition([producer]), name: "", description: "" };
    const remote = { ...snapshot, definition: definition([producer, output], [edge]) };
    const merged = mergeAigcServerRevision(snapshot, snapshot, remote);
    expect(merged.definition.nodes).toHaveLength(2);
    const store = createAigcEditorStore({ ...merged, entityId: "pipeline", mode: "pipeline", revision: 1 });
    store.getState().removeEdge(edge.id);
    expect(store.getState().definition.nodes[1].config).toMatchObject({ asset_id: "zip", generated_by_model_node_id: null });
    const deletion = createAigcEditorStore({ ...remote, entityId: "pipeline", mode: "pipeline", revision: 1 });
    deletion.getState().removeNode(producer.id);
    expect(serializeAigcEditorDefinition(deletion.getState().definition).nodes[0].config)
      .toEqual({ asset_id: "zip", title: null });
    producer.config.local_asset_ids = { reference_images: ["private"] };
    producer.config.reference_image_roles = { "local:private": "front_view" };
    const template = serializeAigcEditorDefinition(remote.definition, "template");
    expect(template.nodes[0].config).not.toHaveProperty("local_asset_ids");
    expect(template.nodes[0].config).toHaveProperty("reference_image_roles", {});
    expect(template.nodes[1].config).toEqual({ title: null, asset_id: null });
    expect(remote.definition.nodes[1].config).toHaveProperty("asset_id", "zip");
  });
});
