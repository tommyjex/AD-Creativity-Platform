export interface AigcSubtitleSegment {
  key: string;
  text: string;
  time: string;
}

const TIMECODE = /^\d{2,}:[0-5]\d:[0-5]\d[,.]\d{3}\s+-->\s+\d{2,}:[0-5]\d:[0-5]\d[,.]\d{3}(?:\s+.*)?$/;

export function parseSrtPreview(content: string): AigcSubtitleSegment[] {
  return content
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .trim()
    .split(/\n\s*\n/)
    .flatMap((block, index) => {
      const lines = block.split("\n");
      const timeIndex = lines.findIndex((line) => TIMECODE.test(line.trim()));
      if (timeIndex < 0) return [];
      const text = lines.slice(timeIndex + 1).join("\n").trim();
      if (!text) return [];
      const time = lines[timeIndex].trim();
      return [{ key: `${index}:${time}`, text, time }];
    });
}
