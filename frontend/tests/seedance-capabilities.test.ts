// @vitest-environment node

import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  SEEDANCE_CAPABILITIES,
  SEEDANCE_DEFAULT_MODEL,
  SEEDANCE_MODELS,
  isSeedanceDurationValid,
  normalizeSeedanceVideoParameters,
  seedanceInputDurationLimit,
  seedanceSupportsAudioOnlyReference,
  seedanceVideoInputMinimum,
  validateSeedanceReferenceCounts
} from "@/lib/seedance";

const FLASH = "doubao-seedance-2-5-flash-261115";

describe("Seedance capability contract", () => {
  it("registers Flash without changing the default", () => {
    expect(SEEDANCE_DEFAULT_MODEL).toBe("doubao-seedance-2-5-260628");
    expect(SEEDANCE_MODELS).toContain(FLASH);
    expect(SEEDANCE_CAPABILITIES[FLASH]).toMatchObject({
      displayName: "Seedance 2.5 Flash",
      maxReferenceImages: 10,
      maxReferenceVideos: 5,
      maxReferenceAudios: 5,
      maxInputDurationSeconds: 30,
      supportsAudioOnlyReference: true,
      resolutions: ["480p", "720p"],
      duration: { minimum: 4, maximum: 30 }
    });
  });

  it.each(["images", "videos", "audios"] as const)(
    "accepts the %s limit and rejects one more",
    (kind) => {
      const counts = { images: 10, videos: 5, audios: 5 };
      expect(validateSeedanceReferenceCounts(FLASH, counts)).toBe(true);
      expect(
        validateSeedanceReferenceCounts(FLASH, {
          ...counts,
          [kind]: counts[kind] + 1
        })
      ).toBe(false);
    }
  );

  it.each([-1, 4, 30])("preserves valid Flash duration %s", (duration) => {
    expect(isSeedanceDurationValid(FLASH, duration)).toBe(true);
    for (const resolution of ["480p", "720p"] as const) {
      expect(
        normalizeSeedanceVideoParameters(FLASH, {
          duration_seconds: duration,
          resolution
        })
      ).toEqual({ duration_seconds: duration, resolution });
    }
  });

  it.each([-2, 0, 3, 31, 4.5, NaN, Infinity])(
    "rejects invalid Flash duration %s",
    (duration) => {
      expect(isSeedanceDurationValid(FLASH, duration)).toBe(false);
    }
  );

  it.each(["1080p", "4k"] as const)(
    "normalizes unsupported Flash output %s without altering duration",
    (resolution) => {
      expect(
        normalizeSeedanceVideoParameters(FLASH, {
          resolution,
          duration_seconds: 30
        })
      ).toEqual({ resolution: "720p", duration_seconds: 30 });
    }
  );

  it.each(SEEDANCE_MODELS)("reads input capabilities for %s", (model) => {
    const is25 = model === FLASH || model === "doubao-seedance-2-5-260628";
    expect(seedanceInputDurationLimit(model)).toBe(is25 ? 30 : 15);
    expect(seedanceSupportsAudioOnlyReference(model)).toBe(is25);
    expect(seedanceVideoInputMinimum(model, "generate")).toBe(2);
    expect(seedanceVideoInputMinimum(model, "extend")).toBe(2);
    expect(seedanceVideoInputMinimum(model, "edit")).toBe(is25 ? 4 : 2);
    expect(isSeedanceDurationValid(model, is25 ? 30 : 15)).toBe(true);
    expect(isSeedanceDurationValid(model, is25 ? 31 : 16)).toBe(false);
  });

  it("matches the backend capability table and exported model registries", () => {
    const root = fileURLToPath(new URL("../../", import.meta.url));
    const backend = JSON.parse(
      execFileSync(`${root}.venv/bin/python`, [
        "-c",
        [
          "import json",
          "from dataclasses import asdict",
          "from typing import get_args",
          "from backend.app.schemas.seedance import SEEDANCE_CAPABILITIES, SEEDANCE_MODELS, SeedanceModel",
          "assert tuple(SEEDANCE_CAPABILITIES) == SEEDANCE_MODELS == get_args(SeedanceModel)",
          "print(json.dumps({model: asdict(cap) for model, cap in SEEDANCE_CAPABILITIES.items()}))"
        ].join("\n")
      ], { cwd: root, encoding: "utf8" })
    );
    const languageCodes: Record<string, string> = {
      中: "zh", 英: "en", 西: "es", 印尼: "id", 葡: "pt", 日: "ja",
      马来: "ms", 泰: "th", 阿: "ar", 越: "vi", 韩: "ko"
    };
    expect(Object.keys(backend)).toEqual(SEEDANCE_MODELS);
    for (const model of SEEDANCE_MODELS) {
      const cap = SEEDANCE_CAPABILITIES[model];
      expect(backend[model]).toEqual({
        display_name: cap.displayName,
        max_reference_images: cap.maxReferenceImages,
        max_reference_videos: cap.maxReferenceVideos,
        max_reference_audios: cap.maxReferenceAudios,
        max_input_duration_seconds: cap.maxInputDurationSeconds,
        supports_audio_only_reference: cap.supportsAudioOnlyReference,
        minimum_video_input_duration_seconds: cap.minimumVideoInputDurationSeconds,
        minimum_editing_video_input_duration_seconds: cap.minimumEditingVideoInputDurationSeconds,
        prompt_languages: cap.promptLanguages.map((language) => languageCodes[language]),
        resolutions: cap.resolutions,
        minimum_duration_seconds: cap.duration.minimum,
        maximum_duration_seconds: cap.duration.maximum
      });
    }
  });
});
