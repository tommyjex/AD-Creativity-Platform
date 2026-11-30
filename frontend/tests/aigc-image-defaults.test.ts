import { describe, expect, it } from "vitest";
import {
  createAigcEditorStore,
  serializeAigcEditorDefinition
} from "@/lib/aigc/editor-store";
import {
  normalizeAigcImageGenerationConfig,
  normalizeAigcImageGenerationDraftConfig
} from "@/lib/aigc/image-generation-contract";
import {
  migrateAigcDefinitionV2,
  migrateAigcRunSnapshotV2
} from "@/lib/aigc/definition-migration";
import { AIGC_DEFAULT_IMAGE_MODEL } from "@/lib/aigc/node-registry";
import {
  SEEDREAM_55_MODEL,
  SEEDREAM_FLASH_MODEL,
  SEEDREAM_PRO_MODEL
} from "@/lib/aigc/seedream-models";

const newImageConfig = {
  model: SEEDREAM_55_MODEL,
  operation: "image_to_image",
  auto_route: true,
  generation_mode: "basic",
  aspect_ratio: "1:1",
  size: "2K",
  format: "png"
};

describe("image creation defaults versus historical compatibility", () => {
  it.each(["image_to_image", "text_to_image"] as const)(
    "creates 5.5 basic generation with automatic routing through %s",
    (type) => {
      const store = createAigcEditorStore();
      store.getState().addNode(type, { x: 500, y: 300 });
      const node = store.getState().definition.nodes[0]!;
      expect(AIGC_DEFAULT_IMAGE_MODEL).toBe(SEEDREAM_55_MODEL);
      expect(node.type).toBe("image_to_image");
      expect(node.config).toEqual(newImageConfig);
      const saved = serializeAigcEditorDefinition(store.getState().definition);
      store.getState().initialize({
        definition: saved, entityId: "saved", name: "Saved",
        description: "", mode: "pipeline", revision: 1
      });
      expect(store.getState().definition).toEqual(saved);
      expect(store.getState().dirty).toBe(false);
      expect(store.getState().definition.nodes[0]).toEqual(node);
    }
  );

  for (const version of [1, 2]) {
    for (const type of ["text_to_image", "image_to_image"] as const) {
      it.each([undefined, SEEDREAM_PRO_MODEL, SEEDREAM_FLASH_MODEL, SEEDREAM_55_MODEL])(
        `preserves v${version} ${type} historical model %s in pipelines, templates and snapshots`,
        (model) => {
          const source = {
            schemaVersion: version,
            nodes: [{
              id: "saved-image", type, position: { x: 20, y: 40 },
              size: { width: 320, height: 240 },
              config: {
                ...(model === undefined ? {} : { model }),
                aspect_ratio: "16:9", size: "2K", format: "jpeg"
              }
            }],
            edges: [],
            viewport: { x: 10, y: 20, zoom: 0.8 }
          };
          const original = structuredClone(source);
          const migrated = migrateAigcDefinitionV2(source);
          expect(migrated.nodes[0]!.config).toEqual({
            model: model ?? SEEDREAM_PRO_MODEL,
            operation: type,
            generation_mode: "basic",
            aspect_ratio: "16:9", size: "2K", format: "jpeg"
          });
          expect(migrateAigcRunSnapshotV2(source)).toEqual(migrated);
          for (const mode of ["pipeline", "template"] as const) {
            const initial = {
              definition: migrated, mode, entityId: mode, name: mode,
              description: "", revision: 1
            };
            const store = createAigcEditorStore(initial);
            const saved = serializeAigcEditorDefinition(store.getState().definition);
            expect(saved).toEqual(migrated);
            store.getState().initialize({ ...initial, definition: saved, revision: 2 });
            expect(serializeAigcEditorDefinition(store.getState().definition)).toEqual(saved);
            expect(store.getState().dirty).toBe(false);
            store.getState().addNode("image_to_image");
            expect(store.getState().definition.nodes[0]!.config).toEqual(saved.nodes[0]!.config);
            expect(store.getState().definition.nodes[1]!.config).toEqual(newImageConfig);
          }
          expect(source).toEqual(original);
        }
      );
    }
  }

  it.each(["text_to_image", "image_to_image"] as const)(
    "keeps omitted %s model at 5Pro in strict and draft contracts",
    (type) => {
      expect(normalizeAigcImageGenerationConfig({}, type).model).toBe(SEEDREAM_PRO_MODEL);
      expect(normalizeAigcImageGenerationDraftConfig({}, type).model).toBe(SEEDREAM_PRO_MODEL);
    }
  );

  it.each([
    { operation: "image_edit", generation_mode: "basic" },
    { operation: "layer_decomposition", generation_mode: "basic" },
    { operation: "image_edit", generation_mode: "rgba" },
    { operation: "layer_decomposition", generation_mode: "rgba" }
  ] as const)(
    "switches new 5.5 $generation_mode generation to compatible $operation without dropping graph data",
    ({ operation, generation_mode }) => {
      const store = createAigcEditorStore();
      store.getState().addNode("text");
      const prompt = store.getState().definition.nodes[0]!;
      if (prompt.type !== "text") throw new Error("unexpected node");
      store.getState().updateNodeConfig(prompt.id, {
        ...prompt.config, text: "Keep this prompt"
      });
      store.getState().addNode("image_to_image");
      const image = store.getState().definition.nodes[1]!;
      if (image.type !== "image_to_image") throw new Error("unexpected node");
      expect(store.getState().connect({
        id: "prompt-edge", sourceNodeId: prompt.id, sourceHandle: "text",
        targetNodeId: image.id, targetHandle: "prompt"
      })).toBe(true);
      store.getState().updateNodeConfig(image.id, {
        ...image.config, generation_mode
      });
      const before = structuredClone(store.getState().definition);
      const previousImage = before.nodes[1]!;
      if (previousImage.type !== "image_to_image") throw new Error("unexpected node");
      store.getState().updateNodeConfig(image.id, { ...previousImage.config, operation });
      const after = store.getState().definition;
      expect(after.edges).toEqual(before.edges);
      expect(after.nodes[0]).toEqual(before.nodes[0]);
      expect(after.nodes[1]).toMatchObject({
        id: image.id, position: image.position, size: image.size,
        config: {
          model: operation === "layer_decomposition" ? SEEDREAM_55_MODEL : SEEDREAM_PRO_MODEL,
          operation, generation_mode: "basic",
          size: operation === "layer_decomposition" ? "auto" : "2K"
        }
      });
      expect(before.nodes[1]!.config).toMatchObject({
        model: SEEDREAM_55_MODEL, generation_mode
      });
      store.getState().undo();
      expect(store.getState().definition).toEqual(before);
      store.getState().redo();
      expect(store.getState().definition).toEqual(after);
      expect(migrateAigcDefinitionV2(after)).toEqual(after);
    }
  );
});
