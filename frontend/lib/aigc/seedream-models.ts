export type SeedreamOperation =
  | "text_to_image"
  | "image_to_image"
  | "image_edit"
  | "layer_decomposition";

export const SEEDREAM_PRO_MODEL =
  "doubao-seedream-5-0-pro-260628" as const;
export const SEEDREAM_FLASH_MODEL =
  "doubao-seedream-5-0-flash-260915" as const;
export const SEEDREAM_55_MODEL = "doubao-seedream-5-5-261028" as const;
export type SeedreamGenerationMode = "basic" | "rgba";

export const SEEDREAM_MODELS = [
  {
    id: SEEDREAM_PRO_MODEL,
    label: "Seedream 5.0 Pro",
    operations: [
      "text_to_image",
      "image_to_image",
      "image_edit",
      "layer_decomposition"
    ],
    generationModes: ["basic"]
  },
  {
    id: SEEDREAM_FLASH_MODEL,
    label: "Seedream 5.0 Flash",
    operations: ["text_to_image", "image_to_image", "image_edit"],
    generationModes: ["basic"]
  },
  {
    id: SEEDREAM_55_MODEL,
    label: "Seedream 5.5",
    operations: ["text_to_image", "image_to_image", "layer_decomposition"],
    generationModes: ["basic", "rgba"]
  }
] as const satisfies readonly {
  id: string;
  label: string;
  operations: readonly SeedreamOperation[];
  generationModes: readonly SeedreamGenerationMode[];
}[];

export type SeedreamModel = (typeof SEEDREAM_MODELS)[number]["id"];

export const SEEDREAM_NEW_NODE_DEFAULT_MODEL: SeedreamModel = SEEDREAM_55_MODEL;
export const SEEDREAM_LAYER_DECOMPOSITION_DEFAULT_MODEL = SEEDREAM_55_MODEL;
export const SEEDREAM_LEGACY_DEFAULT_MODEL: SeedreamModel = SEEDREAM_PRO_MODEL;
// Preserve compatibility for callers using the historical default.
export const SEEDREAM_DEFAULT_MODEL = SEEDREAM_LEGACY_DEFAULT_MODEL;

export function isSeedreamModel(value: unknown): value is SeedreamModel {
  return SEEDREAM_MODELS.some((model) => model.id === value);
}

export function isSeedreamOperation(value: unknown): value is SeedreamOperation {
  return ["text_to_image", "image_to_image", "image_edit", "layer_decomposition"]
    .some((operation) => operation === value);
}

export function isSeedreamGenerationMode(
  value: unknown
): value is SeedreamGenerationMode {
  return value === "basic" || value === "rgba";
}

export function seedreamModelSupportsGenerationMode(
  model: SeedreamModel,
  operation: SeedreamOperation,
  mode: SeedreamGenerationMode
): boolean {
  return seedreamModelSupportsOperation(model, operation) &&
    (mode === "basic" ||
      (model === SEEDREAM_55_MODEL &&
        (operation === "text_to_image" || operation === "image_to_image")));
}

export function seedreamModelSupportsOperation(
  model: SeedreamModel,
  operation: SeedreamOperation
): boolean {
  return SEEDREAM_MODELS.some(
    (item) =>
      item.id === model &&
      (item.operations as readonly SeedreamOperation[]).includes(operation)
  );
}

export function seedreamModelOptions(operation: SeedreamOperation) {
  return SEEDREAM_MODELS.filter((model) =>
    (model.operations as readonly SeedreamOperation[]).includes(operation)
  ).map((model) => ({ label: model.label, value: model.id }));
}
