import type { Asset } from "@/lib/api-types";
import type { AigcV2Node, VideoPromptPart } from "./types";
import { projectVideoPrompt, type VideoReferenceEntry } from "./video-generation";

type Reference = Extract<VideoPromptPart, { type: "reference" }>;

const VIDEO_MARKER = /[（(]参考@(图片|图|视频|音频)([1-9]\d*)[）)]/gu;
const POSITIONAL_REFERENCE = /[@＠]\s*(?:图片|图|视频|音频)\s*\p{Nd}|^(?:图片|图|视频|音频)\s*\p{Nd}+$/u;
const REFERENCE_FALLBACK = { image: "图片素材", video: "视频素材", audio: "音频素材" } as const;

function canonicalMarker(kind: string, index: string) {
  return `(参考@${kind === "图片" ? "图" : kind}${index})`;
}

function safeReferenceTitle(value: unknown) {
  if (typeof value !== "string") return undefined;
  const title = value.trim().replace(/\s+/gu, " ");
  return title && !POSITIONAL_REFERENCE.test(title) ? title : undefined;
}

export function videoOptimizationReferenceTitle(asset?: Asset, source?: AigcV2Node) {
  for (const key of ["name", "filename", "file_name", "title"]) {
    const title = safeReferenceTitle(asset?.metadata?.[key]);
    if (title && title !== asset?.id) return title;
  }
  return safeReferenceTitle(source && "title" in source.config ? source.config.title : undefined) ??
    safeReferenceTitle(source?.custom_name);
}

export function encodeVideoPrompt(
  parts: readonly VideoPromptPart[],
  inventory: readonly VideoReferenceEntry[],
  referenceTitles?: ReadonlyMap<string, string>
) {
  const plainText = parts.map((part) => part.type === "text" ? part.text : "").join("");
  const literalMarkers = new Set(
    [...plainText.matchAll(VIDEO_MARKER)].map(([, kind, index]) => canonicalMarker(kind, index))
  );
  const references = new Map<string, Reference>();
  const tokenByKey = new Map(inventory.map((entry) => {
    const name = safeReferenceTitle(referenceTitles?.get(entry.key)) ?? REFERENCE_FALLBACK[entry.kind];
    const part = { type: "reference", key: entry.key, name } as const;
    const token = projectVideoPrompt([part], [entry]);
    references.set(token, part);
    return [entry.key, token];
  }));
  const required = new Map<string, number>();
  let prefix = "AIGC_VIDEO_REF_";
  while (plainText.includes(`[[${prefix}`)) prefix += "_";
  let fallbackCount = 0;
  const text = parts.map((part) => {
    if (part.type === "text") return part.text;
    const available = tokenByKey.get(part.key);
    // Use a distinct placeholder for inactive bindings or collisions with typed text.
    const token = available && !literalMarkers.has(available)
      ? available
      : `[[${prefix}${++fallbackCount}]]`;
    references.set(token, part);
    required.set(token, (required.get(token) ?? 0) + 1);
    return token;
  }).join("");
  return { prefix, required, references, literalMarkers, text };
}

export function decodeVideoPrompt(
  text: string,
  encoded: ReturnType<typeof encodeVideoPrompt>
): VideoPromptPart[] | null {
  if (!text.trim()) return null;
  const marker = new RegExp(`${VIDEO_MARKER.source}|\\[\\[${encoded.prefix}\\d+\\]\\]`, "gu");
  const remaining = new Map(encoded.required);
  const parts: VideoPromptPart[] = [];
  let cursor = 0;
  for (const match of text.matchAll(marker)) {
    const [raw, kind, index] = match;
    const token = kind ? canonicalMarker(kind, index) : raw;
    const reference = encoded.references.get(token);
    if (!kind && (!reference || !remaining.has(token))) return null;
    if (!reference || encoded.literalMarkers.has(token)) continue;
    if (match.index > cursor) parts.push({ type: "text", text: text.slice(cursor, match.index) });
    parts.push(reference);
    cursor = match.index + raw.length;
    const count = remaining.get(token);
    if (count === 1) remaining.delete(token);
    else if (count !== undefined) remaining.set(token, count - 1);
  }
  if (remaining.size) return null;
  if (cursor < text.length) parts.push({ type: "text", text: text.slice(cursor) });
  return parts;
}
