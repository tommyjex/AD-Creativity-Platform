import { describe, expect, it, vi } from "vitest";
import { AutosaveCoordinator } from "@/lib/aigc/autosave-coordinator";
import {
  normalizeAigcImageGenerationConfig
} from "@/lib/aigc/image-generation-contract";
import {
  SEEDREAM_55_MODEL,
  SEEDREAM_DEFAULT_MODEL,
  SEEDREAM_LEGACY_DEFAULT_MODEL,
  SEEDREAM_NEW_NODE_DEFAULT_MODEL,
  SEEDREAM_MODELS,
  seedreamModelOptions,
  seedreamModelSupportsGenerationMode
} from "@/lib/aigc/seedream-models";
import {
  migrateAigcDefinitionV2,
  migrateAigcRunSnapshotV2
} from "@/lib/aigc/definition-migration";
import {
  createAigcEditorStore,
  serializeAigcEditorDefinition
} from "@/lib/aigc/editor-store";
import {
  isSeedreamImageInputActive,
  isSeedreamImageOutputActive,
  normalizeSeedreamImageConfig,
  validateSeedreamImageDefinition
} from "@/lib/aigc/seedream-image";
import type { AigcImageOperation } from "@/lib/aigc/types";

const operations: AigcImageOperation[] = [
  "text_to_image", "image_to_image", "image_edit", "layer_decomposition"
];

function legacyDefinition(schemaVersion = 2) {
  return {
    schemaVersion,
    nodes: [
      {
        id: "prompt",
        type: schemaVersion === 1 ? "text_input" : "text",
        position: { x: 10, y: 20 },
        size: { width: 240, height: 160 },
        config: {
          text: "preserve prompt",
          bbox_references: [{ source_node_id: "image", instruction: "preserve bbox" }]
        }
      },
      {
        id: "model",
        type: "text_to_image",
        custom_name: "My Image",
        position: { x: 320, y: 20 },
        size: { width: 280, height: 200 },
        config: {
          model: SEEDREAM_DEFAULT_MODEL,
          size: "02048x01024",
          aspect_ratio: "16:9",
          format: "jpeg"
        }
      },
      {
        id: "image",
        type: schemaVersion === 1 ? "image_output" : "image",
        position: { x: 640, y: 20 },
        size: { width: 320, height: 240 },
        config: {}
      }
    ],
    edges: [
      { id: "prompt-edge", sourceNodeId: "prompt", sourceHandle: "text",
        targetNodeId: "model", targetHandle: "prompt" },
      { id: "image-edge", sourceNodeId: "model", sourceHandle: "image",
        targetNodeId: "image", targetHandle: "image" }
    ],
    viewport: { x: 12, y: 20, zoom: 0.8 }
  };
}

describe("unified image generation contract", () => {
  it("separates the new 5.5 default from the historical 5Pro default", () => {
    expect(SEEDREAM_DEFAULT_MODEL).toBe("doubao-seedream-5-0-pro-260628");
    expect(SEEDREAM_LEGACY_DEFAULT_MODEL).toBe(SEEDREAM_DEFAULT_MODEL);
    expect(SEEDREAM_NEW_NODE_DEFAULT_MODEL).toBe(SEEDREAM_55_MODEL);
    for (const operation of operations) {
      expect(seedreamModelOptions(operation).some((option) =>
        option.value === SEEDREAM_55_MODEL
      )).toBe(operation !== "image_edit");
    }
  });

  for (const model of SEEDREAM_MODELS) {
    for (const operation of operations) {
      for (const mode of ["basic", "rgba"] as const) {
        it(`${model.label}/${operation}/${mode} validates the capability matrix`, () => {
          const normalize = () => normalizeAigcImageGenerationConfig({
            model: model.id, operation, generation_mode: mode, format: "jpeg"
          });
          const supportsOperation =
            model.id === SEEDREAM_DEFAULT_MODEL ||
            (model.id === SEEDREAM_55_MODEL &&
              (operation === "text_to_image" || operation === "image_to_image")) ||
            (model.id === SEEDREAM_55_MODEL && operation === "layer_decomposition") ||
            (model.id !== SEEDREAM_55_MODEL && operation !== "layer_decomposition");
          const supported = supportsOperation &&
            (mode === "basic" || (model.id === SEEDREAM_55_MODEL &&
              (operation === "text_to_image" || operation === "image_to_image")));
          expect(seedreamModelSupportsGenerationMode(model.id, operation, mode))
            .toBe(supported);
          if (supported) {
            expect(normalize()).toMatchObject({
              model: model.id, operation, generation_mode: mode,
              format: mode === "rgba" ? "png" : "jpeg"
            });
          } else {
            expect(normalize).toThrow();
          }
        });
      }
    }
  }

  it.each([
    { operation: "invalid" }, { operation: null },
    { model: "doubao-seedream-5-5" }, { model: null },
    { generation_mode: "transparent" }, { generation_mode: null },
    { format: "webp" }, { operation: "text_to_image", size: "auto" },
    { size: "512x512" }, { unexpected: true }
  ])("rejects explicit invalid config %j", (config) => {
    expect(() => normalizeAigcImageGenerationConfig(config)).toThrow();
  });

  it("does not reinterpret a legacy text node with a conflicting operation", () => {
    expect(() => normalizeAigcImageGenerationConfig(
      { operation: "image_edit" }, "text_to_image"
    )).toThrow();
  });

  it("makes omitted mode and basic identical for effective config", () => {
    expect(normalizeAigcImageGenerationConfig({})).toEqual(
      normalizeAigcImageGenerationConfig({ generation_mode: "basic" })
    );
    expect(normalizeAigcImageGenerationConfig({}).operation).toBe("image_to_image");
  });

  it.each([1, 2])("migrates v%s without mutating graph or snapshot", (version) => {
    const source = legacyDefinition(version);
    const original = structuredClone(source);
    const migrated = migrateAigcDefinitionV2(source);
    expect(source).toEqual(original);
    expect(migrated.schemaVersion).toBe(2);
    expect(migrated.edges).toEqual(source.edges);
    expect(migrated.nodes[1]).toEqual({
      ...source.nodes[1], type: "image_to_image",
      config: { ...source.nodes[1]!.config, size: "2048x1024",
        operation: "text_to_image", generation_mode: "basic" }
    });
    expect(migrated.nodes[0]!.config).toMatchObject(source.nodes[0]!.config);
    expect(migrateAigcDefinitionV2(migrated)).toEqual(migrated);
    expect(migrateAigcRunSnapshotV2(source)).toEqual(migrated);
    expect(source).toEqual(original);
  });

  it.each([undefined, "image_to_image", "image_edit", "layer_decomposition"] as const)(
    "preserves existing image operation %s and defaults only missing values",
    (operation) => {
      const source = legacyDefinition();
      source.nodes[1]!.type = "image_to_image";
      const config = { ...(operation ? { operation } : {}) };
      Object.assign(source.nodes[1]!, { config });
      const migrated = migrateAigcDefinitionV2(source);
      expect(migrated.nodes[1]!.config).toMatchObject({
        operation: operation ?? "image_to_image", generation_mode: "basic",
        model: operation === "layer_decomposition" ? SEEDREAM_55_MODEL : SEEDREAM_DEFAULT_MODEL,
        size: operation === "layer_decomposition" ? "auto" : "2K"
      });
      expect(migrated.edges).toEqual(source.edges);
      expect(migrateAigcDefinitionV2(migrated)).toEqual(migrated);
    }
  );

  it("normalizes RGBA JPEG in migration without changing the input snapshot", () => {
    const source = legacyDefinition();
    Object.assign(source.nodes[1]!.config, {
      model: SEEDREAM_55_MODEL, generation_mode: "rgba"
    });
    const original = structuredClone(source);
    expect(migrateAigcRunSnapshotV2(source).nodes[1]!.config)
      .toMatchObject({ generation_mode: "rgba", format: "png" });
    expect(source).toEqual(original);
  });

  for (const version of [1, 2]) {
    for (const nodeType of ["text_to_image", "image_to_image"] as const) {
      it.each([
        "invalid", "512x512", "0x1024", "8192x8192", "32768x32",
        null, 1024, { width: 1024, height: 1024 }
      ])(
        `preserves invalid v${version} ${nodeType} draft size %j with a located issue`,
        (size) => {
          const source = legacyDefinition(version);
          // This size-only fixture needs a valid plain-text wire, not an
          // unresolved bbox reference to the model's own downstream output.
          source.nodes[0]!.config.bbox_references = [];
          source.nodes[1]!.type = nodeType;
          const config = {
            model: SEEDREAM_55_MODEL,
            operation: "text_to_image",
            generation_mode: "rgba",
            aspect_ratio: "16:9",
            format: "jpeg",
            size
          };
          Object.assign(source.nodes[1]!, { config });
          const validNode = structuredClone(source.nodes[1]!);
          Object.assign(validNode, {
            id: "valid-model",
            config: { ...config, size: "02048x01024" }
          });
          source.nodes.push(validNode);
          source.edges.push({
            id: "valid-prompt-edge", sourceNodeId: "prompt", sourceHandle: "text",
            targetNodeId: "valid-model", targetHandle: "prompt"
          });
          const original = structuredClone(source);

          expect(() => normalizeAigcImageGenerationConfig(config, nodeType))
            .toThrow();
          const migrated = migrateAigcDefinitionV2(source);
          expect(migrated.nodes[1]!.config).toMatchObject({
            size, operation: "text_to_image", generation_mode: "rgba", format: "png"
          });
          expect(migrated.nodes[3]!.config).toMatchObject({
            size: "2048x1024", format: "png"
          });
          expect(validateSeedreamImageDefinition(migrated)).toEqual([
            expect.objectContaining({ code: "invalid_image_size", nodeId: "model" })
          ]);
          expect(validateSeedreamImageDefinition({
            nodes: migrated.nodes.filter((node) => node.id !== "model"),
            edges: migrated.edges.filter((edge) =>
              edge.sourceNodeId !== "model" && edge.targetNodeId !== "model"
            )
          })).toEqual([]);
          expect(migrated.edges).toEqual(source.edges);
          expect(migrateAigcDefinitionV2(migrated)).toEqual(migrated);
          expect(migrateAigcRunSnapshotV2(source)).toEqual(migrated);
          const store = createAigcEditorStore({
            definition: migrated, entityId: "pipeline", name: "Pipeline",
            description: "", mode: "pipeline", revision: 1
          });
          const saved = serializeAigcEditorDefinition(store.getState().definition);
          expect(saved.nodes[1]!.config).toMatchObject({ size });
          expect(serializeAigcEditorDefinition(saved)).toEqual(saved);
          expect(source).toEqual(original);
        }
      );
    }
  }

  it.each([
    { operation: "text_to_image", size: "auto" },
    { operation: "image_to_image", size: "auto" },
    { operation: "image_edit", size: "auto" },
    { operation: "image_edit", size: "02048x01024" },
    { operation: "layer_decomposition", size: "02048x01024" }
  ])("defers operation-specific draft size errors %j to node validation", (config) => {
    const source = legacyDefinition();
    source.nodes[1]!.type = "image_to_image";
    Object.assign(source.nodes[1]!, { config });
    expect(() => normalizeAigcImageGenerationConfig(config)).toThrow();
    const migrated = migrateAigcDefinitionV2(source);
    expect(migrated.nodes[1]!.config).toMatchObject(config);
    expect(validateSeedreamImageDefinition(migrated)).toEqual([
      expect.objectContaining({ code: "size_not_allowed_for_mode", nodeId: "model" })
    ]);
    expect(migrateAigcDefinitionV2(migrated)).toEqual(migrated);
  });

  it.each([
    { model: "invalid" }, { model: null },
    { operation: "invalid" }, { operation: null },
    { generation_mode: "transparent" }, { generation_mode: null },
    { model: SEEDREAM_DEFAULT_MODEL, generation_mode: "rgba" },
    { model: SEEDREAM_55_MODEL, operation: "image_edit" },
    { model: SEEDREAM_55_MODEL, operation: "layer_decomposition", generation_mode: "rgba" },
    { operation: "image_edit", generation_mode: "rgba" },
    { aspect_ratio: "invalid" }, { format: "webp" }, { unexpected: true }
  ])("does not let an invalid draft size bypass other contract checks %j", (config) => {
    const source = legacyDefinition();
    source.nodes[1]!.type = "image_to_image";
    Object.assign(source.nodes[1]!, { config: { ...config, size: "invalid" } });
    expect(() => migrateAigcDefinitionV2(source)).toThrow();
  });

  it("rejects conflicting legacy text operations even with an invalid draft size", () => {
    const source = legacyDefinition();
    Object.assign(source.nodes[1]!.config, {
      operation: "image_to_image", size: "invalid"
    });
    expect(() => migrateAigcDefinitionV2(source)).toThrow("invalid image operation");
  });

  it("loads and serializes repeatedly without creating dirty defaults", () => {
    const definition = migrateAigcDefinitionV2(legacyDefinition());
    const initial = { definition, entityId: "pipeline", name: "Pipeline",
      description: "", mode: "pipeline" as const, revision: 1 };
    const store = createAigcEditorStore(initial);
    expect(store.getState().dirty).toBe(false);
    const saved = serializeAigcEditorDefinition(store.getState().definition);
    expect(serializeAigcEditorDefinition(saved)).toEqual(saved);
    store.getState().initialize({ ...initial, definition: saved, revision: 2 });
    expect(store.getState().dirty).toBe(false);
    expect(serializeAigcEditorDefinition(store.getState().definition)).toEqual(saved);
  });

  it("does not autosave again for omitted versus explicit basic mode", async () => {
    const saved = migrateAigcDefinitionV2(legacyDefinition());
    const missingMode = structuredClone(saved);
    const node = missingMode.nodes[1];
    if (node?.type !== "image_to_image") throw new Error("unexpected node");
    delete node.config.generation_mode;
    const save = vi.fn().mockResolvedValue({ revision: 2 });
    const coordinator = new AutosaveCoordinator({
      initialSnapshot: saved,
      initialRevision: 1,
      equals: (left, right) => JSON.stringify(
        migrateAigcDefinitionV2(left)
      ) === JSON.stringify(migrateAigcDefinitionV2(right)),
      save,
      onlineTarget: null
    });
    coordinator.update(missingMode);
    expect(coordinator.getState().dirty).toBe(false);
    await coordinator.flush();
    expect(save).not.toHaveBeenCalled();
    coordinator.dispose();
  });

  it("keeps mode-switch normalization distinct from strict input validation", () => {
    const rgba = normalizeAigcImageGenerationConfig({
      model: SEEDREAM_55_MODEL, operation: "text_to_image",
      generation_mode: "rgba", format: "jpeg"
    });
    expect(normalizeSeedreamImageConfig(rgba)).toEqual(rgba);
    expect(normalizeSeedreamImageConfig({
      ...rgba, model: SEEDREAM_DEFAULT_MODEL
    })).toMatchObject({ generation_mode: "basic", format: "png" });
    expect(normalizeSeedreamImageConfig({
      ...rgba, operation: "layer_decomposition"
    }, "text_to_image")).toMatchObject({
      model: SEEDREAM_55_MODEL, generation_mode: "basic", size: "auto"
    });
    expect(normalizeSeedreamImageConfig({
      ...rgba, operation: "image_edit"
    }, "text_to_image")).toMatchObject({
      model: SEEDREAM_DEFAULT_MODEL, generation_mode: "basic"
    });
  });

  it("activates prompt/image output for text generation and retains stale image edges", () => {
    const legacy = legacyDefinition();
    legacy.nodes[0]!.config.bbox_references = [];
    const definition = migrateAigcDefinitionV2(legacy);
    const node = definition.nodes[1];
    if (node?.type !== "image_to_image") throw new Error("unexpected node");
    expect(isSeedreamImageInputActive(node, "prompt", definition.edges)).toBe(true);
    for (const port of ["image", "edit_image", "edit_layer"]) {
      expect(isSeedreamImageInputActive(node, port, definition.edges)).toBe(false);
    }
    expect(isSeedreamImageOutputActive(node, "image", definition.edges)).toBe(true);
    expect(isSeedreamImageOutputActive(node, "layers", definition.edges)).toBe(false);
    expect(validateSeedreamImageDefinition(definition)).toEqual([]);
    definition.edges.push({ id: "stale-image", sourceNodeId: "image",
      sourceHandle: "image", targetNodeId: node.id, targetHandle: "image" });
    expect(validateSeedreamImageDefinition(definition)[0]?.code)
      .toBe("input_not_allowed_for_mode");
    expect(definition.edges.at(-1)?.id).toBe("stale-image");
    definition.edges = [];
    expect(validateSeedreamImageDefinition(definition)[0]?.code)
      .toBe("required_input_missing");
  });
});
