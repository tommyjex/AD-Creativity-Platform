"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Expand } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { apiClient, getUserFacingErrorMessage } from "@/lib/api-client";
import type { Asset } from "@/lib/api-types";
import type { AigcPipelineRunDetail, AudioGenerationConfig, AudioGenerationFormat, AudioGenerationSampleRate } from "@/lib/aigc/types";
import {
  AUDIO_SAMPLE_RATES, AUDIO_REFERENCE_ACCEPT, audioFormatPatch, audioPromptParts, audioPromptText,
  audioReferenceFileError, audioReferenceAssetCompatibility,
  audioReferenceConflict, audioReferenceInventory, projectAudioPrompt,
  type AudioGenerationNode
} from "@/lib/aigc/audio-generation";
import { getSelectableMediaAssetKind } from "@/lib/aigc/media-assets";
import { detectAigcMediaFileKind } from "@/lib/aigc/media-validation";
import { getAssetContentUrlById, getSafeAssetContentUrl } from "@/lib/asset-display";
import { projectAigcEffectiveText, projectAigcModalityRunResult } from "@/lib/aigc/result-projection";
import { createClientId } from "@/lib/client-id";
import { AigcImageReferencePrompt, dismissImageReferenceMenu } from "./aigc-image-reference-prompt";
import { AigcMediaAssetDialog, mediaAssetName } from "./aigc-media-asset-dialog";
import { AigcReferenceMediaPreview } from "./aigc-reference-media-preview";
import { useAigcEditorStore, useAigcEditorStoreApi } from "./providers/aigc-editor-store-provider";

const assetQueryKey = ["aigc", "selectable-media-assets"] as const;
async function fetchAssets() {
  const [project, tools] = await Promise.all([apiClient.listAssets(), apiClient.listToolAssets()]);
  return [...new Map([...project, ...tools].map((asset) => [asset.id, asset])).values()];
}

export function AigcAudioGenerationSettings({ node, readOnly = false }: {
  node: AudioGenerationNode; readOnly?: boolean;
}) {
  const store = useAigcEditorStoreApi();
  function update(patch: Partial<AudioGenerationConfig>) {
    const latest = store.getState().definition.nodes.find((candidate) => candidate.id === node.id);
    if (!readOnly && latest?.type === "audio_generation") store.getState().updateNodeConfig(node.id, { ...latest.config, ...patch });
  }
  return <fieldset disabled={readOnly} className="min-w-0 space-y-2 text-xs">
    <div className="flex flex-wrap items-center gap-3">
      <span className="min-w-0 break-all">seed-audio-1.0</span>
      <label className="flex items-center gap-2">输出格式
        <select aria-label="输出格式" className="nodrag rounded border border-border bg-background p-1.5"
          value={node.config.format} onChange={(event) => update(audioFormatPatch(event.target.value as AudioGenerationFormat, node.config.sample_rate))}>
          <option value="mp3">MP3</option><option value="wav">WAV</option>
        </select>
      </label>
    </div>
    <details>
      <summary className="cursor-pointer py-1">高级配置</summary>
      <div className="mt-2 grid grid-cols-2 gap-3">
        <label className="min-w-0">采样率
          <select aria-label="采样率" className="nodrag mt-1 w-full rounded border border-border bg-background p-1.5"
            value={node.config.sample_rate} onChange={(event) => update({ sample_rate: Number(event.target.value) as AudioGenerationSampleRate })}>
            {AUDIO_SAMPLE_RATES[node.config.format].map((rate) => <option key={rate} value={rate}>{rate} Hz</option>)}
          </select>
        </label>
        {([
          ["speech_rate", "语速", -50, 100], ["loudness_rate", "音量", -50, 100], ["pitch_rate", "音调", -12, 12]
        ] as const).map(([key, label, min, max]) => <label key={key} className="min-w-0">{label}（{min} 至 {max}）
          <Input aria-label={label} type="number" min={min} max={max} step={1} className="nodrag mt-1 h-8"
            value={node.config[key]} onChange={(event) => {
              if (event.target.value === "") return;
              const value = Number(event.target.value);
              if (Number.isInteger(value) && value >= min && value <= max) update({ [key]: value });
            }} />
        </label>)}
      </div>
    </details>
  </fieldset>;
}

export function AigcAudioGenerationInputs({ node, readOnly, mode, runDetail }: {
  node: AudioGenerationNode; readOnly: boolean; mode: "pipeline" | "template"; runDetail?: AigcPipelineRunDetail;
}) {
  const definition = useAigcEditorStore((state) => state.definition);
  const store = useAigcEditorStoreApi();
  const queryClient = useQueryClient();
  const assets = useQuery({ queryKey: assetQueryKey, queryFn: fetchAssets, enabled: mode === "pipeline" });
  const [expanded, setExpanded] = useState(false);
  const [speakerOpen, setSpeakerOpen] = useState(false);
  const [speaker, setSpeaker] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const busy = useRef(false);
  const scope = useRef<object | null>(null);
  const expandedMenuPortal = useRef<HTMLDivElement>(null);
  const expandButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    scope.current = readOnly ? null : {};
    return () => { scope.current = null; };
  }, [node.id, readOnly, mode]);
  const inventory = audioReferenceInventory(definition, node);
  const promptEdge = definition.edges.find((edge) => edge.targetNodeId === node.id && edge.targetHandle === "prompt");
  const source = definition.nodes.find((candidate) => candidate.id === promptEdge?.sourceNodeId);
  const promptProjection = runDetail && source?.type === "text" ? projectAigcEffectiveText(runDetail, definition, source.id) : null;
  const sourceRun = runDetail?.nodes.find((candidate) => candidate.node_id === source?.id);
  const upstreamText = promptProjection?.text ?? (sourceRun && ["succeeded", "reused"].includes(sourceRun.status)
    ? sourceRun.result.text : null) ?? (source?.type === "text" && !definition.edges.some((edge) => edge.targetNodeId === source.id)
    ? source.config.text : "");
  const cards = inventory.map((entry) => {
    const source = entry.edge && definition.nodes.find((candidate) => candidate.id === entry.edge?.sourceNodeId);
    const projection = source && runDetail ? projectAigcModalityRunResult(runDetail, source.id, definition) : null;
    const result = runDetail?.nodes.find((candidate) => candidate.node_id === source?.id);
    const assetResult = result && ["succeeded", "reused"].includes(result.status)
      ? result.result.assets.find((asset) => asset.available && asset.mime_type?.startsWith(`${entry.kind}/`)) : null;
    const assetId = projection?.asset?.available ? projection.asset.asset_id : assetResult?.asset_id ?? entry.assetId;
    const asset = assets.data?.find((candidate) => candidate.id === assetId);
    return { ...entry, name: entry.speaker ? `音色 ${entry.speaker}` : asset ? mediaAssetName(asset) : source?.config && "title" in source.config && source.config.title
      ? source.config.title : assetId ? `资产 ${assetId}` : "等待来源运行结果",
    preview: getSafeAssetContentUrl(projection?.downloadUrl ?? assetResult?.download_url ?? (assetId ? getAssetContentUrlById(assetId) : null)) };
  });
  const choices = cards.filter((card) => card.kind === "audio");
  const parts = audioPromptParts(node.config);
  const text = promptEdge ? upstreamText ?? "" : projectAudioPrompt(parts, inventory);
  const conflict = audioReferenceConflict(inventory);

  function latestNode() {
    if (!scope.current) return null;
    const latest = store.getState().definition.nodes.find((candidate) => candidate.id === node.id);
    return latest?.type === "audio_generation" ? latest : null;
  }
  function additionError(kind: "audio" | "image" | "speaker"): string | null {
    const latest = latestNode();
    if (!latest || (mode === "template" && kind !== "speaker")) return "当前不可编辑素材。";
    const current = store.getState().definition;
    const port = kind === "image" ? "reference_images" : "reference_audios";
    if (current.edges.some((edge) => edge.targetNodeId === node.id && edge.targetHandle === port)) {
      return "此类型正在使用连线输入，本地备用素材已保留。";
    }
    const effective = audioReferenceInventory(current, latest);
    if (effective.some((entry) => entry.kind === (kind === "image" ? "audio" : "image"))) {
      return "参考图片与音频或音色 ID 互斥，请先移除冲突素材；已有素材已保留。";
    }
    if (effective.filter((entry) => entry.kind === (kind === "image" ? "image" : "audio")).length >= (kind === "image" ? 1 : 3)) {
      return kind === "image" ? "最多使用 1 张参考图片，请先移除已有图片。" : "音频和音色 ID 合计最多 3 个参考槽位。";
    }
    return null;
  }
  function add(kind: "audio" | "image" | "speaker", id: string): boolean {
    const latest = latestNode();
    if (!latest) return false;
    const issue = additionError(kind);
    if (issue) { setError(issue); return false; }
    const config = kind === "image" ? { ...latest.config, local_asset_ids: { ...latest.config.local_asset_ids, reference_images: [id] } } :
      { ...latest.config, local_audio_slots: [...latest.config.local_audio_slots ?? [], kind === "speaker"
        ? { id: createClientId(), type: "speaker" as const, speaker: id }
        : { id: createClientId(), type: "asset" as const, asset_id: id }] };
    store.getState().updateNodeConfig(node.id, config);
    setError(null);
    return true;
  }
  function edit(key: string, move: boolean) {
    const latest = latestNode();
    if (!latest) return;
    if (key.startsWith("image:")) {
      const index = inventory.filter((entry) => entry.kind === "image").findIndex((entry) => entry.key === key);
      store.getState().updateNodeConfig(node.id, { ...latest.config, local_asset_ids: { ...latest.config.local_asset_ids,
        reference_images: (latest.config.local_asset_ids?.reference_images ?? []).filter((_, position) => position !== index) } });
      return;
    }
    const slots = [...latest.config.local_audio_slots ?? []];
    const index = slots.findIndex((slot) => `local:${slot.id}` === key);
    if (index < 0 || (move && index === 0)) return;
    if (move) [slots[index - 1], slots[index]] = [slots[index], slots[index - 1]];
    else slots.splice(index, 1);
    store.getState().updateNodeConfig(node.id, { ...latest.config, local_audio_slots: slots });
  }
  async function upload(files: File[]) {
    if (busy.current || !scope.current || mode !== "pipeline") return;
    const token = scope.current;
    busy.current = true;
    setUploading(true);
    setError(null);
    try {
      for (const file of files) {
        if (scope.current !== token) break;
        const kind = detectAigcMediaFileKind(file);
        const issue = audioReferenceFileError(file);
        if ((kind !== "audio" && kind !== "image") || issue) { setError(issue ?? "素材格式不支持"); break; }
        const conflict = additionError(kind);
        if (conflict) { setError(conflict); break; }
        const asset = await apiClient.uploadAigcMedia(kind, file, { filename: file.name, mimeType: file.type });
        queryClient.setQueryData<Asset[]>(assetQueryKey, (current = []) => [asset, ...current.filter((item) => item.id !== asset.id)]);
        if (scope.current === token && !add(kind, asset.id)) break;
      }
    } catch (cause) {
      if (scope.current === token) setError(getUserFacingErrorMessage(cause));
    } finally { busy.current = false; setUploading(false); }
  }
  function editor(isExpanded: boolean) {
    return <AigcImageReferencePrompt id={`audio-prompt-${node.id}${isExpanded ? "-expanded" : ""}`}
      owner={node.id} label={isExpanded ? "模型提示词放大编辑器" : "提示词"}
      readOnly={readOnly || Boolean(promptEdge)} parts={promptEdge ? [{ type: "text", text }] : parts}
      choices={promptEdge ? [] : choices} video menuPortalRef={isExpanded ? expandedMenuPortal : undefined}
      placeholder="描述台词、声音或音乐，输入 @ 引用音频或音色"
      className={`nodrag rounded-md border border-border px-3 py-2 ${isExpanded ? "min-h-[40dvh]" : "min-h-24"}`}
      onChange={(next) => {
        const latest = latestNode();
        if (!latest || store.getState().definition.edges.some((edge) => edge.targetNodeId === node.id && edge.targetHandle === "prompt")) return;
        store.getState().updateNodeConfig(node.id, { ...latest.config, local_prompt: audioPromptText(next), local_prompt_parts: next });
      }} />;
  }
  return <div className="nodrag min-w-0 space-y-3">
    <div data-model-input-port="reference_media">
      <p className="mb-2 text-xs font-medium">参考素材</p>
      <div className="flex max-h-52 flex-wrap gap-2 overflow-y-auto">
        {cards.map((card, index) => <div key={card.key} data-audio-reference-key={card.key} className="min-w-0 max-w-full rounded border border-border p-2">
          {card.speaker ? <p className="max-w-48 truncate text-xs" title={card.name}>{card.name}</p> :
            <AigcReferenceMediaPreview kind={card.kind} src={card.preview} title={card.name} className="h-16 w-28" />}
          <p className="text-xs">{card.label}{card.edge ? " · 上游" : ""}</p>
          {!readOnly && !card.edge ? <div className="flex gap-2">
            {card.kind === "audio" && index > 0 ? <button className="text-xs" aria-label={`前移${card.label}`} onClick={() => edit(card.key, true)}>前移</button> : null}
            <button className="text-xs" aria-label={`移除${card.label}`} onClick={() => edit(card.key, false)}>移除</button>
          </div> : null}
        </div>)}
      </div>
      {cards.some((card) => card.edge) ? <p className="mt-2 text-xs text-muted-foreground">连线素材只读，同端口本地素材和音色已保留，断开后恢复。</p> : null}
      {!readOnly ? <div className="mt-2 flex flex-wrap items-center gap-2">
        {mode === "pipeline" ? <>
          <label className="cursor-pointer rounded border border-border px-2 py-1.5 text-xs">
            {uploading ? "上传中…" : "本地上传"}
            <input aria-label="本地上传参考素材" type="file" multiple className="sr-only"
              accept={AUDIO_REFERENCE_ACCEPT} disabled={uploading}
              onChange={(event) => { void upload(Array.from(event.target.files ?? [])); event.target.value = ""; }} />
          </label>
          <AigcMediaAssetDialog kind="media" label="参考素材" compact currentAssetId={null} isLoading={assets.isPending}
            getCompatibility={audioReferenceAssetCompatibility}
            assets={(assets.data ?? []).filter((asset) => ["audio", "image"].includes(getSelectableMediaAssetKind(asset) ?? ""))}
            onSelect={(id) => {
              const asset = assets.data?.find((candidate) => candidate.id === id);
              const kind = asset && getSelectableMediaAssetKind(asset);
              if (kind === "audio" || kind === "image") add(kind, id);
            }} />
        </> : <p className="text-xs text-muted-foreground">模板不保存具体素材，音色 ID 可保留。</p>}
        <Button size="sm" variant="ghost" onClick={() => setSpeakerOpen(!speakerOpen)}>添加音色 ID</Button>
        {speakerOpen ? <div className="flex w-full min-w-0 gap-2">
          <Input aria-label="音色 ID" className="min-w-0" value={speaker} onChange={(event) => setSpeaker(event.target.value)} placeholder="填写 speaker ID" />
          <Button size="sm" disabled={!speaker.trim()} onClick={() => {
            if (add("speaker", speaker.trim())) { setSpeaker(""); setSpeakerOpen(false); }
          }}>添加</Button>
        </div> : null}
      </div> : null}
      <p className="mt-2 text-xs text-muted-foreground">音频/音色最多 3 个，音频每条不超过 30 秒、10 MB；或使用 1 张图片，不可混用。</p>
      {conflict || error ? <p role="alert" className="mt-2 text-xs text-destructive">{error ?? conflict}</p> : null}
      {assets.isError ? <p role="status" className="text-xs text-destructive">资产库加载失败，仍可本地上传。</p> : null}
    </div>
    <div className="flex items-center justify-between">
      <span className="text-xs">提示词</span>
      <Button ref={expandButton} aria-label="放大模型提示词" size="icon" variant="ghost" className="h-6 w-6" onClick={() => setExpanded(true)}><Expand className="size-3" /></Button>
    </div>
    {promptEdge ? <p className="text-xs text-muted-foreground">使用上游文本 · 只读，本地提示词已保留。</p> : null}
    {editor(false)}
    <p className="text-xs text-muted-foreground">{Array.from(text).length}/3000 · 可用自然语言描述时长，最长 120 秒。</p>
    <p className="text-xs text-muted-foreground">手输 @音频N 为普通文本，请核对编号；通过 @ 菜单插入的引用会随素材换序。</p>
    <Dialog open={expanded} onOpenChange={setExpanded}>
      <DialogContent data-model-config-owner={node.id} className="flex max-h-[90dvh] flex-col overflow-visible sm:max-w-3xl"
        onOpenAutoFocus={(event) => {
          const editor = document.getElementById(`audio-prompt-${node.id}-expanded`);
          if (editor) { event.preventDefault(); editor.focus(); }
        }}
        onCloseAutoFocus={(event) => { event.preventDefault(); expandButton.current?.focus(); }}
        onEscapeKeyDown={(event) => {
          if (event.isComposing || event.keyCode === 229 ||
            (event.target instanceof Element && event.target.closest("[data-reference-composing]")) ||
            dismissImageReferenceMenu(`audio-prompt-${node.id}-expanded`)) event.preventDefault();
        }}>
        <div data-aigc-prompt-scroll className="min-h-0 space-y-3 overflow-y-auto p-4 sm:p-6">
          <DialogHeader><DialogTitle>音频提示词</DialogTitle><DialogDescription>修改自动保存到当前节点。</DialogDescription></DialogHeader>
          {editor(true)}
          <p className="text-xs text-muted-foreground">{Array.from(text).length}/3000 · 可用自然语言描述时长，最长 120 秒。</p>
        </div>
        <div ref={expandedMenuPortal} className="pointer-events-none absolute inset-0" />
      </DialogContent>
    </Dialog>
  </div>;
}
