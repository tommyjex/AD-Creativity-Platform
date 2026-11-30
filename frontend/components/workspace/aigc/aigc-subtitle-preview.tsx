"use client";

import { useQuery } from "@tanstack/react-query";
import { Download } from "lucide-react";
import { useMemo } from "react";
import { getAigcSubtitleDownload } from "@/lib/aigc/download";
import { parseSrtPreview } from "@/lib/aigc/subtitle-preview";
import type { AigcResultAsset } from "@/lib/aigc/types";
import { getSafeAssetContentUrl } from "@/lib/asset-display";
import { cn } from "@/lib/utils";

export interface AigcSubtitlePreviewProps {
  asset: AigcResultAsset;
  title: string;
  compact?: boolean;
  className?: string;
}

export function AigcSubtitlePreview({
  asset,
  title,
  compact = false,
  className
}: AigcSubtitlePreviewProps) {
  const url = asset.available ? getSafeAssetContentUrl(asset.download_url) : null;
  const query = useQuery({
    enabled: Boolean(url),
    queryKey: ["aigc", "subtitle-preview", asset.asset_id, url],
    staleTime: 5 * 60 * 1_000,
    queryFn: async ({ signal }) => {
      const response = await fetch(url as string, { signal });
      if (!response.ok) throw new Error("Subtitle preview unavailable");
      return response.text();
    }
  });
  const segments = useMemo(() => parseSrtPreview(query.data ?? ""), [query.data]);
  const download = getAigcSubtitleDownload(asset, title);
  if (!url) {
    return <p className="p-2 text-xs text-muted-foreground">字幕结果已不可用，预览和下载已禁用</p>;
  }
  return (
    <div className={cn("nodrag nowheel min-w-0 space-y-2", className)}>
      <div
        aria-label={`${title}字幕预览`}
        className={cn("space-y-3 overflow-y-auto rounded border border-border bg-card p-2.5", compact ? "max-h-40" : "max-h-72")}
      >
        {query.isPending ? (
          <p className="text-xs text-muted-foreground">正在加载字幕预览</p>
        ) : query.isError ? (
          <p className="text-xs text-destructive">字幕预览加载失败</p>
        ) : segments.length === 0 ? (
          <p className="text-xs text-muted-foreground">未识别到字幕</p>
        ) : segments.map((segment) => (
          <div className="min-w-0 space-y-1" key={segment.key}>
            <p className="break-words font-mono text-[10px] text-muted-foreground">{segment.time}</p>
            <p className="whitespace-pre-wrap break-words text-xs text-foreground">{segment.text}</p>
          </div>
        ))}
      </div>
      {download ? (
        <a
          aria-label={`下载字幕：${title}`}
          className="nodrag inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
          download={download.filename}
          href={download.url}
        >
          <Download className="h-3.5 w-3.5" />
          下载原始 SRT
        </a>
      ) : null}
    </div>
  );
}
