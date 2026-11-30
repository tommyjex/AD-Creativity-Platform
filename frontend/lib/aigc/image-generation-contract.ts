import {
  SEEDREAM_LEGACY_DEFAULT_MODEL,
  SEEDREAM_LAYER_DECOMPOSITION_DEFAULT_MODEL,
  isSeedreamGenerationMode,
  isSeedreamModel,
  isSeedreamOperation,
  seedreamModelSupportsGenerationMode,
  seedreamModelSupportsOperation
} from "@/lib/aigc/seedream-models";
import {
  SEEDREAM_IMAGE_ASPECT_RATIOS,
  isSeedreamImagePresetSize,
  normalizeSeedreamImageSize
} from "@/lib/aigc/image-dimensions";
import type {
  AigcImageGenerationMode,
  AigcImageOperation,
  ImageToImageConfig
} from "@/lib/aigc/types";
import { normalizeModelLocalInputs } from "@/lib/aigc/model-local-inputs";
import { normalizeImagePromptFields } from "@/lib/aigc/image-reference-mentions";

export class AigcImageGenerationContractError extends Error {}

export type EffectiveImageGenerationConfig = ImageToImageConfig & {
  operation: AigcImageOperation;
  generation_mode: AigcImageGenerationMode;
};

type ImageGenerationDraftConfig = Omit<EffectiveImageGenerationConfig, "size"> & {
  size: unknown;
};

// Strict external-input normalization, not the UI's capability-switch fallback.
export function normalizeAigcImageGenerationConfig(
  value: unknown,
  nodeType: "text_to_image" | "image_to_image" = "image_to_image"
): EffectiveImageGenerationConfig {
  return normalizeImageGenerationConfig(
    value, nodeType, false
  ) as EffectiveImageGenerationConfig;
}

// Canvas drafts retain invalid sizes for located node validation, not execution.
export function normalizeAigcImageGenerationDraftConfig(
  value: unknown,
  nodeType: "text_to_image" | "image_to_image" = "image_to_image"
): ImageGenerationDraftConfig {
  return normalizeImageGenerationConfig(value, nodeType, true);
}

function normalizeImageGenerationConfig(
  value: unknown,
  nodeType: "text_to_image" | "image_to_image",
  preserveInvalidSize: boolean
): ImageGenerationDraftConfig {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new AigcImageGenerationContractError("node config must be an object");
  }
  const config = value as Record<string, unknown>;
  const allowed = [
    "model", "operation", "generation_mode", "aspect_ratio", "size", "format",
    "local_prompt", "local_asset_ids", "auto_route", "local_image_slots", "local_prompt_parts"
  ];
  if (Object.keys(config).some((key) => !allowed.includes(key))) {
    throw new AigcImageGenerationContractError("node config has unknown fields");
  }
  const operation = config.operation === undefined ? nodeType : config.operation;
  const model = config.model === undefined ? operation === "layer_decomposition"
    ? SEEDREAM_LAYER_DECOMPOSITION_DEFAULT_MODEL : SEEDREAM_LEGACY_DEFAULT_MODEL : config.model;
  const mode = config.generation_mode === undefined ? "basic" : config.generation_mode;
  if (!isSeedreamModel(model)) {
    throw new AigcImageGenerationContractError("invalid image model");
  }
  if (!isSeedreamOperation(operation) ||
      (nodeType === "text_to_image" && operation !== "text_to_image")) {
    throw new AigcImageGenerationContractError("invalid image operation");
  }
  if ((config.auto_route !== undefined && typeof config.auto_route !== "boolean") ||
      (config.auto_route === true && operation !== "image_to_image")) {
    throw new AigcImageGenerationContractError("invalid auto_route");
  }
  if (!isSeedreamGenerationMode(mode)) {
    throw new AigcImageGenerationContractError("invalid generation_mode");
  }
  if (!seedreamModelSupportsOperation(model, operation)) {
    throw new AigcImageGenerationContractError("model_not_supported_for_operation");
  }
  if (!seedreamModelSupportsGenerationMode(model, operation, mode)) {
    throw new AigcImageGenerationContractError("generation_mode_not_supported");
  }
  const aspectRatio = config.aspect_ratio === undefined ? "1:1" : config.aspect_ratio;
  if (!SEEDREAM_IMAGE_ASPECT_RATIOS.some((ratio) => ratio === aspectRatio)) {
    throw new AigcImageGenerationContractError("invalid aspect_ratio");
  }
  const format = config.format === undefined ? "png" : config.format;
  if (format !== "png" && format !== "jpeg") {
    throw new AigcImageGenerationContractError("invalid image format");
  }
  const rawSize = config.size === undefined
    ? operation === "layer_decomposition" ? "auto" : "2K"
    : config.size;
  let size: unknown;
  try {
    if ((rawSize === "auto" && operation !== "layer_decomposition") ||
        ((operation === "image_edit" || operation === "layer_decomposition") &&
          rawSize !== "auto" && !isSeedreamImagePresetSize(rawSize))) {
      throw new AigcImageGenerationContractError("size_not_allowed_for_operation");
    }
    size = rawSize === "auto" ? "auto" : normalizeSeedreamImageSize(rawSize);
  } catch (error) {
    if (!preserveInvalidSize) throw error;
    size = rawSize;
  }
  return {
    ...normalizeModelLocalInputs(config, nodeType),
    ...normalizeImagePromptFields(config),
    ...(config.auto_route === true ? { auto_route: true } : {}),
    model,
    aspect_ratio: aspectRatio as ImageToImageConfig["aspect_ratio"],
    size,
    format: mode === "rgba" ? "png" : format,
    operation,
    generation_mode: mode
  };
}
