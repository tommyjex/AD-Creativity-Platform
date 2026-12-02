"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AigcModel3DPreview } from "./aigc-model3d-preview";
import { AigcModel3DViewer } from "./aigc-model3d-viewer";
import { AigcMediaAssetDialog } from "./aigc-media-asset-dialog";
import { useAigcNodeSurfaceActivation } from "./aigc-node-gesture";
import { useAigcEditorStore, useAigcEditorStoreApi } from "./providers/aigc-editor-store-provider";
import { model3DPreviewSource, saveModel3DThumbnail, useModel3DPreview } from "@/lib/aigc/model3d-queries";
import { isModel3DAsset } from "@/lib/aigc/model3d-generation-contract";
import { model3DPreviewUnavailable, type Model3DPreviewSource, type Model3DThumbnail } from "@/lib/aigc/model3d-preview";
import { apiClient } from "@/lib/api-client";
import { getAssetDownloadUrlById } from "@/lib/asset-display";
import type { AigcV2Node } from "@/lib/aigc/types";
import { useCanWrite } from "@/lib/auth/auth-provider";

interface Model3DContext {
  pipelineId: string | null;
  open: (source: Model3DPreviewSource, owner?: string) => void;
  closeOwner: (owner: string) => void;
  onThumbnail?: (thumbnail: Model3DThumbnail) => Promise<void>;
}
const Context = createContext<Model3DContext | null>(null);

export function AigcModel3DIntegrationProvider({ pipelineId, canWrite, children }: {
  pipelineId: string | null; canWrite: boolean; children: ReactNode;
}) {
  const client = useQueryClient();
  const store = useAigcEditorStoreApi();
  const [active, setActive] = useState<{ source: Model3DPreviewSource; owner?: string } | null>(null);
  const activeRef = useRef(active);
  useEffect(() => { activeRef.current = active; }, [active]);
  const writes = useRef(new Map<string, Promise<void>>());
  const onThumbnail = useCallback(async (thumbnail: Model3DThumbnail) => {
    if (!pipelineId || !canWrite) return;
    const key = `${pipelineId}:${thumbnail.assetId}:${thumbnail.contentVersion}:${thumbnail.renderVersion}`;
    let pending = writes.current.get(key);
    if (!pending) {
      pending = saveModel3DThumbnail(client, pipelineId, thumbnail).catch(() => {
        writes.current.delete(key);
        // The local cover remains usable even when persistence is unavailable.
      });
      writes.current.set(key, pending);
    }
    await pending;
  }, [canWrite, client, pipelineId]);
  const open = useCallback((source: Model3DPreviewSource, owner?: string) => setActive({ source, owner }), []);
  const closeOwner = useCallback((owner: string) => setActive((current) => current?.owner === owner ? null : current), []);
  useEffect(() => {
    let revision = store.getState().revision;
    return store.subscribe((state) => {
      const owner = activeRef.current?.owner;
      if (owner && !state.definition.nodes.some((node) => node.id === owner)) setActive(null);
      if (revision !== state.revision) {
        revision = state.revision;
        // A newly selected library asset becomes authorized after autosave.
        // Retry only failed entries, not already loaded covers on other nodes.
        void client.invalidateQueries({
          queryKey: ["aigc", "model3d", pipelineId],
          predicate: (query) => query.state.status === "error"
        });
      }
    });
  }, [client, pipelineId, store]);
  const value = useMemo(() => ({ pipelineId, open, closeOwner, onThumbnail: canWrite ? onThumbnail : undefined }),
    [pipelineId, open, closeOwner, canWrite, onThumbnail]);
  return <Context.Provider value={value}>
    {children}
    {active ? <AigcModel3DViewer key={`${active.source.assetId}:${active.source.contentVersion}`} source={active.source}
      open onOpenChange={(value) => { if (!value) setActive(null); }} onThumbnail={value.onThumbnail} /> : null}
  </Context.Provider>;
}

export function AigcModel3DAssetPreview({ assetId, contentVersion, owner, autoThumbnail = true, className }: {
  assetId: string | null; contentVersion?: string; owner?: string; autoThumbnail?: boolean; className?: string;
}) {
  const context = useContext(Context);
  const host = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === "undefined");
  useEffect(() => {
    if (!host.current) return;
    if (typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting));
    observer.observe(host.current);
    return () => observer.disconnect();
  }, []);
  const query = useModel3DPreview(context?.pipelineId ?? null, assetId, contentVersion);
  const source = query.data ? model3DPreviewSource(query.data) : null;
  const unavailable = !source || Boolean(model3DPreviewUnavailable(source));
  const open = () => { if (source && !unavailable) context?.open(source, owner); };
  const gesture = useAigcNodeSurfaceActivation(open);
  const closeOwner = context?.closeOwner;
  useEffect(() => () => { if (owner) closeOwner?.(owner); }, [owner, assetId, source?.contentVersion, closeOwner]);
  return <div ref={host} className={className ?? "relative h-48 w-full"} data-model3d-asset-id={assetId ?? undefined}>
    {source ? <div {...gesture} className="relative h-full w-full" role="group" aria-label="3D 模型预览"
      onPointerDown={(event) => {
        if (!(event.target instanceof Element && event.target.closest("a,button"))) gesture.onPointerDown(event);
      }}
      onDoubleClickCapture={(event) => {
        if (!(event.target instanceof Element && event.target.closest("a,button"))) gesture.onDoubleClickCapture(event);
      }}
      tabIndex={0} onKeyDown={(event) => {
        if (event.key === "Enter" && event.target === event.currentTarget) { event.preventDefault(); open(); }
      }}>
      <AigcModel3DPreview source={source} visible={visible} autoThumbnail={autoThumbnail}
        onThumbnail={context?.onThumbnail} />
      {!unavailable ? <button type="button" aria-label="查看 3D 模型"
        className="nodrag nopan absolute bottom-2 left-2 rounded bg-card/90 px-2 py-1 text-xs"
        onPointerDown={(event) => event.stopPropagation()} onClick={(event) => { event.stopPropagation(); open(); }}>查看</button> : null}
      {query.data?.archive_url ? <a href={query.data.archive_url} download className="nodrag nopan absolute right-2 top-2 text-xs"
        onPointerDown={(event) => event.stopPropagation()}>原始压缩包</a> : null}
    </div> : <div className="flex h-full flex-col items-center justify-center gap-2 bg-card p-3 text-xs text-muted-foreground" role="status">
      {!assetId ? "尚无 3D 模型，请选择资产或连接生成节点。" : query.isError ? "模型预览信息加载失败" : "正在加载模型预览信息…"}
      {query.isError ? <button className="nodrag" onClick={() => void query.refetch()}>重试预览信息</button> : null}
      {assetId ? <a className="nodrag" href={getAssetDownloadUrlById(assetId) ?? undefined} download>下载模型</a> : null}
    </div>}
  </div>;
}

export function AigcModel3DInputConfig({ node, mode }: {
  node: Extract<AigcV2Node, { type: "model3d" }>; mode: "pipeline" | "template";
}) {
  const canWrite = useCanWrite();
  const update = useAigcEditorStore((state) => state.updateNodeConfig);
  const assets = useQuery({
    queryKey: ["aigc", "selectable-media-assets"], enabled: mode === "pipeline",
    queryFn: async () => {
      const [project, tools] = await Promise.all([apiClient.listAssets(), apiClient.listToolAssets()]);
      return [...new Map([...project, ...tools].map((asset) => [asset.id, asset])).values()];
    }
  });
  return <div className="space-y-3">
    <AigcModel3DAssetPreview assetId={node.config.asset_id} owner={node.id} />
    {mode === "pipeline" && canWrite ? <AigcMediaAssetDialog kind="model3d" label="3D 模型"
      assets={(assets.data ?? []).filter((asset) => isModel3DAsset(asset) && asset.status === "succeeded")}
      currentAssetId={node.config.asset_id} isLoading={assets.isPending}
      onSelect={(id) => update(node.id, { ...node.config, asset_id: id })} /> : null}
    {mode === "template" ? <p className="text-xs text-muted-foreground">模板不保存模型资产，创建画布后可从资产库选择。</p> : null}
  </div>;
}
