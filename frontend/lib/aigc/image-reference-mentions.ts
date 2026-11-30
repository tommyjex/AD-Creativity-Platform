import type { ImageModelConfig, ImagePromptPart } from "./types";

export function localImageEntries(ids: readonly string[], slots?: readonly string[]) {
  const valid = slots?.length === ids.length && new Set(slots).size === ids.length && slots.every(Boolean);
  return ids.map((id, index) => ({ id, slot: valid ? slots[index] : `legacy:${index}:${id}` }));
}

export function imagePromptText(parts: readonly ImagePromptPart[]) {
  return parts.map((part) => part.type === "text" ? part.text : part.name).join("");
}

export function imagePromptParts(config: Pick<ImageModelConfig, "local_prompt" | "local_prompt_parts">): ImagePromptPart[] {
  const text = config.local_prompt ?? "";
  const parts = config.local_prompt_parts;
  return parts?.length && imagePromptText(parts) === text ? parts : text ? [{ type: "text", text }] : [];
}

export function normalizeImagePromptFields(config: Record<string, unknown>): Partial<ImageModelConfig> {
  const { local_prompt_parts: parts, local_image_slots: slots } = config;
  if (slots !== undefined && (!Array.isArray(slots) || slots.length > 10 ||
    slots.some((slot) => typeof slot !== "string"))) throw new Error("invalid image reference slots");
  if (parts !== undefined && (!Array.isArray(parts) || parts.some((part) => !part ||
    (part.type === "text" ? typeof part.text !== "string" :
      part.type !== "reference" || typeof part.key !== "string" || !part.key || part.key.length > 160 ||
      typeof part.name !== "string" || !part.name)))) throw new Error("invalid image prompt parts");
  return {
    ...(Array.isArray(slots) && slots.length ? { local_image_slots: slots } : {}),
    ...(Array.isArray(parts) && parts.length ? { local_prompt_parts: parts } : {})
  };
}
