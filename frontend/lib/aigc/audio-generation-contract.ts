import type {
  AudioGenerationConfig,
  AudioGenerationFormat,
  AudioGenerationSampleRate,
  AudioPromptPart,
  AudioReferenceSlot
} from "@/lib/aigc/types";

export const AIGC_AUDIO_SAMPLE_RATES: Record<AudioGenerationFormat, readonly AudioGenerationSampleRate[]> = {
  mp3: [8000, 16000, 24000, 32000, 44100, 48000],
  wav: [8000, 16000, 24000, 32000, 40000, 44100, 48000]
};
export const AIGC_AUDIO_DEFAULT_SAMPLE_RATES = { mp3: 44100, wav: 40000 } as const;
export const AIGC_DEFAULT_AUDIO_CONFIG: AudioGenerationConfig = {
  model: "seed-audio-1.0",
  format: "mp3",
  sample_rate: 44100,
  speech_rate: 0,
  loudness_rate: 0,
  pitch_rate: 0
};

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("invalid audio config object");
  }
  return value as Record<string, unknown>;
}

function exactKeys(value: Record<string, unknown>, keys: string[]): void {
  if (Object.keys(value).some((key) => !keys.includes(key))) {
    throw new Error("unknown audio config field");
  }
}

function nonblank(value: unknown, maxLength?: number): string {
  if (
    typeof value !== "string" || !value.trim() ||
    (maxLength !== undefined && [...value].length > maxLength)
  ) {
    throw new Error("invalid audio reference identity");
  }
  return value;
}

function normalizeSlot(value: unknown): AudioReferenceSlot {
  const slot = record(value);
  const id = nonblank(slot.id, 130);
  if (slot.type === "asset") {
    exactKeys(slot, ["id", "type", "asset_id"]);
    return { id, type: "asset", asset_id: nonblank(slot.asset_id, 120).trim() };
  }
  if (slot.type === "speaker") {
    exactKeys(slot, ["id", "type", "speaker"]);
    return { id, type: "speaker", speaker: nonblank(slot.speaker).trim() };
  }
  throw new Error("invalid audio slot type");
}

function normalizePart(value: unknown): AudioPromptPart {
  const part = record(value);
  if (part.type === "text" && typeof part.text === "string") {
    exactKeys(part, ["type", "text"]);
    return { type: "text", text: part.text };
  }
  if (
    part.type === "reference" &&
    typeof part.key === "string" && [...part.key].length > 0 && [...part.key].length <= 160 &&
    typeof part.name === "string" && part.name.length > 0
  ) {
    exactKeys(part, ["type", "key", "name"]);
    return { type: "reference", key: part.key, name: part.name };
  }
  throw new Error("invalid audio prompt part");
}

function rate(value: unknown, minimum: number, maximum: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error("invalid audio output rate");
  }
  return value;
}

// Save-time structure only. Availability, count, length and mixed-media
// restrictions belong to execution, so conflicting drafts survive round trips.
export function normalizeAudioGenerationConfig(value: unknown): AudioGenerationConfig {
  const config = record(value);
  exactKeys(config, [
    "model", "local_prompt", "local_prompt_parts", "local_audio_slots", "local_asset_ids",
    "format", "sample_rate", "speech_rate", "loudness_rate", "pitch_rate"
  ]);
  const model = config.model === undefined ? "seed-audio-1.0" : config.model;
  const format = config.format === undefined ? "mp3" : config.format;
  if (model !== "seed-audio-1.0" || (format !== "mp3" && format !== "wav")) {
    throw new Error("invalid audio model or format");
  }
  const sampleRate = config.sample_rate === undefined
    ? AIGC_AUDIO_DEFAULT_SAMPLE_RATES[format] : config.sample_rate;
  if (
    typeof sampleRate !== "number" ||
    !AIGC_AUDIO_SAMPLE_RATES[format].includes(sampleRate as AudioGenerationSampleRate)
  ) {
    throw new Error("invalid audio sample rate for format");
  }
  const result: AudioGenerationConfig = {
    model, format, sample_rate: sampleRate as AudioGenerationSampleRate,
    speech_rate: rate(config.speech_rate === undefined ? 0 : config.speech_rate, -50, 100),
    loudness_rate: rate(config.loudness_rate === undefined ? 0 : config.loudness_rate, -50, 100),
    pitch_rate: rate(config.pitch_rate === undefined ? 0 : config.pitch_rate, -12, 12)
  };
  if (config.local_prompt !== undefined && config.local_prompt !== null) {
    if (typeof config.local_prompt !== "string") throw new Error("local_prompt must be text");
    result.local_prompt = config.local_prompt;
  }
  if (config.local_audio_slots !== undefined) {
    if (!Array.isArray(config.local_audio_slots)) throw new Error("invalid audio slots");
    const slots = config.local_audio_slots.map(normalizeSlot);
    if (new Set(slots.map((slot) => slot.id)).size !== slots.length) {
      throw new Error("audio slot ids must be unique");
    }
    if (slots.length) result.local_audio_slots = slots;
  }
  if (config.local_prompt_parts !== undefined) {
    if (!Array.isArray(config.local_prompt_parts)) throw new Error("invalid audio prompt parts");
    const parts = config.local_prompt_parts.map(normalizePart);
    if (parts.length) result.local_prompt_parts = parts;
  }
  if (config.local_asset_ids !== undefined) {
    const assets = record(config.local_asset_ids);
    exactKeys(assets, ["reference_images"]);
    if (assets.reference_images !== undefined) {
      if (!Array.isArray(assets.reference_images)) throw new Error("invalid audio reference images");
      result.local_asset_ids = {
        reference_images: assets.reference_images.map((id) => nonblank(
          typeof id === "string" ? id.trim() : id, 120
        ))
      };
    }
  }
  return result;
}
