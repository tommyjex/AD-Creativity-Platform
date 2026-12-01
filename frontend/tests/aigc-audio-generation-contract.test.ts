import { describe, expect, it } from "vitest";
import { ASSET_TYPES } from "@/lib/api-types";
import {
  AIGC_DEFAULT_AUDIO_CONFIG,
  normalizeAudioGenerationConfig
} from "@/lib/aigc/audio-generation-contract";
import { createAigcEditorStore, serializeAigcEditorDefinition } from "@/lib/aigc/editor-store";
import { migrateAigcDefinitionV2, migrateAigcRunSnapshotV2 } from "@/lib/aigc/definition-migration";
import { AIGC_V2_NODE_REGISTRY, isAigcExecutionNodeType } from "@/lib/aigc/node-registry";
import { AIGC_MODEL_PRIMARY_OUTPUTS, type AudioGenerationConfig, type ImagePromptPart } from "@/lib/aigc/types";

function node(type = "audio_generation", config: Record<string, unknown> = {}, id = "model") {
  return { id, type, config, position: { x: 0, y: 0 }, size: { width: 240, height: 160 } };
}

describe("audio generation offline contracts", () => {
  it("registers defaults, optional ordered ports, task eligibility and primary output", () => {
    expect(normalizeAudioGenerationConfig({})).toEqual(AIGC_DEFAULT_AUDIO_CONFIG);
    expect(normalizeAudioGenerationConfig({ format: "wav" }).sample_rate).toBe(40000);
    expect(AIGC_DEFAULT_AUDIO_CONFIG).toEqual({
      model: "seed-audio-1.0", format: "mp3", sample_rate: 44100,
      speech_rate: 0, loudness_rate: 0, pitch_rate: 0
    });
    expect(ASSET_TYPES).toContain("generated_audio");
    expect(AIGC_MODEL_PRIMARY_OUTPUTS.audio_generation).toEqual({ nodeType: "audio", outputHandle: "audio" });
    const entry = AIGC_V2_NODE_REGISTRY.find((item) => item.type === "audio_generation")!;
    expect(entry).toMatchObject({ category: "model", executable: true, models: ["seed-audio-1.0"] });
    expect(entry.inputs.map((port) => [
      port.id, port.type, port.required, port.multiple, port.max_connections
    ])).toEqual([
      ["prompt", "text", false, false, 1],
      ["reference_audios", "audio_asset", false, true, 3],
      ["reference_images", "image_asset", false, false, 1]
    ]);
    expect(entry.outputs).toMatchObject([{ id: "audio", type: "audio_asset", multiple: false }]);
    expect(isAigcExecutionNodeType("audio_generation")).toBe(true);
    expect(isAigcExecutionNodeType("audio")).toBe(false);
    const store = createAigcEditorStore();
    store.getState().addNode("audio_generation");
    expect(store.getState().definition.nodes[0]).toMatchObject({
      type: "audio_generation", config: AIGC_DEFAULT_AUDIO_CONFIG
    });
  });

  it.each(["mp3", "wav"])("validates all sample rates for %s", (format) => {
    for (const sample_rate of [8000, 16000, 24000, 32000, 40000, 44100, 48000]) {
      const parse = () => normalizeAudioGenerationConfig({ format, sample_rate });
      if (format === "mp3" && sample_rate === 40000) expect(parse).toThrow();
      else expect(parse().sample_rate).toBe(sample_rate);
    }
  });

  it.each([
    { model: "other" }, { format: "pcm" }, { sample_rate: 22050 },
    { sample_rate: "44100" }, { sample_rate: true }, { format: null },
    { speech_rate: -51 }, { speech_rate: 101 }, { speech_rate: 0.5 },
    { loudness_rate: -51 }, { loudness_rate: 101 }, { pitch_rate: -13 },
    { pitch_rate: 13 }, { pitch_rate: null }, { duration: 10 },
    { enable_subtitle: true }, { watermark: {} }, { local_prompt: 1 },
    { local_asset_ids: { reference_audios: ["a"] } },
    { local_asset_ids: { reference_images: [1] } },
    { local_audio_slots: [{ id: "a", type: "speaker", speaker: " " }] },
    { local_audio_slots: [{ id: "a", type: "asset", asset_id: "a", speaker: "s" }] },
    { local_audio_slots: [{ id: " ", type: "asset", asset_id: "a" }] },
    { local_audio_slots: [
      { id: "same", type: "asset", asset_id: "a" },
      { id: "same", type: "speaker", speaker: "s" }
    ] },
    { local_prompt_parts: [{ type: "reference", key: "", name: "a" }] },
    { local_prompt_parts: [{ type: "text", text: "", key: "bad" }] }
  ])("rejects malformed structure %j", (config) => {
    expect(() => normalizeAudioGenerationConfig(config)).toThrow();
    expect(() => migrateAigcDefinitionV2({ schemaVersion: 2, nodes: [node("audio_generation", config)] })).toThrow();
  });

  it("roundtrips conflicting drafts, ordered stable identities and editor-compatible parts", () => {
    const parts: ImagePromptPart[] = [
      { type: "text", text: " @音频2 " },
      { type: "reference", key: "local:voice", name: "voice" },
      { type: "reference", key: "edge:audio-edge", name: "upstream" },
      { type: "reference", key: "local:deleted", name: "fallback" }
    ];
    const config = {
      local_prompt: " @音频2 <bbox> " + "a".repeat(3001),
      local_audio_slots: [
        { id: "voice", type: "speaker", speaker: "speaker-id" },
        { id: "first", type: "asset", asset_id: "same-asset" },
        { id: "second", type: "asset", asset_id: "same-asset" },
        { id: "fourth", type: "speaker", speaker: "other-speaker" }
      ],
      local_asset_ids: { reference_images: ["image-a", "image-b"] },
      local_prompt_parts: parts
    };
    const source = { schemaVersion: 2, nodes: [node("audio_generation", config)] };
    const before = structuredClone(source);
    const migrated = migrateAigcDefinitionV2(source);
    expect(migrated.nodes[0].config).toEqual({ ...AIGC_DEFAULT_AUDIO_CONFIG, ...config });
    expect(serializeAigcEditorDefinition(migrated)).toEqual(migrated);
    expect(migrateAigcRunSnapshotV2(JSON.parse(JSON.stringify(migrated)))).toEqual(migrated);
    expect(source).toEqual(before);
    config.local_audio_slots.reverse();
    const reordered: AudioGenerationConfig = normalizeAudioGenerationConfig(config);
    expect(reordered.local_prompt_parts).toEqual(parts);
    expect(reordered.local_audio_slots?.[3].id).toBe("voice");
    expect(normalizeAudioGenerationConfig({ local_prompt: "" }).local_prompt).toBe("");
  });

  it("validates audio provenance without altering legacy audio", () => {
    const provenance = {
      generated_by_model_node_id: "model", generated_output_handle: "audio", generated_from_run_id: "run"
    };
    const source = { schemaVersion: 2, nodes: [node(), node("audio", provenance, "out")] };
    const migrated = migrateAigcDefinitionV2(source);
    expect(migrateAigcRunSnapshotV2(migrated)).toEqual(migrated);
    expect(() => migrateAigcDefinitionV2({
      ...source, nodes: [...source.nodes, node("audio", provenance, "duplicate")]
    })).toThrow(/keys must be unique/);
    expect(() => migrateAigcDefinitionV2({
      ...source, nodes: [node("video_generation"), source.nodes[1]]
    })).toThrow(/source is invalid/);
    for (const [key, value] of Object.entries(provenance)) {
      expect(() => migrateAigcDefinitionV2({
        ...source, nodes: [node(), node("audio", { [key]: value }, "out")]
      })).toThrow();
    }
    const legacy = migrateAigcDefinitionV2({
      schemaVersion: 1, nodes: [node("audio_input", { asset_id: "old-audio" })]
    });
    expect(legacy.nodes[0]).toMatchObject({
      type: "audio", config: { asset_id: "old-audio", title: null }
    });
    expect(migrateAigcDefinitionV2({
      schemaVersion: 2, nodes: [node("audio")]
    }).nodes[0].config).toEqual({ asset_id: null, title: null });
  });
});
