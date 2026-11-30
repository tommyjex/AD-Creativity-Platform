"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ArrowLeft, Expand, ImagePlus, X } from "lucide-react";
import { AigcMediaAssetDialog, mediaAssetName } from "./aigc-media-asset-dialog";
import { useAigcEditorStore, useAigcEditorStoreApi } from "./providers/aigc-editor-store-provider";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { apiClient, getUserFacingErrorMessage } from "@/lib/api-client";
import type { Asset, ReferenceAssetKind } from "@/lib/api-types";
import type { AigcPipelineRunDetail, AigcV2Node, ImageModelConfig, ImagePromptPart } from "@/lib/aigc/types";
import { AIGC_NODE_REGISTRY_BY_TYPE } from "@/lib/aigc/node-registry";
import { AIGC_LOCAL_ASSET_PORTS } from "@/lib/aigc/model-local-inputs";
import { AIGC_MEDIA_ACCEPT, validateAigcMediaFile } from "@/lib/aigc/media-validation";
import { isSelectableMediaAsset } from "@/lib/aigc/media-assets";
import { enableSeedreamAutoRoute, isSeedreamImageInputActive, seedreamImageInputLimit } from "@/lib/aigc/seedream-image";
import { isVideoPortActive, videoInputLimit } from "@/lib/aigc/video-generation";
import { deriveAigcNodeDisplayNames } from "@/lib/aigc/node-display-name";
import { projectAigcEffectiveText, projectAigcModalityRunResult } from "@/lib/aigc/result-projection";
import { getAigcConnectionValidationError } from "@/lib/aigc/connection-validation";
import { getAssetContentUrlById, getSafeAssetContentUrl, getSafePreviewUrl } from "@/lib/asset-display";
import { imagePromptParts, imagePromptText, localImageEntries } from "@/lib/aigc/image-reference-mentions";
import { AigcImageReferencePrompt, dismissImageReferenceMenu, type ImageReferenceChoice } from "./aigc-image-reference-prompt";
import { createClientId } from "@/lib/client-id";

function useSelectableAssets(kind: ReferenceAssetKind, enabled: boolean) {
  return useQuery({
    enabled,
    queryKey: ["aigc", `selectable-${kind}-assets`],
    queryFn: async () => {
      const [project, tools] = await Promise.all([apiClient.listAssets(), apiClient.listToolAssets()]);
      return [...new Map([...project, ...tools].filter((asset) => isSelectableMediaAsset(asset, kind)).map((asset) => [asset.id, asset])).values()];
    }
  });
}

function assetPreview(id: string, asset?: Asset) {
  return (asset ? getSafePreviewUrl(asset) : null) ?? getSafeAssetContentUrl(getAssetContentUrlById(id));
}

export function modelLocalInputPorts(node: AigcV2Node, edges: Parameters<typeof isSeedreamImageInputActive>[2]) {
  return (AIGC_NODE_REGISTRY_BY_TYPE.get(node.type)?.inputs ?? []).filter((port) => {
    if (node.type === "video_generation") return isVideoPortActive(port, node.config.generation_mode);
    if (node.type === "image_to_image") return isSeedreamImageInputActive(node, port.id, edges);
    return true;
  });
}

export function AigcModelLocalInputs({
  node, readOnly, mode, runDetail, compact = false
}: {
  node: AigcV2Node;
  readOnly: boolean;
  mode: "pipeline" | "template";
  runDetail?: AigcPipelineRunDetail;
  compact?: boolean;
}) {
  const definition = useAigcEditorStore((state) => state.definition);
  const store = useAigcEditorStoreApi();
  const names = deriveAigcNodeDisplayNames(definition.nodes);
  const ports = modelLocalInputPorts(compact && node.type === "image_to_image"
    ? { ...node, config: enableSeedreamAutoRoute(node.config) } : node, definition.edges);
  const config = node.config as { local_prompt?: string | null; local_asset_ids?: Record<string, string[]> };
  const imageConfig = node.type === "image_to_image" || node.type === "text_to_image" ? node.config : null;
  const supportsMentions = Boolean(imageConfig && (node.type === "text_to_image" ||
    (node.type === "image_to_image" && !["layer_decomposition", "image_edit"].includes(node.config.operation ?? ""))));
  const imageAssets = useSelectableAssets("image", mode === "pipeline" && supportsMentions);
  const [expanded, setExpanded] = useState(false);
  function prompt(value: string, parts?: ImagePromptPart[]) {
    if (readOnly) return;
    const latest = store.getState().definition.nodes.find((item) => item.id === node.id);
    if (latest && (latest.type === "llm" || latest.type === "text_to_image" ||
      latest.type === "image_to_image" || latest.type === "video_generation")) {
      const config = compact && latest.type === "image_to_image"
        ? enableSeedreamAutoRoute(latest.config) : latest.config;
      store.getState().updateNodeConfig(node.id, { ...config, local_prompt: value,
        ...(latest.type === "image_to_image" || latest.type === "text_to_image" ? {
          local_prompt_parts: parts?.some((part) => part.type === "reference") ? parts : undefined
        } : {})
      });
    }
  }
  function sources(port: string) {
    return definition.edges.filter((edge) => edge.targetNodeId === node.id && edge.targetHandle === port)
      .flatMap((edge) => {
        const source = definition.nodes.find((item) => item.id === edge.sourceNodeId);
        const error = getAigcConnectionValidationError({
          source: edge.sourceNodeId, sourceHandle: edge.sourceHandle,
          target: edge.targetNodeId, targetHandle: edge.targetHandle
        }, definition.nodes, definition.edges.filter((item) => item.id !== edge.id));
        return source && !error ? [{ source, edge }] : [];
      });
  }
  function sourcePreview(source: AigcV2Node, port: string) {
        const projection = runDetail ? source.type === "text"
          ? projectAigcEffectiveText(runDetail, definition, source.id)
          : projectAigcModalityRunResult(runDetail, source.id, definition) : null;
        const sourceRun = runDetail?.nodes.find((item) => item.node_id === source.id);
        const successful = sourceRun && ["succeeded", "reused"].includes(sourceRun.status);
        const resultAsset = successful ? sourceRun.result.assets.find((asset) => asset.available &&
          (port === "prompt" ? false : asset.mime_type == null ||
            asset.mime_type.startsWith(ports.find((item) => item.id === port)?.type === "video_asset" ? "video/" :
              ports.find((item) => item.id === port)?.type === "audio_asset" ? "audio/" : "image/"))) : null;
        const text = projection?.text ?? (successful ? sourceRun.result.text : null) ?? (source.type === "text" &&
          !definition.edges.some((edge) => edge.targetNodeId === source.id && edge.targetHandle === "text")
          ? source.config.text : null);
        const assetId = projection?.asset?.available ? projection.asset.asset_id : resultAsset?.asset_id ??
          ("asset_id" in source.config && !definition.edges.some((edge) => edge.targetNodeId === source.id)
            ? source.config.asset_id : null);
        const assetUrl = getSafeAssetContentUrl(projection?.downloadUrl ?? resultAsset?.download_url ??
          (assetId ? getAssetContentUrlById(assetId) : null));
        return { text, assetId, assetUrl };
  }
  const referencesEnabled = supportsMentions && ports.some((port) => port.id === "image");
  const wiredImages = referencesEnabled ? sources("image") : [];
  const imageChoices: ImageReferenceChoice[] = !referencesEnabled ? [] : wiredImages.length
    ? wiredImages.map(({ source, edge }) => {
      const { assetId, assetUrl } = sourcePreview(source, "image");
      const asset = imageAssets.data?.find((item) => item.id === assetId);
      return { key: `edge:${edge.id}`, name: asset ? mediaAssetName(asset) :
        names.get(source.id)?.displayName || source.id,
      preview: assetId ? assetPreview(assetId, asset) ?? assetUrl : assetUrl };
    })
    : localImageEntries(imageConfig?.local_asset_ids?.image ?? [], imageConfig?.local_image_slots).map(({ id, slot }) => {
      const asset = imageAssets.data?.find((item) => item.id === id);
      return { key: `local:${slot}`, name: asset ? mediaAssetName(asset) : `资产 ${id}`, preview: assetPreview(id, asset) };
    });
  function wiredPreview(port: string) {
    return <div className="space-y-2 rounded-md border border-border bg-secondary/20 p-3 text-xs" data-testid={`model-wired-${port}`}>
      <p className="text-muted-foreground">使用连线输入 · 只读，本地输入已保留</p>
      {sources(port).map(({ source, edge }) => {
        const { text, assetId, assetUrl } = sourcePreview(source, port);
        const kind = ports.find((item) => item.id === port)?.type;
        return <div key={edge.id}>
          <p className="font-medium">{names.get(source.id)?.displayName ?? source.id}</p>
          <p className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap break-words text-muted-foreground">
            {text ?? (assetId ? `资产 ${assetId}` : "等待来源运行结果")}
          </p>
          {assetUrl && kind === "image_asset" ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img alt="连线输入图片预览" className="mt-2 h-28 w-full object-contain" src={assetUrl} />
          ) : assetUrl && kind === "video_asset" ? <video aria-label="连线输入视频预览" controls
            className="nodrag nowheel mt-2 max-h-36 w-full object-contain" preload="metadata" src={assetUrl} />
            : assetUrl && kind === "audio_asset" ? <audio aria-label="连线输入音频预览" controls className="nodrag nowheel mt-2 w-full" preload="metadata" src={assetUrl} /> : null}
        </div>;
      })}
    </div>;
  }
  const promptPort = ports.find((port) => port.id === "prompt");
  const wiredPrompt = sources("prompt").length > 0;
  const placeholder = compact ? node.type === "image_to_image" && node.config.operation === "layer_decomposition"
    ? "描述要拆出的元素，留空则自动识别" : "描述你想生成的画面，或说明要怎样修改参考图"
    : "直接填写提示词，或连接上游文本节点";
  const promptParts = imageConfig ? imagePromptParts(imageConfig) : [];
  function mentionEditor(isExpanded: boolean) {
    return <AigcImageReferencePrompt id={`model-local-prompt-${node.id}${isExpanded ? "-expanded" : ""}`}
      label={isExpanded ? "模型提示词放大编辑器" : "提示词"} owner={node.id} readOnly={readOnly}
      placeholder={placeholder} parts={promptParts} choices={imageChoices}
      onChange={(parts) => prompt(imagePromptText(parts), parts)}
      className={isExpanded ? "min-h-[40dvh] rounded-md border border-border px-3 py-2" :
        compact ? "min-h-20 py-2" : "min-h-24 rounded-md border border-border px-3 py-2"} />;
  }
  const editorEnabled = supportsMentions || Boolean(imageConfig?.local_prompt_parts?.length);
  const promptInput = promptPort ? <div data-model-input-port="prompt">
      <div className="mb-1.5 flex items-center justify-between">
        <Label htmlFor={`model-local-prompt-${node.id}`}>提示词</Label>
        {!wiredPrompt ? <Button aria-label="放大模型提示词" className="h-6 w-6" size="icon" variant="ghost" onClick={() => setExpanded(true)}>
          <Expand className="h-3 w-3" />
        </Button> : null}
      </div>
      {wiredPrompt ? wiredPreview("prompt") : editorEnabled ? mentionEditor(false) : <Textarea
        id={`model-local-prompt-${node.id}`} className={compact
          ? "min-h-20 resize-y border-0 bg-transparent px-0 shadow-none focus-visible:ring-0 dark:bg-transparent"
          : "min-h-24"} readOnly={readOnly}
        value={config.local_prompt ?? ""} onChange={(event) => prompt(event.target.value)}
        placeholder={placeholder}
      />}
      <Dialog open={expanded} onOpenChange={setExpanded}>
        <DialogContent data-model-config-owner={node.id} className="max-h-[90dvh] gap-4 overflow-y-auto p-4 sm:max-w-3xl sm:p-6"
          onEscapeKeyDown={(event) => {
            if (dismissImageReferenceMenu(`model-local-prompt-${node.id}-expanded`)) event.preventDefault();
          }}
          onInteractOutside={(event) => {
            if (event.target instanceof Element && event.target.closest("[data-image-reference-menu]")) event.preventDefault();
          }}>
          <DialogHeader><DialogTitle>模型提示词</DialogTitle><DialogDescription>修改自动保存到当前节点。</DialogDescription></DialogHeader>
          {wiredPrompt ? wiredPreview("prompt") : editorEnabled ? mentionEditor(true) :
            <Textarea aria-label="模型提示词放大编辑器" className="min-h-[40dvh]" readOnly={readOnly}
              value={config.local_prompt ?? ""} onChange={(event) => prompt(event.target.value)} />}
        </DialogContent>
      </Dialog>
    </div> : null;
  return <div className={compact ? "space-y-3" : "space-y-4"}>
    {!compact ? promptInput : null}
    {ports.filter((port) => port.id !== "prompt").map((port) => {
      const label = compact && port.id === "image" && node.type === "image_to_image"
        ? node.config.operation === "layer_decomposition" ? "源图" : "参考图"
        : port.label;
      return <div key={port.id} data-model-input-port={port.id}>
      <Label>{label}</Label>
      {port.id === "image" && wiredImages.length ? <div data-testid="model-wired-image" className="mt-1.5 space-y-1.5">
        <p className="text-xs text-muted-foreground">使用连线输入 · 只读，本地输入已保留</p>
        <div className="flex max-h-36 flex-wrap gap-2 overflow-y-auto">{imageChoices.map((choice, index) =>
          <ReferenceThumbnail key={choice.key} title={choice.name} preview={choice.preview} index={index} numbered />)}</div>
      </div> : sources(port.id).length ? wiredPreview(port.id) :
        AIGC_LOCAL_ASSET_PORTS[node.type]?.[port.id] ? <LocalAssetPort
          nodeId={node.id} port={port.id} label={label} readOnly={readOnly} mode={mode} compact={compact}
          ids={config.local_asset_ids?.[port.id] ?? []}
          numbered={referencesEnabled && port.id === "image"}
          limit={node.type === "video_generation" ? videoInputLimit(node, port) :
            node.type === "image_to_image" ? seedreamImageInputLimit(node, port) : AIGC_LOCAL_ASSET_PORTS[node.type][port.id]}
          kind={port.type === "video_asset" ? "video" : port.type === "audio_asset" ? "audio" : "image"}
        /> : <p className="mt-1 text-xs text-muted-foreground">通过专用图层工作流连接输入。</p>}
    </div>;
    })}
    {compact ? promptInput : null}
  </div>;
}

function ReferenceThumbnail({ title, preview, index, numbered, children }: {
  title: string; preview: string | null; index: number; numbered: boolean; children?: React.ReactNode;
}) {
  return <div className="group relative grid h-14 w-14 place-items-center rounded-lg border border-white/10 bg-card" title={title}>
    {preview ? (
      // eslint-disable-next-line @next/next/no-img-element
      <img alt={title} className="absolute inset-0 h-full w-full rounded-lg object-contain" loading="lazy" src={preview} />
    ) : <span className="text-xs text-muted-foreground">{index + 1}</span>}
    {numbered ? <span className="absolute left-0 top-0 rounded-br bg-black/80 px-1 text-[10px] leading-4 text-emerald-200">图{index + 1}</span> : null}
    {children}
  </div>;
}

function LocalAssetPort({ nodeId, port, label, ids, limit, kind, readOnly, mode, compact, numbered }: {
  nodeId: string; port: string; label: string; ids: string[]; limit: number;
  kind: ReferenceAssetKind; readOnly: boolean; mode: "pipeline" | "template";
  compact: boolean;
  numbered: boolean;
}) {
  const store = useAigcEditorStoreApi();
  const queryClient = useQueryClient();
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const assets = useSelectableAssets(kind, mode === "pipeline");
  function update(transform: (current: { id: string; slot: string }[]) => { id: string; slot: string }[]) {
    if (readOnly || mode !== "pipeline") return;
    const latest = store.getState().definition.nodes.find((item) => item.id === nodeId);
    if (!latest || !AIGC_LOCAL_ASSET_PORTS[latest.type]?.[port]) return;
    const inputs = (latest.config as { local_asset_ids?: Record<string, string[]> }).local_asset_ids ?? {};
    // Upload completion uses the current config, never the opening render's draft.
    const config = compact && latest.type === "image_to_image"
      ? enableSeedreamAutoRoute(latest.config) : latest.config;
    const tracksSlots = port === "image" && (latest.type === "image_to_image" || latest.type === "text_to_image");
    const next = transform(localImageEntries(inputs[port] ?? [], tracksSlots ? (config as ImageModelConfig).local_image_slots : undefined));
    store.getState().updateNodeConfig(nodeId, { ...config,
      local_asset_ids: { ...inputs, [port]: next.map(({ id }) => id) },
      ...(tracksSlots ? { local_image_slots: next.map(({ slot }) => slot) } : {})
    } as AigcV2Node["config"]);
  }
  function add(id: string) {
    update((current) => {
      const entry = { id, slot: createClientId() };
      return limit === 1 ? [entry] : [...current, entry].slice(0, limit);
    });
  }
  async function upload(file: File | undefined) {
    if (!file || readOnly || uploading) return;
    const message = validateAigcMediaFile(kind, file);
    if (message) { setError(message); return; }
    setUploading(true);
    setError(null);
    try {
      const asset = await apiClient.uploadAigcMedia(kind, file, { filename: file.name, mimeType: file.type });
      queryClient.setQueryData<Asset[]>(["aigc", `selectable-${kind}-assets`], (current = []) => [asset, ...current.filter((item) => item.id !== asset.id)]);
      add(asset.id);
      void queryClient.invalidateQueries({ queryKey: ["aigc", "media-validation-assets"] });
    } catch (cause) { setError(getUserFacingErrorMessage(cause)); }
    finally { setUploading(false); }
  }
  if (mode === "template") return <p className="mt-1 text-xs text-muted-foreground">模板不保存具体素材。创建画布实例后选择或上传。</p>;
  if (compact) return <div className="mt-1.5 space-y-1.5">
    <div className="flex max-h-36 flex-wrap items-center gap-2 overflow-y-auto">
      {ids.map((id, index) => {
        const asset = assets.data?.find((item) => item.id === id);
        const title = asset ? mediaAssetName(asset) : `参考图 ${index + 1}`;
        return <ReferenceThumbnail key={`${id}:${index}`} title={title} preview={assetPreview(id, asset)} index={index} numbered={numbered}>
          {!readOnly ? <>
            <button type="button" aria-label={`移除${label}${index + 1}`} className="absolute right-0 top-0 rounded-bl bg-black/75 p-1 hover:bg-black"
              onClick={() => update((current) => current.filter((_, position) => position !== index))}><X className="size-3" /></button>
            {index > 0 && limit > 1 ? <button type="button" aria-label={`前移${label}${index + 1}`} className="absolute bottom-0 left-0 rounded-tr bg-black/75 p-1 hover:bg-black"
              onClick={() => update((current) => { const next = [...current]; [next[index - 1], next[index]] = [next[index], next[index - 1]]; return next; })}><ArrowLeft className="size-3" /></button> : null}
          </> : null}
        </ReferenceThumbnail>;
      })}
      {!readOnly && (ids.length < limit || limit === 1) ? <>
        <label className="relative flex h-14 w-14 cursor-pointer flex-col items-center justify-center gap-0.5 rounded-lg border border-dashed border-white/20 text-[10px] text-muted-foreground hover:text-foreground focus-within:ring-1 focus-within:ring-primary">
          <ImagePlus aria-hidden="true" className="size-4" />
          {uploading ? "上传中" : ids.length && limit === 1 ? "换一张" : "上传"}
          <input aria-label={`本地上传${label}`} className="sr-only" type="file" accept={AIGC_MEDIA_ACCEPT[kind]} disabled={uploading}
            onChange={(event) => { void upload(event.target.files?.[0]); event.target.value = ""; }} />
        </label>
        <AigcMediaAssetDialog assets={assets.data ?? []} currentAssetId={limit === 1 ? ids[0] ?? null : null}
          isLoading={assets.isPending} kind={kind} label={label} compact
          onSelect={add} />
      </> : null}
    </div>
    {limit === 1 && ids.length > 1 ? <p role="status" className="text-xs text-muted-foreground">拆分只使用一张图片，请移除多余引用，或上传一张图片替换。</p> : null}
    {assets.isError ? <p role="status" className="text-xs text-destructive">资产库加载失败，仍可本地上传。</p> : null}
    {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
  </div>;
  return <div className="mt-1.5">
    {ids.map((id, index) => <div className="mb-1 flex items-center gap-2 text-xs" key={`${id}:${index}`}>
      <span className="min-w-0 flex-1 truncate">{numbered ? `图${index + 1}` : `${index + 1}.`} {assets.data?.find((asset) => asset.id === id) ? mediaAssetName(assets.data.find((asset) => asset.id === id)!) : `资产 ${id}`}</span>
      {!readOnly ? <>
        {index > 0 ? <Button size="sm" variant="ghost" aria-label={`上移${label}${index + 1}`}
          onClick={() => update((current) => { const next = [...current]; [next[index - 1], next[index]] = [next[index], next[index - 1]]; return next; })}>上移</Button> : null}
        <Button size="sm" variant="ghost" aria-label={`移除${label}${index + 1}`}
          onClick={() => update((current) => current.filter((_, position) => position !== index))}>移除</Button>
      </> : null}
    </div>)}
    {!readOnly && (ids.length < limit || limit === 1) ? <>
      <AigcMediaAssetDialog assets={assets.data ?? []} currentAssetId={limit === 1 ? ids[0] ?? null : null}
        isLoading={assets.isPending} kind={kind} label={label}
        onSelect={add} />
      <label className="mt-2 flex h-9 items-center justify-center rounded-md border border-border text-xs">
        {uploading ? "上传中…" : `本地上传${label}`}
        <input aria-label={`本地上传${label}`} className="sr-only" type="file" accept={AIGC_MEDIA_ACCEPT[kind]} disabled={uploading}
          onChange={(event) => { void upload(event.target.files?.[0]); event.target.value = ""; }} />
      </label>
    </> : null}
    {assets.isError ? <p role="status" className="text-xs text-destructive">资产库加载失败，请重试。</p> : null}
    {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
    <p className="mt-1 text-[10px] text-muted-foreground">按端口顺序使用；移除引用不会删除资产。</p>
  </div>;
}
