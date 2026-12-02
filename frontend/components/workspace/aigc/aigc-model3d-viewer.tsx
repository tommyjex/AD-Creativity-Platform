"use client";

import * as Dialog from "@radix-ui/react-dialog";
import { Download, RotateCcw, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  model3DPreviewError, model3DPreviewKey, model3DPreviewUnavailable,
  type Model3DPreviewSource, type Model3DThumbnail
} from "@/lib/aigc/model3d-preview";
import type { openModel3DPreview } from "@/lib/aigc/model3d-preview-runtime";

export interface AigcModel3DViewerProps {
  source: Model3DPreviewSource;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onThumbnail?: (thumbnail: Model3DThumbnail) => void | Promise<void>;
  onPreviewError?: (error: Error) => void;
}

function ViewerSurface({ source, onThumbnail, onPreviewError }: Pick<AigcModel3DViewerProps, "source" | "onThumbnail" | "onPreviewError">) {
  const host = useRef<HTMLDivElement>(null);
  const session = useRef<Awaited<ReturnType<typeof openModel3DPreview>> | null>(null);
  const callbacks = useRef({ onThumbnail, onPreviewError });
  useEffect(() => { callbacks.current = { onThumbnail, onPreviewError }; });
  const [retry, setRetry] = useState(0);
  const [state, setState] = useState<{ loading: boolean; error?: string }>({ loading: true });
  const unavailable = model3DPreviewUnavailable(source);
  const { assetId, contentVersion, format, glbUrl, downloadUrl, previewUnavailableReason } = source;
  useEffect(() => {
    if (!host.current || unavailable) return;
    const element = host.current;
    const controller = new AbortController();
    setState({ loading: true });
    const fail = (error: unknown) => {
      if (controller.signal.aborted) return;
      const safe = model3DPreviewError(error);
      setState({ loading: false, error: safe.message });
      callbacks.current.onPreviewError?.(safe);
    };
    void import("@/lib/aigc/model3d-preview-runtime").then(async (module) => {
      if (controller.signal.aborted) return;
      const active = await module.openModel3DPreview(
        { assetId, contentVersion, format, glbUrl, downloadUrl, previewUnavailableReason },
        element, controller.signal, { onError: fail }
      );
      if (controller.signal.aborted) { active.dispose(); return; }
      session.current = active;
      setState({ loading: false });
      // Covers remain local unless the integration explicitly supplies a write callback.
      try {
        const thumbnail = await active.thumbnail();
        if (!controller.signal.aborted) {
          void Promise.resolve(callbacks.current.onThumbnail?.(thumbnail)).catch(() => undefined);
        }
      } catch {
        // A cover encoding failure must not disable a working interactive preview.
      }
    }).catch(fail);
    return () => {
      controller.abort();
      session.current?.dispose();
      session.current = null;
    };
  }, [assetId, contentVersion, format, glbUrl, downloadUrl, previewUnavailableReason, unavailable, retry]);

  return (
    <>
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3">
        <div className="min-w-0 flex-1">
          <Dialog.Title className="truncate text-sm font-medium">{source.fileName || "3D 模型"}</Dialog.Title>
          <span className="text-xs uppercase text-muted-foreground">{source.format}
            {source.byteSize ? ` · ${(source.byteSize / 1024 / 1024).toFixed(1)} MiB` : ""}
          </span>
        </div>
        <button type="button" aria-label="重置视角" title="重置视角" disabled={state.loading || !!state.error || !!unavailable}
          className="rounded-md p-2 hover:bg-secondary disabled:opacity-40" onClick={() => session.current?.reset()}>
          <RotateCcw className="h-5 w-5" />
        </button>
        <a href={source.downloadUrl} download={source.fileName || true} aria-label="下载模型" title="下载模型" className="rounded-md p-2 hover:bg-secondary">
          <Download className="h-5 w-5" />
        </a>
        <Dialog.Close aria-label="关闭预览" className="rounded-md p-2 hover:bg-secondary"><X className="h-5 w-5" /></Dialog.Close>
      </div>
      <div className="relative min-h-0 flex-1 overflow-hidden">
        <div ref={host} className="absolute inset-0" />
        {unavailable || state.error ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-4 p-6 text-center">
            <p role="alert" className="max-w-lg text-sm text-muted-foreground">{unavailable || state.error}</p>
            {!unavailable ? <button type="button" className="rounded-md border border-border px-4 py-2 text-sm"
              onClick={() => setRetry((value) => value + 1)}>重试预览</button> : null}
            <a href={source.downloadUrl} download={source.fileName || true} className="text-sm underline">下载模型文件</a>
          </div>
        ) : state.loading ? (
          <div role="status" className="pointer-events-none absolute inset-0 flex items-center justify-center text-sm text-muted-foreground">正在加载模型预览…</div>
        ) : null}
      </div>
      <Dialog.Description className="border-t border-border px-4 py-2 text-center text-xs text-muted-foreground">
        拖动旋转 · 滚轮缩放 · 右键拖动平移 · 触屏单指旋转、双指缩放和平移
      </Dialog.Description>
    </>
  );
}

export function AigcModel3DViewer({ source, open, onOpenChange, onThumbnail, onPreviewError }: AigcModel3DViewerProps) {
  const returnFocus = useRef<HTMLElement | null>(null);
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[10000] bg-background" />
        <Dialog.Content
          className="nodrag nopan nowheel fixed inset-0 z-[10001] flex h-[100dvh] w-screen flex-col bg-card text-foreground outline-none"
          onOpenAutoFocus={() => { returnFocus.current = document.activeElement as HTMLElement | null; }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (returnFocus.current?.isConnected) returnFocus.current.focus({ preventScroll: true });
          }}
          onPointerDown={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
          onWheel={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}>
          {open ? <ViewerSurface key={model3DPreviewKey(source)} source={source} onThumbnail={onThumbnail} onPreviewError={onPreviewError} /> : null}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
