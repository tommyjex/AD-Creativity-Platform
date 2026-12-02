"use client";

import { Box, Download } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  canAutoThumbnail, getModel3DThumbnail, model3DPreviewError, model3DPreviewKey,
  model3DPreviewUnavailable, subscribeModel3DThumbnails,
  type Model3DPreviewSource, type Model3DThumbnail
} from "@/lib/aigc/model3d-preview";
import { cn } from "@/lib/utils";

export interface AigcModel3DPreviewProps {
  source: Model3DPreviewSource;
  visible: boolean;
  autoThumbnail?: boolean;
  onOpen?: () => void;
  onThumbnail?: (thumbnail: Model3DThumbnail) => void | Promise<void>;
  onPreviewError?: (error: Error) => void;
  className?: string;
}

export function AigcModel3DPreview({
  source, visible, autoThumbnail = true, onOpen, onThumbnail, onPreviewError, className
}: AigcModel3DPreviewProps) {
  const key = model3DPreviewKey(source);
  const callbacks = useRef({ onThumbnail, onPreviewError });
  useEffect(() => { callbacks.current = { onThumbnail, onPreviewError }; });
  const cached = useSyncExternalStore(
    subscribeModel3DThumbnails, () => getModel3DThumbnail(source), () => undefined
  );
  const localImage = useRef<HTMLImageElement>(null);
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null);
  const [brokenImage, setBrokenImage] = useState<string | null>(null);
  const unavailable = model3DPreviewUnavailable(source);
  const eligible = visible && autoThumbnail && canAutoThumbnail(source);
  const { assetId, contentVersion, format, glbUrl, downloadUrl, byteSize, textureMaxDimension, whiteMesh, previewUnavailableReason } = source;

  useEffect(() => {
    if (!cached || !visible || source.thumbnailUrl || !localImage.current) return;
    const image = localImage.current;
    const url = URL.createObjectURL(cached.blob);
    image.src = url;
    return () => URL.revokeObjectURL(url);
  }, [cached, visible, source.thumbnailUrl]);

  useEffect(() => {
    if (!eligible) return;
    const controller = new AbortController();
    const current: Model3DPreviewSource = { assetId, contentVersion, format, glbUrl, downloadUrl, byteSize, textureMaxDimension, whiteMesh, previewUnavailableReason };
    if (getModel3DThumbnail(current)) return;
    void import("@/lib/aigc/model3d-preview-runtime").then(async ({ requestModel3DThumbnail }) => {
      if (controller.signal.aborted) return;
      const thumbnail = await requestModel3DThumbnail(current, controller.signal);
      if (!controller.signal.aborted) {
        // Persistence is optional and owned by the caller; rejection never changes asset success.
        void Promise.resolve(callbacks.current.onThumbnail?.(thumbnail)).catch(() => undefined);
      }
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      const safe = model3DPreviewError(error);
      setFailure({ key, message: safe.message });
      callbacks.current.onPreviewError?.(safe);
    });
    return () => controller.abort();
  }, [eligible, key, assetId, contentVersion, format, glbUrl, downloadUrl, byteSize, textureMaxDimension, whiteMesh, previewUnavailableReason]);

  const image = source.format.toLowerCase() === "glb" && (source.thumbnailUrl || cached);
  const imageKey = `${key}:${source.thumbnailUrl || "local"}`;
  const message = unavailable || (failure?.key === key ? failure.message : null) ||
    (eligible && !cached ? "预览准备中" : "双击查看");
  return (
    <div className={cn("relative flex h-full min-h-32 w-full items-center justify-center overflow-hidden bg-card", className)}
      onDoubleClick={unavailable ? undefined : onOpen} data-model3d-preview={source.assetId}>
      {visible && image && brokenImage !== imageKey ? (
        // Asset-derived thumbnail, never the input reference image.
        // eslint-disable-next-line @next/next/no-img-element
        <img ref={localImage} src={source.thumbnailUrl || undefined} alt={source.fileName || "3D 模型封面"} draggable={false}
          className="pointer-events-none absolute inset-0 h-full w-full object-contain"
          onError={() => setBrokenImage(imageKey)} />
      ) : (
        <div className="pointer-events-none flex max-w-full flex-col items-center gap-2 p-5 text-center text-xs text-muted-foreground">
          <Box className="h-8 w-8 text-cyan-400" aria-hidden="true" />
          <span>{brokenImage === imageKey && image ? "封面加载失败，双击查看模型" : message}</span>
        </div>
      )}
      <span className="pointer-events-none absolute left-2 top-2 rounded bg-card/90 px-1.5 py-0.5 text-[10px] uppercase text-muted-foreground">{source.format}</span>
      <a href={source.downloadUrl} download={source.fileName || true} aria-label="下载模型"
        className="nodrag nopan absolute bottom-2 right-2 rounded bg-card/90 p-2 text-muted-foreground hover:text-foreground"
        onPointerDown={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()} onClick={(event) => event.stopPropagation()}>
        <Download className="h-4 w-4" aria-hidden="true" />
      </a>
    </div>
  );
}
