"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Upload } from "lucide-react";
import { apiClient, getUserFacingErrorMessage } from "@/lib/api-client";
import type { Asset } from "@/lib/api-types";
import type { AigcPipelineRunDetail, AigcV2Node, Model3DGenerationConfig } from "@/lib/aigc/types";
import {
  effectiveModel3DReferenceSources, model3DReferenceError, model3DReferenceKey, model3DReferenceRole,
  isModel3DAsset, MODEL3D_ASSET_FORMATS, SEED3D_FACE_RANGES, SEED3D_FILE_FORMATS,
  SEED3D_GEOMETRY_QUALITIES, SEED3D_MESH_PORT, SEED3D_MODE_LABELS, SEED3D_REFERENCE_ROLES,
  SEED3D_TASK_MODES, SEED3D_TEXTURE_RESOLUTIONS, seed3DFaceError, seed3DTaskMode, switchSeed3DTaskMode,
  type Seed3DReferenceRole, type Seed3DTaskMode
} from "@/lib/aigc/model3d-generation-contract";
import { getAigcConnectionValidationError } from "@/lib/aigc/connection-validation";
import { AIGC_SELECTABLE_MEDIA_ASSETS_QUERY_KEY as assetQueryKey, isSelectableMediaAsset } from "@/lib/aigc/media-assets";
import { AIGC_MEDIA_ACCEPT, detectAigcMediaFileKind } from "@/lib/aigc/media-validation";
import { getAssetContentUrlById } from "@/lib/asset-display";
import { projectAigcModalityRunResult } from "@/lib/aigc/result-projection";
import { AigcMediaAssetDialog, mediaAssetName } from "./aigc-media-asset-dialog";
import { AigcReferenceMediaPreview } from "./aigc-reference-media-preview";
import { useAigcEditorStore, useAigcEditorStoreApi } from "./providers/aigc-editor-store-provider";

type Model3DGenerationNode = Extract<AigcV2Node, { type: "model3d_generation" }>;
const roleLabels: Record<Seed3DReferenceRole, string> = {
  front_view: "主视图", back_view: "后视图", left_view: "左视图",
  right_view: "右视图", top_view: "顶视图", bottom_view: "底视图"
};
async function fetchAssets() {
  const [project, tools] = await Promise.all([apiClient.listAssets(), apiClient.listToolAssets()]);
  return [...new Map([...project, ...tools].map((asset) => [asset.id, asset])).values()];
}

export function AigcModel3DGenerationSettings({ node, readOnly = false }: {
  node: Model3DGenerationNode; readOnly?: boolean;
}) {
  const store = useAigcEditorStoreApi();
  const [modeError, setModeError] = useState<string | null>(null);
  const taskMode = seed3DTaskMode(node.config);
  const whiteMesh = taskMode === "image_to_mesh";
  const retexture = taskMode === SEED3D_MESH_PORT;
  const detailAvailable = ["high", "xhigh", "ultra"].includes(node.config.geometry_quality);
  const [minFace, maxFace] = SEED3D_FACE_RANGES[node.config.geometry_quality];
  const faceError = seed3DFaceError(node.config);
  function update(patch: Partial<Model3DGenerationConfig>) {
    const latest = store.getState().definition.nodes.find((candidate) => candidate.id === node.id);
    if (!readOnly && latest?.type === "model3d_generation") store.getState().updateNodeConfig(node.id, { ...latest.config, ...patch });
  }
  function changeMode(nextMode: Seed3DTaskMode) {
    const state = store.getState();
    const latest = state.definition.nodes.find((candidate) => candidate.id === node.id);
    if (readOnly || latest?.type !== "model3d_generation") return;
    const config = switchSeed3DTaskMode(latest.config, nextMode);
    const meshEdge = state.definition.edges.find((edge) => edge.targetNodeId === node.id && edge.targetHandle === SEED3D_MESH_PORT);
    if (nextMode === SEED3D_MESH_PORT && meshEdge && getAigcConnectionValidationError(
      { source: meshEdge.sourceNodeId, sourceHandle: meshEdge.sourceHandle, target: node.id, targetHandle: SEED3D_MESH_PORT },
      state.definition.nodes.map((item) => item.id === node.id ? { ...latest, config } : item),
      state.definition.edges.filter((edge) => edge.id !== meshEdge.id)
    ) === "cycle") {
      setModeError("恢复白模连线会形成环路。请先移除这条连线。");
      return;
    }
    setModeError(null);
    state.updateNodeConfig(node.id, config);
  }
  return <fieldset disabled={readOnly} aria-label="3D 模型生成参数" className="min-w-0 space-y-2 text-xs">
    <div className="flex flex-wrap items-center gap-3">
      <span>Seed3D 3.0</span>
      <label>任务模式
        <select aria-label="任务模式" className="nodrag ml-2 rounded border border-border bg-background p-1.5"
          value={taskMode} onChange={(event) => changeMode(event.target.value as Seed3DTaskMode)}>
          {SEED3D_TASK_MODES.map((mode) => <option key={mode} value={mode}>{SEED3D_MODE_LABELS[mode]}</option>)}
        </select>
      </label>
      {!retexture ? <label>几何质量
        <select aria-label="几何质量" className="nodrag ml-2 rounded border border-border bg-background p-1.5"
          value={node.config.geometry_quality} onChange={(event) => update({ geometry_quality: event.target.value as Model3DGenerationConfig["geometry_quality"] })}>
          {SEED3D_GEOMETRY_QUALITIES.map((quality) => <option key={quality} value={quality}>{quality}</option>)}
        </select>
      </label> : null}
      {!whiteMesh ? <label>纹理分辨率
        <select aria-label="纹理分辨率" className="nodrag ml-2 rounded border border-border bg-background p-1.5"
          value={node.config.texture_resolution} onChange={(event) => update({ texture_resolution: event.target.value as Model3DGenerationConfig["texture_resolution"] })}>
          {SEED3D_TEXTURE_RESOLUTIONS.map((size) => <option key={size}>{size}</option>)}
        </select>
      </label> : null}
      <label>输出格式
        <select aria-label="3D 输出格式" className="nodrag ml-2 rounded border border-border bg-background p-1.5"
          value={node.config.file_format} onChange={(event) => update({ file_format: event.target.value as Model3DGenerationConfig["file_format"] })}>
          {(whiteMesh ? MODEL3D_ASSET_FORMATS : SEED3D_FILE_FORMATS).map((format) => <option key={format} value={format}>{format.toUpperCase()}</option>)}
        </select>
      </label>
    </div>
    {modeError ? <p role="alert" className="text-destructive">{modeError}</p> : null}
    {retexture ? <>
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={node.config.preserve_uv ?? false} onChange={(event) => update({ preserve_uv: event.target.checked })} />
        复用已有 UV
      </label>
      {node.config.preserve_uv ? <p className="text-muted-foreground">若白模没有有效 UV，方舟会重新生成 UV。</p> : null}
    </> : <details key={taskMode} className="nodrag rounded border border-border px-2 py-1.5">
      <summary className="cursor-pointer">高级设置</summary>
      <div className="mt-2 flex flex-wrap items-center gap-3">
        <label>目标面数
          <input type="number" min={minFace} max={maxFace} step={1} value={node.config.face ?? ""}
            aria-invalid={Boolean(faceError)} placeholder="自动" className="ml-2 w-28 rounded border border-border bg-background p-1.5"
            onChange={(event) => {
              const face = event.target.valueAsNumber;
              if (event.target.value === "" || Number.isSafeInteger(face)) update({ face: Number.isSafeInteger(face) ? face : undefined });
            }} />
        </label>
        {detailAvailable ? <label>表面细节
          <select value={node.config.geometry_detail ?? ""} className="ml-2 rounded border border-border bg-background p-1.5"
            onChange={(event) => update({ geometry_detail: (event.target.value || undefined) as Model3DGenerationConfig["geometry_detail"] })}>
            <option value="">默认（微细节）</option>
            <option value="smooth">平滑</option>
            <option value="micro">微细节</option>
          </select>
        </label> : null}
      </div>
    </details>}
    {faceError ? <p role="alert" className="text-destructive">{faceError} 可继续保存草稿。</p> : null}
    <p className="text-muted-foreground">{node.config.file_format === "glb"
      ? "GLB 支持双击预览，也可作为贴纹理输入。"
      : "此格式暂不支持预览，仅支持下载。若需预览或作为贴纹理输入，请选择 GLB。"}</p>
  </fieldset>;
}

export function AigcModel3DGenerationInputs({ node, readOnly, mode, runDetail, runForNode }: {
  node: Model3DGenerationNode; readOnly: boolean; mode: "pipeline" | "template";
  runDetail?: AigcPipelineRunDetail;
  runForNode?: (nodeId: string) => AigcPipelineRunDetail | null;
}) {
  const definition = useAigcEditorStore((state) => state.definition);
  const store = useAigcEditorStoreApi();
  const queryClient = useQueryClient();
  const assets = useQuery({ queryKey: assetQueryKey, queryFn: fetchAssets, enabled: mode === "pipeline" });
  const [error, setError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const busy = useRef(false);
  const scope = useRef<object | null>(null);
  useLayoutEffect(() => {
    scope.current = readOnly ? null : {};
    return () => { scope.current = null; };
  }, [node.id, readOnly, mode]);
  const sources = effectiveModel3DReferenceSources(node, definition.edges);
  const retexture = seed3DTaskMode(node.config) === SEED3D_MESH_PORT;
  const meshEdge = retexture ? definition.edges.find((edge) => edge.targetNodeId === node.id && edge.targetHandle === SEED3D_MESH_PORT) : null;
  const meshAssetId = node.config.local_asset_ids?.mesh_to_texture?.[0] ?? null;
  const meshAssets = retexture ? (assets.data ?? []).filter((asset) =>
    isModel3DAsset(asset) && asset.status === "succeeded" && asset.metadata?.model_format === "glb" &&
    asset.asset_role !== "internal_base" && asset.asset_role !== "internal_layer" &&
    (asset.metadata?.storage_format === "glb" || asset.mime_type === "model/gltf-binary" || asset.metadata?.preview_available === true) &&
    !["external_resources", "ambiguous_glb"].includes(String(asset.metadata?.preview_unavailable_reason ?? ""))
  ) : [];
  const selectedMesh = meshAssets.find((asset) => asset.id === meshAssetId);
  const upstream = sources.some((source) => source.source_type === "edge");
  const issue = model3DReferenceError(node.config, sources);
  function latestNode() {
    if (!scope.current) return null;
    const current = store.getState().definition.nodes.find((candidate) => candidate.id === node.id);
    return current?.type === "model3d_generation" ? current : null;
  }
  function add(ids: string[]) {
    const latest = latestNode();
    if (!latest || mode !== "pipeline" || store.getState().definition.edges.some((edge) =>
      edge.targetNodeId === node.id && edge.targetHandle === "reference_images")) return;
    store.getState().updateNodeConfig(node.id, { ...latest.config, local_asset_ids: { ...latest.config.local_asset_ids,
      reference_images: [...new Set([...latest.config.local_asset_ids?.reference_images ?? [], ...ids])]
    } });
  }
  function edit(key: string, action: "remove" | "previous" | "next") {
    const latest = latestNode();
    if (!latest) return;
    const refs = effectiveModel3DReferenceSources(latest, store.getState().definition.edges);
    const index = refs.findIndex((source) => model3DReferenceKey(source) === key);
    if (index < 0) return;
    if (action === "remove") {
      const source = refs[index];
      if (source.source_type === "edge") store.getState().removeEdge(source.edge.id);
      else store.getState().updateNodeConfig(node.id, { ...latest.config,
        local_asset_ids: { ...latest.config.local_asset_ids, reference_images: latest.config.local_asset_ids?.reference_images?.filter((id) => id !== source.asset_id) } });
      return;
    }
    const next = index + (action === "previous" ? -1 : 1);
    if (next < 0 || next >= refs.length) return;
    [refs[index], refs[next]] = [refs[next], refs[index]];
    store.getState().updateNodeConfig(node.id, { ...latest.config, ...(refs[0].source_type === "edge"
      ? { reference_image_order: refs.map((source) => source.source_type === "edge" ? source.edge.id : "") }
      : { local_asset_ids: { ...latest.config.local_asset_ids, reference_images: refs.map((source) => source.source_type === "local" ? source.asset_id : "") } }) });
  }
  function setMesh(assetId: string | null) {
    const latest = latestNode();
    if (!latest || mode !== "pipeline" || seed3DTaskMode(latest.config) !== SEED3D_MESH_PORT) return;
    store.getState().updateNodeConfig(node.id, { ...latest.config, local_asset_ids: {
      ...latest.config.local_asset_ids, mesh_to_texture: assetId ? [assetId] : []
    } });
  }
  async function upload(files: File[]) {
    if (busy.current || !scope.current || mode !== "pipeline" || upstream) return;
    const token = scope.current;
    busy.current = true;
    setUploading(true);
    setError(null);
    try {
      for (const file of files) {
        if (scope.current !== token) break;
        if (detectAigcMediaFileKind(file) !== "image") { setError("参考素材仅支持图片。"); continue; }
        const asset = await apiClient.uploadAigcMedia("image", file, { filename: file.name, mimeType: file.type });
        queryClient.setQueryData<Asset[]>(assetQueryKey, (current = []) => [asset, ...current.filter((item) => item.id !== asset.id)]);
        if (scope.current === token) add([asset.id]);
      }
    } catch (cause) {
      if (scope.current === token) setError(getUserFacingErrorMessage(cause));
    } finally { busy.current = false; if (scope.current === token) setUploading(false); }
  }
  return <section aria-label="3D 模型生成" className="nodrag min-w-0 space-y-3" data-model-input-port="reference_images">
    {retexture ? <div className="space-y-2 rounded border border-border p-3" data-model-input-port={SEED3D_MESH_PORT}>
      <p className="text-xs font-medium">白模 GLB</p>
      <p className="break-words text-xs text-muted-foreground">{meshEdge
        ? `使用上游 3D 模型${meshAssetId ? "，断开后恢复备用素材" : ""}。`
        : selectedMesh ? mediaAssetName(selectedMesh) : meshAssetId
          ? assets.isPending ? "正在检查白模资产…" : "已选白模不可用，请重新选择。"
          : "请选择素材库中的 GLB，或连接画布中的 3D 模型节点。"}</p>
      <div className="flex flex-wrap items-center gap-2">
        {!readOnly && !meshEdge && mode === "pipeline" ? <>
          <AigcMediaAssetDialog kind="model3d" label="白模 GLB" compact currentAssetId={meshAssetId}
            isLoading={assets.isPending} assets={meshAssets} onSelect={setMesh} />
          {meshAssetId ? <button className="text-xs" type="button" onClick={() => setMesh(null)}>移除白模</button> : null}
        </> : null}
        {!readOnly && meshEdge ? <button className="text-xs" type="button" onClick={() => store.getState().removeEdge(meshEdge.id)}>断开白模连线</button> : null}
      </div>
      <p className="text-xs text-muted-foreground">GLB 须小于 200 MB，建议 300 面至 200 万面。方舟会忽略输入自带的纹理。</p>
    </div> : null}
    <p className="text-xs font-medium">参考素材 · {sources.length}/6</p>
    <div className="grid max-h-72 grid-cols-2 gap-2 overflow-y-auto sm:grid-cols-3">
      {sources.map((source, index) => {
        const key = model3DReferenceKey(source);
        const sourceNode = source.source_type === "edge" ? definition.nodes.find((candidate) => candidate.id === source.edge.sourceNodeId) : null;
        const sourceRun = sourceNode ? runForNode?.(sourceNode.id) ?? runDetail : null;
        const projection = sourceNode && sourceRun ? projectAigcModalityRunResult(sourceRun, sourceNode.id, definition) : null;
        const runNode = sourceRun?.nodes.find((candidate) => candidate.node_id === sourceNode?.id);
        const assetResult = runNode && ["succeeded", "reused"].includes(runNode.status)
          ? runNode.result.assets.find((asset) => asset.available && asset.mime_type?.startsWith("image/")) : undefined;
        const sourceIsLocal = sourceNode?.type === "image" && !definition.edges.some((edge) => edge.targetNodeId === sourceNode.id);
        const assetId = source.source_type === "local" ? source.asset_id : projection?.asset?.available
          ? projection.asset.asset_id : assetResult?.asset_id ?? (sourceIsLocal ? sourceNode.config.asset_id : null);
        const asset = assets.data?.find((candidate) => candidate.id === assetId);
        const label = `参考图片${index + 1}`;
        return <div key={key} data-model3d-reference-key={key} className="min-w-0 rounded border border-border p-2">
          <AigcReferenceMediaPreview kind="image" src={assetId ? getAssetContentUrlById(assetId) : null}
            title={asset ? mediaAssetName(asset) : label} className="h-20 w-full" />
          <p className="my-1 text-xs">{label}{source.source_type === "edge" ? " · 上游" : ""}</p>
          <select aria-label={`${label}视角`} disabled={readOnly} className="w-full rounded border border-border bg-background p-1 text-xs"
            value={model3DReferenceRole(node.config, source, sources.length) ?? ""}
            onChange={(event) => {
              const latest = latestNode();
              if (!latest) return;
              const roles = { ...latest.config.reference_image_roles };
              if (event.target.value) roles[key] = event.target.value as Seed3DReferenceRole;
              else delete roles[key];
              store.getState().updateNodeConfig(node.id, { ...latest.config, reference_image_roles: roles });
            }}>
            <option value="">请选择视角</option>
            {SEED3D_REFERENCE_ROLES.map((role) => <option key={role} value={role}>{roleLabels[role]}</option>)}
          </select>
          {!readOnly ? <div className="mt-1 flex flex-wrap gap-2 text-xs">
            <button aria-label={`前移${label}`} disabled={index === 0} onClick={() => edit(key, "previous")}>前移</button>
            <button aria-label={`后移${label}`} disabled={index === sources.length - 1} onClick={() => edit(key, "next")}>后移</button>
            <button aria-label={`移除${label}`} onClick={() => edit(key, "remove")}>{source.source_type === "edge" ? "断开" : "移除"}</button>
          </div> : null}
        </div>;
      })}
    </div>
    {upstream ? <p className="text-xs text-muted-foreground">使用上游图片，本地备用图片已保留，全部断开后恢复。可调整上游顺序及视角。</p> : null}
    {!readOnly && !upstream && mode === "pipeline" ? <div className="flex flex-wrap gap-2">
      <label className="inline-flex h-8 cursor-pointer items-center gap-2 rounded border border-border px-3 text-xs">
        <Upload className="size-3.5" />{uploading ? "上传中…" : "本地上传"}
        <input aria-label="本地上传参考图片" type="file" multiple accept={AIGC_MEDIA_ACCEPT.image} disabled={uploading} className="sr-only"
          onChange={(event) => { void upload(Array.from(event.target.files ?? [])); event.target.value = ""; }} />
      </label>
      <AigcMediaAssetDialog kind="image" label="参考图片" compact currentAssetId={null} isLoading={assets.isPending}
        assets={(assets.data ?? []).filter((asset) => isSelectableMediaAsset(asset, "image"))} onSelectMany={add} />
    </div> : null}
    {mode === "template" ? <p className="text-xs text-muted-foreground">模板不保存具体素材，创建画布后可添加图片。</p> : null}
    <p className="text-xs text-muted-foreground">单图默认主视图；多图需逐张指定不同视角且包含主视图。换序不会改变视角。</p>
    <p className="text-xs text-muted-foreground">每张图片 300–6000px，宽高比 0.4–2.5，严格小于 30MB，不自动裁切。</p>
    {issue ? <p role="status" className="text-xs text-muted-foreground">{issue} 可继续保存草稿。</p> : null}
    {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
    {assets.isError ? <p role="status" className="text-xs text-destructive">资产库加载失败，仍可本地上传。</p> : null}
  </section>;
}
