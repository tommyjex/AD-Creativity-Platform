"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, Expand, ImagePlus, LoaderCircle, Sparkles, X } from "lucide-react";
import { AigcMediaAssetDialog, mediaAssetName } from "./aigc-media-asset-dialog";
import { useAigcEditorStore, useAigcEditorStoreApi } from "./providers/aigc-editor-store-provider";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { apiClient, getUserFacingErrorMessage } from "@/lib/api-client";
import type { Asset, ReferenceAssetKind } from "@/lib/api-types";
import type { AigcPipelineRunDetail, AigcV2Node, ImageModelConfig, ImagePromptPart, VideoReferencePort } from "@/lib/aigc/types";
import { AIGC_NODE_REGISTRY_BY_TYPE } from "@/lib/aigc/node-registry";
import { AIGC_LOCAL_ASSET_PORTS } from "@/lib/aigc/model-local-inputs";
import { AIGC_MEDIA_ACCEPT, detectAigcMediaFileKind, validateAigcMediaFile } from "@/lib/aigc/media-validation";
import { getSelectableMediaAssetKind, isSelectableMediaAsset } from "@/lib/aigc/media-assets";
import { enableSeedreamAutoRoute, isSeedreamImageInputActive, seedreamImageInputLimit } from "@/lib/aigc/seedream-image";
import {
  isVideoPortActive, localVideoEntries, videoInputLimit, videoMediaInventory, videoPromptParts, videoPromptText
} from "@/lib/aigc/video-generation";
import { videoOptimizationReferenceTitle } from "@/lib/aigc/video-prompt-optimization";
import { effectiveValidationInput } from "@/lib/aigc/validation-inputs";
import { deriveAigcNodeDisplayNames } from "@/lib/aigc/node-display-name";
import { projectAigcEffectiveText, projectAigcModalityRunResult } from "@/lib/aigc/result-projection";
import { getAigcConnectionValidationError } from "@/lib/aigc/connection-validation";
import { getAssetContentUrlById, getSafeAssetContentUrl, getSafePreviewUrl } from "@/lib/asset-display";
import { imagePromptParts, imagePromptText, localImageEntries } from "@/lib/aigc/image-reference-mentions";
import {
  buildLocalImagePromptOptimizationRequest,
  decodeImagePrompt,
  encodeImagePrompt,
  imagePromptOptimizationInput,
  supportsImagePromptOptimization
} from "@/lib/aigc/image-prompt-optimization";
import { AigcImageReferencePrompt, dismissImageReferenceMenu, type ImageReferenceChoice } from "./aigc-image-reference-prompt";
import { AigcReferenceMediaPreview } from "./aigc-reference-media-preview";
import { AigcVideoPromptOptimization } from "./aigc-video-prompt-optimization";
import { createClientId } from "@/lib/client-id";
import { AigcAudioGenerationInputs } from "./aigc-audio-generation-config";

function videoReferencePort(port: string): port is VideoReferencePort {
  return port === "reference_images" || port === "reference_videos" || port === "reference_audios";
}

type VideoCard = ImageReferenceChoice & {
  kind: ReferenceAssetKind;
  label: string;
  wired: boolean;
};

const assetQueryKey = ["aigc", "selectable-media-assets"] as const;
async function fetchSelectableAssets() {
  const [project, tools] = await Promise.all([apiClient.listAssets(), apiClient.listToolAssets()]);
  return [...new Map([...project, ...tools].map((asset) => [asset.id, asset])).values()];
}
const selectAssetsByKind = {
  image: (assets: Asset[]) => assets.filter((asset) => isSelectableMediaAsset(asset, "image")),
  video: (assets: Asset[]) => assets.filter((asset) => isSelectableMediaAsset(asset, "video")),
  audio: (assets: Asset[]) => assets.filter((asset) => isSelectableMediaAsset(asset, "audio"))
};

function useSelectableAssets(kind: ReferenceAssetKind, enabled: boolean) {
  return useQuery({
    enabled,
    queryKey: assetQueryKey,
    queryFn: fetchSelectableAssets,
    select: selectAssetsByKind[kind]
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
  node, ...props
}: {
  node: AigcV2Node;
  readOnly: boolean;
  mode: "pipeline" | "template";
  runDetail?: AigcPipelineRunDetail;
  compact?: boolean;
}) {
  return node.type === "audio_generation"
    ? <AigcAudioGenerationInputs node={node} {...props} />
    : <ModelLocalInputs node={node} {...props} />;
}

function ModelLocalInputs({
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
  const isVideo = node.type === "video_generation";
  const videoMedia = isVideo ? videoMediaInventory(definition, node) : [];
  const supportsMentions = Boolean(imageConfig && (node.type === "text_to_image" ||
    (node.type === "image_to_image" && !["layer_decomposition", "image_edit"].includes(node.config.operation ?? ""))));
  const imageAssets = useSelectableAssets("image", mode === "pipeline" &&
    (supportsMentions || (isVideo && ports.some((port) => port.type === "image_asset"))));
  const videoAssets = useSelectableAssets("video", mode === "pipeline" && isVideo && ports.some((port) => port.type === "video_asset"));
  const audioAssets = useSelectableAssets("audio", mode === "pipeline" && isVideo && ports.some((port) => port.type === "audio_asset"));
  const [expanded, setExpanded] = useState(false);
  const expandButton = useRef<HTMLButtonElement>(null);
  const expandedMenuPortal = useRef<HTMLDivElement>(null);
  const [optimizing, setOptimizing] = useState(false);
  const [optimizationMessage, setOptimizationMessage] = useState<string | null>(null);
  const optimizationRequest = useRef<AbortController | null>(null);
  const currentView = useRef({ readOnly, runDetail, compact });
  useLayoutEffect(() => {
    currentView.current = { readOnly, runDetail, compact };
  }, [readOnly, runDetail, compact]);
  useEffect(() => () => {
    optimizationRequest.current?.abort();
  }, [node.id]);
  function prompt(value: string, parts?: ImagePromptPart[]) {
    if (readOnly) return;
    const currentDefinition = store.getState().definition;
    const latest = currentDefinition.nodes.find((item) => item.id === node.id);
    if (latest && (latest.type === "llm" || latest.type === "text_to_image" ||
      latest.type === "image_to_image" || latest.type === "video_generation")) {
      if (latest.type === "video_generation" && effectiveValidationInput(currentDefinition, latest, "prompt").wired) return;
      const config = compact && latest.type === "image_to_image"
        ? enableSeedreamAutoRoute(latest.config) : latest.config;
      store.getState().updateNodeConfig(node.id, { ...config, local_prompt: value,
        ...(latest.type === "image_to_image" || latest.type === "text_to_image" || latest.type === "video_generation" ? {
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
  const videoCards = new Map<string, VideoCard[]>();
  const videoChoices: VideoCard[] = [];
  const videoReferenceTitles = new Map<string, string>();
  const assetsByKind = { image: imageAssets.data, video: videoAssets.data, audio: audioAssets.data };
  for (const item of videoMedia) {
    if (mode === "template" && !item.edge) continue;
    const source = item.edge && definition.nodes.find((candidate) => candidate.id === item.edge?.sourceNodeId);
    const projection = source ? sourcePreview(source, item.port) : null;
    const assetId = projection?.assetId ?? item.assetId;
    const asset = assetId ? assetsByKind[item.kind]?.find((asset) => asset.id === assetId) : undefined;
    const card: VideoCard = {
      key: item.key, kind: item.kind, label: item.label, wired: Boolean(item.edge),
      name: asset ? mediaAssetName(asset) : source ? names.get(source.id)?.displayName || source.id :
        assetId ? `资产 ${assetId}` : item.label,
      preview: assetId ? assetPreview(assetId, asset) ?? projection?.assetUrl ?? null : projection?.assetUrl ?? null
    };
    const cards = videoCards.get(item.port);
    if (cards) cards.push(card);
    else videoCards.set(item.port, [card]);
    if (item.index !== null) {
      videoChoices.push(card);
      const title = videoOptimizationReferenceTitle(asset, source ?? undefined);
      if (title) videoReferenceTitles.set(item.key, title);
    }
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
  const placeholder = isVideo ? videoChoices.length ? "描述你想生成的视频，输入 @ 引用参考素材" : "描述你想生成的视频"
    : compact ? node.type === "image_to_image" && node.config.operation === "layer_decomposition"
    ? "描述要拆出的元素，留空则自动识别" : "描述你想生成的画面，或说明要怎样修改参考图"
    : "直接填写提示词，或连接上游文本节点";
  const promptParts = isVideo ? videoPromptParts(node.config) : imageConfig ? imagePromptParts(imageConfig) : [];
  async function optimizePrompt() {
    if (currentView.current.readOnly || optimizationRequest.current) return;
    const current = store.getState();
    const input = imagePromptOptimizationInput(current.definition, node.id, compact, runDetail ?? null);
    if (!input) return;
    const encoded = encodeImagePrompt(input.parts);
    if (!encoded.text.trim()) return;
    if (Array.from(encoded.text).length > 20_000) {
      setOptimizationMessage("提示词太长，请缩短后再优化。");
      return;
    }
    if ([...encoded.references.values()].some(({ key }) => !input.bindings.has(key))) {
      setOptimizationMessage("请先重新选择失效的图片引用。");
      return;
    }
    const controller = new AbortController();
    optimizationRequest.current = controller;
    setOptimizing(true);
    setOptimizationMessage(null);
    let changed = false;
    const unsubscribe = store.subscribe((state, previous) => {
      if (state.definition === previous.definition || changed) return;
      const view = currentView.current;
      changed = imagePromptOptimizationInput(state.definition, node.id, view.compact, view.runDetail ?? null)?.signature !== input.signature;
    });
    try {
      const request = buildLocalImagePromptOptimizationRequest(node.id, input, encoded,
        current.mode === "pipeline" && current.entityId
          ? { id: current.entityId, revision: current.revision, definition: current.definition }
          : undefined);
      const response = await apiClient.optimizeAigcPrompt(request, { signal: controller.signal });
      if (controller.signal.aborted) return;
      const view = currentView.current;
      const latest = imagePromptOptimizationInput(store.getState().definition, node.id, view.compact, view.runDetail ?? null);
      if (view.readOnly || changed || latest?.signature !== input.signature) {
        setOptimizationMessage("提示词、参考图或节点设置已变化，本次优化结果未应用。");
        return;
      }
      const nextParts = decodeImagePrompt(response.optimized_text, encoded);
      if (!nextParts) {
        setOptimizationMessage("优化结果未能保留原提示词的内容或图片引用，已保留原文。");
        return;
      }
      if (response.optimized_text === encoded.text) {
        setOptimizationMessage("当前提示词无需调整。");
        return;
      }
      unsubscribe();
      prompt(imagePromptText(nextParts), nextParts);
      setOptimizationMessage("提示词已优化，可撤销恢复。");
    } catch (error) {
      if (!controller.signal.aborted) setOptimizationMessage(getUserFacingErrorMessage(error));
    } finally {
      unsubscribe();
      if (optimizationRequest.current === controller) {
        optimizationRequest.current = null;
        if (!controller.signal.aborted) setOptimizing(false);
      }
    }
  }
  const showOptimization = !wiredPrompt && !readOnly && supportsImagePromptOptimization(node);
  const optimizeButton = () => showOptimization ? (
    <span className="group/optimize relative inline-flex">
      <Button type="button" aria-label="AI 优化提示词" aria-busy={optimizing}
        className="nodrag h-6 w-6" size="icon" variant="ghost"
        disabled={optimizing || !config.local_prompt?.trim()} onClick={() => void optimizePrompt()}>
        {optimizing ? <LoaderCircle aria-hidden="true" className="h-3 w-3 motion-safe:animate-spin" />
          : <Sparkles aria-hidden="true" className="h-3 w-3" />}
      </Button>
      <span aria-hidden="true" className="pointer-events-none absolute right-0 top-full z-10 mt-1 hidden whitespace-nowrap rounded border border-border bg-popover px-2 py-1 text-xs text-popover-foreground group-hover/optimize:block group-focus-within/optimize:block">
        {optimizing ? "正在优化提示词…" : "AI 优化提示词"}
      </span>
    </span>
  ) : null;
  const optimizationFeedback = () => showOptimization && optimizationMessage ? (
    <p className="mt-1.5 text-xs text-muted-foreground" role="status">{optimizationMessage}</p>
  ) : null;
  function mentionEditor(isExpanded: boolean) {
    return <AigcImageReferencePrompt id={`model-local-prompt-${node.id}${isExpanded ? "-expanded" : ""}`}
      label={isExpanded ? "模型提示词放大编辑器" : "提示词"} owner={node.id} readOnly={readOnly}
      placeholder={placeholder} parts={promptParts} choices={isVideo ? videoChoices : imageChoices}
      video={isVideo}
      menuPortalRef={isExpanded ? expandedMenuPortal : undefined}
      onChange={(parts) => prompt(isVideo ? videoPromptText(parts) : imagePromptText(parts), parts)}
      className={isExpanded ? "min-h-[40dvh] rounded-md border border-border px-3 py-2" :
        compact ? "min-h-20 py-2" : "min-h-24 rounded-md border border-border px-3 py-2"} />;
  }
  const editorEnabled = isVideo || supportsMentions || Boolean(imageConfig?.local_prompt_parts?.length);
  const promptInput = promptPort ? <div data-model-input-port="prompt">
      <div className="mb-1.5 flex items-center justify-between">
        <Label htmlFor={`model-local-prompt-${node.id}`}>提示词</Label>
        {!wiredPrompt || isVideo ? <div className="flex min-w-0 flex-wrap items-center justify-end gap-1">
          {!expanded ? optimizeButton() : null}
          {isVideo && !expanded ? <AigcVideoPromptOptimization nodeId={node.id} disabled={readOnly || wiredPrompt}
            referenceTitles={videoReferenceTitles} /> : null}
          {!wiredPrompt ? <Button ref={expandButton} aria-label="放大模型提示词" className="h-6 w-6 shrink-0" size="icon" variant="ghost" onClick={() => setExpanded(true)}>
            <Expand className="h-3 w-3" />
          </Button> : null}
        </div> : null}
      </div>
      {wiredPrompt ? wiredPreview("prompt") : editorEnabled ? mentionEditor(false) : <Textarea
        id={`model-local-prompt-${node.id}`} className={compact
          ? "min-h-20 resize-y border-0 bg-transparent px-0 shadow-none focus-visible:ring-0 dark:bg-transparent"
          : "min-h-24"} readOnly={readOnly}
        value={config.local_prompt ?? ""} onChange={(event) => prompt(event.target.value)}
        placeholder={placeholder}
      />}
      {!expanded ? optimizationFeedback() : null}
      <Dialog open={expanded} onOpenChange={setExpanded}>
        <DialogContent data-model-config-owner={node.id} className="flex max-h-[90dvh] flex-col overflow-visible sm:max-w-3xl"
          onOpenAutoFocus={(event) => {
            if (!isVideo) return;
            const editor = document.getElementById(`model-local-prompt-${node.id}-expanded`);
            if (!editor) return;
            event.preventDefault();
            editor.focus();
          }}
          onCloseAutoFocus={(event) => {
            if (!isVideo || !expandButton.current) return;
            event.preventDefault();
            expandButton.current.focus();
          }}
          onEscapeKeyDown={(event) => {
            if (event.isComposing || event.keyCode === 229 ||
              (event.target instanceof Element && event.target.closest("[data-reference-composing]")) ||
              dismissImageReferenceMenu(`model-local-prompt-${node.id}-expanded`)) event.preventDefault();
          }}>
          <div data-aigc-prompt-scroll className="min-h-0 space-y-4 overflow-y-auto rounded-[inherit] p-4 sm:p-6">
            <DialogHeader><DialogTitle>模型提示词</DialogTitle><DialogDescription>修改自动保存到当前节点。</DialogDescription></DialogHeader>
            <div>
              {showOptimization ? <div className="mb-1.5 flex justify-end">{optimizeButton()}</div> : null}
              {isVideo ? <div className="mb-1.5 flex flex-wrap items-center justify-end gap-1">
                <AigcVideoPromptOptimization nodeId={node.id} disabled={readOnly || wiredPrompt}
                  referenceTitles={videoReferenceTitles} />
              </div> : null}
              {wiredPrompt ? wiredPreview("prompt") : editorEnabled ? mentionEditor(true) :
                <Textarea aria-label="模型提示词放大编辑器" className="min-h-[40dvh]" readOnly={readOnly}
                  value={config.local_prompt ?? ""} onChange={(event) => prompt(event.target.value)} />}
              {optimizationFeedback()}
            </div>
          </div>
          <div ref={expandedMenuPortal} className="pointer-events-none absolute inset-0" />
        </DialogContent>
      </Dialog>
    </div> : null;
  return <div className={compact ? "space-y-3" : "space-y-4"}>
    {!compact ? promptInput : null}
    {isVideo && ports.some((port) => videoReferencePort(port.id)) ? <UnifiedVideoReferences
      nodeId={node.id} context={`${node.config.model}:${node.config.generation_mode}`}
      cards={[...videoCards.entries()].filter(([port]) => videoReferencePort(port)).flatMap(([, cards]) => cards)}
      readOnly={readOnly} mode={mode} /> : null}
    {ports.filter((port) => port.id !== "prompt" && !(isVideo && videoReferencePort(port.id))).map((port) => {
      const label = compact && port.id === "image" && node.type === "image_to_image"
        ? node.config.operation === "layer_decomposition" ? "源图" : "参考图"
        : port.label;
      const cards = videoCards.get(port.id) ?? [];
      const wiredVideo = isVideo && cards.some((card) => card.wired);
      return <div key={port.id} data-model-input-port={port.id}>
      <Label>{label}</Label>
      {wiredVideo ? <div data-testid={`model-wired-${port.id}`} className="mt-1.5 space-y-1.5">
        <p className="text-xs text-muted-foreground">使用连线输入 · 只读，本地输入已保留</p>
        <div className="flex max-h-36 flex-wrap gap-2 overflow-y-auto">{cards.map((card) => <VideoReferenceCard key={card.key} card={card} />)}</div>
      </div> : port.id === "image" && wiredImages.length ? <div data-testid="model-wired-image" className="mt-1.5 space-y-1.5">
        <p className="text-xs text-muted-foreground">使用连线输入 · 只读，本地输入已保留</p>
        <div className="flex max-h-36 flex-wrap gap-2 overflow-y-auto">{imageChoices.map((choice, index) =>
          <ReferenceThumbnail key={choice.key} title={choice.name} preview={choice.preview} index={index} numbered />)}</div>
      </div> : !isVideo && sources(port.id).length ? wiredPreview(port.id) :
        AIGC_LOCAL_ASSET_PORTS[node.type]?.[port.id] ? <LocalAssetPort
          nodeId={node.id} port={port.id} label={label} readOnly={readOnly} mode={mode} compact={compact}
          ids={config.local_asset_ids?.[port.id] ?? []}
          videoCards={isVideo ? cards : undefined}
          videoContext={isVideo ? `${node.config.model}:${node.config.generation_mode}` : undefined}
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

function VideoReferenceCard({ card, children }: { card: VideoCard; children?: React.ReactNode }) {
  return <div data-video-reference-key={card.key} title={card.name} className="relative rounded-lg border border-white/10">
    <AigcReferenceMediaPreview className="size-14" kind={card.kind} title={card.name} src={card.preview} />
    <span className="pointer-events-none absolute left-0 top-0 rounded-br bg-black/80 px-1 text-[10px] leading-4 text-emerald-200">
      {card.label}
    </span>
    {children}
  </div>;
}

const referencePorts: Record<ReferenceAssetKind, VideoReferencePort> = {
  image: "reference_images", video: "reference_videos", audio: "reference_audios"
};
const referenceLabels = { image: "参考图片", video: "参考视频", audio: "参考音频" };

function UnifiedVideoReferences({ nodeId, context, cards, readOnly, mode }: {
  nodeId: string; context: string; cards: VideoCard[]; readOnly: boolean; mode: "pipeline" | "template";
}) {
  const store = useAigcEditorStoreApi();
  const definition = useAigcEditorStore((state) => state.definition);
  const queryClient = useQueryClient();
  const assets = useQuery<Asset[]>({ queryKey: assetQueryKey, enabled: mode === "pipeline",
    queryFn: fetchSelectableAssets
  });
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const scope = useRef<object | null>(null);
  const uploadBusy = useRef(false);
  useLayoutEffect(() => {
    scope.current = !readOnly && mode === "pipeline" ? {} : null;
    return () => { scope.current = null; };
  }, [nodeId, context, readOnly, mode]);

  function inputState(kind: ReferenceAssetKind, currentDefinition = store.getState().definition) {
    const latest = currentDefinition.nodes.find((item) => item.id === nodeId);
    if (readOnly || mode !== "pipeline" || latest?.type !== "video_generation" ||
      `${latest.config.model}:${latest.config.generation_mode}` !== context) return null;
    const port = referencePorts[kind];
    const portDefinition = modelLocalInputPorts(latest, currentDefinition.edges).find((item) => item.id === port);
    if (!portDefinition || videoMediaInventory(currentDefinition, latest).some((item) => item.port === port && item.edge)) return null;
    const entries = localVideoEntries(latest.config.local_asset_ids?.[port] ?? [], latest.config.local_reference_slots?.[port]);
    return { latest, port, entries, limit: videoInputLimit(latest, portDefinition) };
  }
  function update(kind: ReferenceAssetKind, transform: (entries: { id: string; slot: string }[], limit: number) => { id: string; slot: string }[]) {
    if (!scope.current) return;
    const state = inputState(kind);
    if (!state) return;
    const next = transform(state.entries, state.limit);
    if (next === state.entries) return;
    store.getState().updateNodeConfig(nodeId, { ...state.latest.config,
      local_asset_ids: { ...state.latest.config.local_asset_ids, [state.port]: next.map(({ id }) => id) },
      local_reference_slots: { ...state.latest.config.local_reference_slots, [state.port]: next.map(({ slot }) => slot) }
    });
  }
  function canAdd(kind: ReferenceAssetKind) {
    const state = inputState(kind, definition);
    return Boolean(state && state.entries.length < state.limit);
  }
  function add(kind: ReferenceAssetKind, id: string) {
    update(kind, (entries, limit) => entries.length < limit ? [...entries, { id, slot: createClientId() }] : entries);
  }
  function edit(card: VideoCard, move: boolean) {
    update(card.kind, (entries) => {
      const index = entries.findIndex(({ slot }) => `local:${referencePorts[card.kind]}:${slot}` === card.key);
      if (index < 0 || (move && index === 0)) return entries;
      if (!move) return entries.filter((_, position) => position !== index);
      const next = [...entries];
      [next[index - 1], next[index]] = [next[index], next[index - 1]];
      return next;
    });
  }
  async function upload(files: File[]) {
    if (!files.length || !scope.current || uploadBusy.current) return;
    const pendingScope = scope.current;
    uploadBusy.current = true;
    setUploading(true);
    setError(null);
    const errors: string[] = [];
    try {
      for (const file of files) {
        if (scope.current !== pendingScope) break;
        const kind = detectAigcMediaFileKind(file);
        const message = kind ? validateAigcMediaFile(kind, file) : "素材格式不支持";
        if (!kind || message) { errors.push(`${file.name}：${message}`); continue; }
        const state = inputState(kind);
        if (!state || state.entries.length >= state.limit) {
          errors.push(`${file.name}：此类型素材已达上限或正在使用连线输入`);
          continue;
        }
        try {
          const asset = await apiClient.uploadAigcMedia(kind, file, { filename: file.name, mimeType: file.type });
          queryClient.setQueryData<Asset[]>(assetQueryKey, (current = []) => [asset, ...current.filter((item) => item.id !== asset.id)]);
          if (scope.current === pendingScope) add(kind, asset.id);
          void queryClient.invalidateQueries({ queryKey: ["aigc", "media-validation-assets"] });
        } catch (cause) { errors.push(`${file.name}：${getUserFacingErrorMessage(cause)}`); }
      }
    } finally {
      uploadBusy.current = false;
      setUploading(false);
      if (scope.current === pendingScope) setError(errors.length ? errors.join("；") : null);
    }
  }
  const kinds = (["image", "video", "audio"] as const).filter(canAdd);
  const selectable = (assets.data ?? []).filter((asset) => {
    const kind = getSelectableMediaAssetKind(asset);
    return kind && kinds.includes(kind);
  });
  const counts = { image: 0, video: 0, audio: 0 };
  return <div data-model-input-port="reference_media">
    <Label>参考素材</Label>
    {mode === "template" ? <p className="mt-1 text-xs text-muted-foreground">模板不保存具体素材。创建画布实例后选择或上传。</p> :
      <div className="mt-1.5 space-y-1.5">
        <div className="flex max-h-36 flex-wrap items-center gap-2 overflow-y-auto">
          {cards.map((card) => {
            const index = counts[card.kind]++;
            return <div key={card.key} data-testid={card.wired ? `model-wired-${referencePorts[card.kind]}` : undefined}>
              <VideoReferenceCard card={card}>
                {!readOnly && !card.wired ? <>
                  <button type="button" aria-label={`移除${referenceLabels[card.kind]}${index + 1}`}
                    className="absolute right-0 top-0 rounded-bl bg-black/75 p-1 hover:bg-black" onClick={() => edit(card, false)}><X className="size-3" /></button>
                  {index > 0 ? <button type="button" aria-label={`前移${referenceLabels[card.kind]}${index + 1}`}
                    className="absolute bottom-0 left-0 rounded-tr bg-black/75 p-1 hover:bg-black" onClick={() => edit(card, true)}><ArrowLeft className="size-3" /></button> : null}
                </> : null}
              </VideoReferenceCard>
            </div>;
          })}
          {!readOnly && kinds.length > 0 ? <>
            <label className="relative flex h-8 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-dashed border-white/20 px-2 text-xs text-muted-foreground hover:text-foreground focus-within:ring-1 focus-within:ring-primary">
              <ImagePlus aria-hidden="true" className="size-4" />
              {uploading ? "上传中" : "上传"}
              <input aria-label="本地上传参考素材" className="sr-only" type="file" multiple
                accept={kinds.map((kind) => AIGC_MEDIA_ACCEPT[kind]).join(",")} disabled={uploading}
                onChange={(event) => { void upload(Array.from(event.target.files ?? [])); event.target.value = ""; }} />
            </label>
            <AigcMediaAssetDialog assets={selectable} currentAssetId={null} isLoading={assets.isPending}
              kind="media" label="参考素材" compact onSelect={(id) => {
                const asset = selectable.find((item) => item.id === id);
                const kind = asset && getSelectableMediaAssetKind(asset);
                if (kind) add(kind, id);
              }} />
          </> : null}
        </div>
        {cards.some((card) => card.wired) ? <p className="text-xs text-muted-foreground">连线素材只读，同类型本地素材已保留。</p> : null}
        {assets.isError ? <p role="status" className="text-xs text-destructive">资产库加载失败，仍可本地上传。</p> : null}
        {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
      </div>}
  </div>;
}

function LocalAssetPort({ nodeId, port, label, ids, limit, kind, readOnly, mode, compact, numbered, videoCards, videoContext }: {
  nodeId: string; port: string; label: string; ids: string[]; limit: number;
  kind: ReferenceAssetKind; readOnly: boolean; mode: "pipeline" | "template";
  compact: boolean;
  numbered: boolean;
  videoCards?: VideoCard[];
  videoContext?: string;
}) {
  const store = useAigcEditorStoreApi();
  const queryClient = useQueryClient();
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const assets = useSelectableAssets(kind, mode === "pipeline");
  const videoEditScope = useRef<object | null>(null);
  useLayoutEffect(() => {
    videoEditScope.current = !readOnly && mode === "pipeline" && videoContext ? {} : null;
    return () => { videoEditScope.current = null; };
  }, [nodeId, port, readOnly, mode, videoContext]);

  function update(transform: (current: { id: string; slot: string }[], currentLimit: number) => { id: string; slot: string }[]) {
    if (readOnly || mode !== "pipeline" || (videoContext && !videoEditScope.current)) return;
    const definition = store.getState().definition;
    const latest = definition.nodes.find((item) => item.id === nodeId);
    if (!latest || !AIGC_LOCAL_ASSET_PORTS[latest.type]?.[port]) return;
    const inputs = (latest.config as { local_asset_ids?: Record<string, string[]> }).local_asset_ids ?? {};
    // Upload completion uses the current config, never the opening render's draft.
    const config = compact && latest.type === "image_to_image"
      ? enableSeedreamAutoRoute(latest.config) : latest.config;
    const tracksSlots = port === "image" && (latest.type === "image_to_image" || latest.type === "text_to_image");
    if (videoContext) {
      if (latest.type !== "video_generation" || `${latest.config.model}:${latest.config.generation_mode}` !== videoContext) return;
      const portDefinition = modelLocalInputPorts(latest, definition.edges).find((item) => item.id === port);
      if (!portDefinition || videoMediaInventory(definition, latest).some((item) => item.port === port && item.edge)) return;
      const referencePort = videoReferencePort(port) ? port : null;
      const slots = latest.config.local_reference_slots;
      const current = localVideoEntries(inputs[port] ?? [], referencePort ? slots?.[referencePort] : undefined);
      const next = transform(current, videoInputLimit(latest, portDefinition));
      if (next === current) return;
      store.getState().updateNodeConfig(nodeId, { ...latest.config,
        local_asset_ids: { ...inputs, [port]: next.map(({ id }) => id) },
        ...(referencePort ? { local_reference_slots: { ...slots, [referencePort]: next.map(({ slot }) => slot) } } : {})
      });
      return;
    }
    const next = transform(localImageEntries(inputs[port] ?? [], tracksSlots ? (config as ImageModelConfig).local_image_slots : undefined), limit);
    store.getState().updateNodeConfig(nodeId, { ...config,
      local_asset_ids: { ...inputs, [port]: next.map(({ id }) => id) },
      ...(tracksSlots ? { local_image_slots: next.map(({ slot }) => slot) } : {})
    } as AigcV2Node["config"]);
  }
  function add(id: string, pendingVideo?: { previousId: string | undefined; scope: object | null }) {
    update((current, currentLimit) => {
      if (videoContext && (currentLimit < 1 || (currentLimit > 1 && current.length >= currentLimit) ||
        (pendingVideo && videoEditScope.current !== pendingVideo.scope) ||
        (currentLimit === 1 && pendingVideo && current[0]?.id !== pendingVideo.previousId))) return current;
      const entry = { id, slot: createClientId() };
      return currentLimit === 1 ? [entry] : [...current, entry].slice(0, currentLimit);
    });
  }
  function editVideoCard(key: string, move: boolean) {
    update((current) => {
      const index = current.findIndex(({ slot }) => `local:${port}:${slot}` === key);
      if (index < 0 || (move && index === 0)) return current;
      if (!move) return current.filter((_, position) => position !== index);
      const next = [...current];
      [next[index - 1], next[index]] = [next[index], next[index - 1]];
      return next;
    });
  }
  async function upload(file: File | undefined) {
    if (!file || readOnly || uploading) return;
    const message = validateAigcMediaFile(kind, file);
    if (message) { setError(message); return; }
    setUploading(true);
    setError(null);
    const pendingVideo = videoContext ? { previousId: ids[0], scope: videoEditScope.current } : undefined;
    try {
      const asset = await apiClient.uploadAigcMedia(kind, file, { filename: file.name, mimeType: file.type });
      queryClient.setQueryData<Asset[]>(assetQueryKey, (current = []) => [asset, ...current.filter((item) => item.id !== asset.id)]);
      add(asset.id, pendingVideo);
      void queryClient.invalidateQueries({ queryKey: ["aigc", "media-validation-assets"] });
    } catch (cause) { setError(getUserFacingErrorMessage(cause)); }
    finally { setUploading(false); }
  }
  if (mode === "template") return <p className="mt-1 text-xs text-muted-foreground">模板不保存具体素材。创建画布实例后选择或上传。</p>;
  if (compact || videoCards) return <div className="mt-1.5 space-y-1.5">
    <div className="flex max-h-36 flex-wrap items-center gap-2 overflow-y-auto">
      {videoCards ? videoCards.map((card, index) => <VideoReferenceCard key={card.key} card={card}>
        {!readOnly ? <>
          <button type="button" aria-label={`移除${label}${index + 1}`} className="absolute right-0 top-0 rounded-bl bg-black/75 p-1 hover:bg-black"
            onClick={() => editVideoCard(card.key, false)}><X className="size-3" /></button>
          {index > 0 ? <button type="button" aria-label={`前移${label}${index + 1}`} className="absolute bottom-0 left-0 rounded-tr bg-black/75 p-1 hover:bg-black"
            onClick={() => editVideoCard(card.key, true)}><ArrowLeft className="size-3" /></button> : null}
        </> : null}
      </VideoReferenceCard>) : ids.map((id, index) => {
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
        <label className="relative flex h-8 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-dashed border-white/20 px-2 text-xs text-muted-foreground hover:text-foreground focus-within:ring-1 focus-within:ring-primary">
          <ImagePlus aria-hidden="true" className="size-4" />
          {uploading ? "上传中" : ids.length && limit === 1 ? videoCards ? "替换" : "换一张" : "上传"}
          <input aria-label={`本地上传${label}`} className="sr-only" type="file" accept={AIGC_MEDIA_ACCEPT[kind]} disabled={uploading}
            onChange={(event) => { void upload(event.target.files?.[0]); event.target.value = ""; }} />
        </label>
        <AigcMediaAssetDialog assets={assets.data ?? []} currentAssetId={limit === 1 ? ids[0] ?? null : null}
          isLoading={assets.isPending} kind={kind} label={label} compact
          onSelect={add} />
      </> : null}
    </div>
    {limit === 1 && ids.length > 1 ? <p role="status" className="text-xs text-muted-foreground">
      {videoCards ? "此端口只使用一份素材，请移除多余素材或替换。" : "拆分只使用一张图片，请移除多余引用，或上传一张图片替换。"}
    </p> : null}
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
