import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AigcAudioGenerationInputs, AigcAudioGenerationSettings } from "@/components/workspace/aigc/aigc-audio-generation-config";
import { AigcCanvasNodePicker } from "@/components/workspace/aigc/aigc-canvas-context-menu";
import { modelConfigPosition } from "@/components/workspace/aigc/aigc-model-config-floating";
import { AigcEditorStoreProvider, useAigcEditorStore } from "@/components/workspace/aigc/providers/aigc-editor-store-provider";
import { AigcQueryProvider } from "@/components/workspace/aigc/providers/aigc-query-provider";
import { audioFormatPatch, audioPromptParts, audioReferenceConflict, audioReferenceInventory, audioReferenceFileError, audioReferenceAssetCompatibility, projectAudioPrompt, type AudioGenerationNode } from "@/lib/aigc/audio-generation";
import { apiClient } from "@/lib/api-client";
import { createAigcEditorStore, mergeAigcServerRevision, serializeAigcEditorDefinition } from "@/lib/aigc/editor-store";
import { getAigcAudioDownload } from "@/lib/aigc/download";
import { isSelectableMediaAsset } from "@/lib/aigc/media-assets";
import { projectAigcModalityRunResult } from "@/lib/aigc/result-projection";
import type { AigcPipelineDefinitionV2, AigcPipelineRunDetail, AigcResultAsset, AudioGenerationConfig } from "@/lib/aigc/types";
import type { Asset } from "@/lib/api-types";

// Network boundaries are mocked; these tests do not verify provider generation.
vi.mock("@/lib/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-client")>();
  return { ...actual, apiClient: { ...actual.apiClient,
    listAssets: vi.fn().mockResolvedValue([]), listToolAssets: vi.fn().mockResolvedValue([]), uploadAigcMedia: vi.fn()
  } };
});

function node(config: Partial<AudioGenerationConfig> = {}): AudioGenerationNode {
  return { id: "generation", type: "audio_generation", position: { x: 0, y: 0 }, size: { width: 320, height: 200 },
    config: { model: "seed-audio-1.0", format: "mp3", sample_rate: 44100, speech_rate: 0,
      loudness_rate: 0, pitch_rate: 0, local_prompt: "", ...config } };
}
function definition(model = node()): AigcPipelineDefinitionV2 {
  return { schemaVersion: 2, nodes: [model], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };
}
function makeStore(value = definition()) {
  return createAigcEditorStore({ definition: value, entityId: "audio-ui", name: "音频生成",
    description: "", revision: 1, mode: "pipeline" });
}
function Harness({ readOnly = false }: { readOnly?: boolean }) {
  const model = useAigcEditorStore((state) => state.definition.nodes.find((candidate) => candidate.id === "generation"));
  return model?.type === "audio_generation" ? <>
    <AigcAudioGenerationInputs node={model} readOnly={readOnly} mode="pipeline" />
    <AigcAudioGenerationSettings node={model} readOnly={readOnly} />
  </> : null;
}
function setup(value = definition(), readOnly = false) {
  const store = makeStore(value);
  render(<AigcQueryProvider><AigcEditorStoreProvider store={store}><Harness readOnly={readOnly} /></AigcEditorStoreProvider></AigcQueryProvider>);
  return store;
}

describe("音频生成浮层", () => {
  let restoreBounds: () => void;
  let restoreScroll: () => void;
  beforeAll(() => {
    restoreScroll = vi.spyOn(window, "scrollBy").mockImplementation(() => {}).mockRestore;
    const getBounds = HTMLElement.prototype.getBoundingClientRect;
    restoreBounds = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute("data-aigc-prompt-scroll") ? new DOMRect(0, 0, 400, 400) : getBounds.call(this);
    }).mockRestore;
    const rect = new DOMRect(10, 10, 20, 20);
    Object.defineProperties(Range.prototype, {
      getClientRects: { configurable: true, value: () => [rect] },
      getBoundingClientRect: { configurable: true, value: () => rect }
    });
  });
  afterAll(() => {
    restoreBounds();
    restoreScroll();
    Reflect.deleteProperty(Range.prototype, "getClientRects");
    Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
  });
  function typeText(editor: HTMLElement, text: string) {
    editor.focus();
    const typed = document.createTextNode(text);
    editor.append(typed);
    document.getSelection()?.collapse(typed, typed.length);
    fireEvent.input(editor, { inputType: "insertText", data: text });
  }
  it("显示新增入口、统一上传、次级音色及格式切换采样率保留/回退，不展示 AI 优化", async () => {
    const store = setup();
    await waitFor(() => expect(screen.getByRole("button", { name: "从资产库选择参考素材" })).toBeEnabled());
    expect(screen.getAllByLabelText("本地上传参考素材")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /AI.*优化/ })).toBeNull();
    // MP3 默认 44100 切 WAV：44100 对 WAV 合法，保留而非重置为 WAV 默认 40000
    fireEvent.change(screen.getByLabelText("输出格式"), { target: { value: "wav" } });
    expect(screen.getByLabelText("采样率")).toHaveValue("44100");
    // 显式选择 24000（双格式均合法）后切回 MP3，应保留 24000
    fireEvent.change(screen.getByLabelText("采样率"), { target: { value: "24000" } });
    fireEvent.change(screen.getByLabelText("输出格式"), { target: { value: "mp3" } });
    expect(screen.getByLabelText("采样率")).toHaveValue("24000");
    // WAV 专属 40000 切 MP3 不合法，回退 MP3 默认 44100
    fireEvent.change(screen.getByLabelText("输出格式"), { target: { value: "wav" } });
    fireEvent.change(screen.getByLabelText("采样率"), { target: { value: "40000" } });
    fireEvent.change(screen.getByLabelText("输出格式"), { target: { value: "mp3" } });
    expect(screen.getByLabelText("采样率")).toHaveValue("44100");
    fireEvent.change(screen.getByLabelText("音调"), { target: { value: "3" } });
    expect(store.getState().definition.nodes[0].config).toMatchObject({ format: "mp3", sample_rate: 44100, pitch_rate: 3 });
  });

  it("音色卡片换序后引用跟随，移除回退名称，保存重开保持稳定 key", () => {
    const model = node({ local_audio_slots: [
      { id: "one", type: "speaker", speaker: "voice-one" },
      { id: "two", type: "speaker", speaker: "voice-two" }
    ], local_prompt: "音色 two", local_prompt_parts: [{ type: "reference", key: "local:two", name: "音色 two" }] });
    const store = setup(definition(model));
    expect(screen.getByRole("textbox", { name: "提示词" })).toHaveTextContent("@音频2");
    fireEvent.click(screen.getByRole("button", { name: "前移@音频2" }));
    expect(screen.getByRole("textbox", { name: "提示词" })).toHaveTextContent("@音频1");
    const saved = serializeAigcEditorDefinition(store.getState().definition);
    const reopened = makeStore(saved).getState().definition;
    const restored = reopened.nodes[0] as AudioGenerationNode;
    expect(projectAudioPrompt(audioPromptParts(restored.config), audioReferenceInventory(reopened, restored))).toBe("@音频1");
    fireEvent.click(screen.getByRole("button", { name: "移除@音频1" }));
    expect(screen.getByRole("textbox", { name: "提示词" })).toHaveTextContent("音色 two");
    expect(screen.getByRole("textbox", { name: "提示词" })).not.toHaveTextContent("@音频1");
  });

  it("图片与新增音色互斥，拒绝新增且不丢原素材", () => {
    const store = setup(definition(node({ local_asset_ids: { reference_images: ["image-one"] } })));
    fireEvent.click(screen.getByRole("button", { name: "添加音色 ID" }));
    fireEvent.change(screen.getByLabelText("音色 ID"), { target: { value: "speaker-new" } });
    fireEvent.click(screen.getByRole("button", { name: /^添加$/ }));
    expect(screen.getByRole("alert")).toHaveTextContent("互斥");
    expect(store.getState().definition.nodes[0].config).toMatchObject({ local_asset_ids: { reference_images: ["image-one"] } });
    expect((store.getState().definition.nodes[0] as AudioGenerationNode).config.local_audio_slots ?? []).toEqual([]);
  });

  it("连接上游文本和音频后只读并保留备用，断开恢复", () => {
    const graph = definition(node({ local_prompt: "本地台词", local_audio_slots: [{ id: "local", type: "speaker", speaker: "backup" }] }));
    graph.nodes.push(
      { id: "text", type: "text", config: { text: "上游 @音频1", title: null }, position: { x: 0, y: 0 }, size: { width: 240, height: 160 } },
      { id: "audio", type: "audio", config: { asset_id: "upstream", title: null }, position: { x: 0, y: 0 }, size: { width: 240, height: 160 } }
    );
    graph.edges.push(
      { id: "text-edge", sourceNodeId: "text", sourceHandle: "text", targetNodeId: "generation", targetHandle: "prompt" },
      { id: "audio-edge", sourceNodeId: "audio", sourceHandle: "audio", targetNodeId: "generation", targetHandle: "reference_audios" }
    );
    const store = setup(graph);
    expect(screen.getByRole("textbox", { name: "提示词" })).toHaveAttribute("contenteditable", "false");
    expect(screen.getByRole("textbox", { name: "提示词" })).toHaveTextContent("上游 @音频1");
    expect(screen.queryByText("音色 backup")).toBeNull();
    act(() => store.getState().removeEdge("text-edge"));
    act(() => store.getState().removeEdge("audio-edge"));
    expect(screen.getByRole("textbox", { name: "提示词" })).toHaveTextContent("本地台词");
    expect(screen.getByText("音色 backup")).toBeInTheDocument();
  });

  it("放大编辑器复用相同引用绑定，viewer 无素材写入口", () => {
    setup(definition(node({ local_prompt: "音色 one", local_prompt_parts: [{ type: "reference", key: "local:one", name: "音色 one" }],
      local_audio_slots: [{ id: "one", type: "speaker", speaker: "speaker" }] })), true);
    expect(screen.queryByLabelText("本地上传参考素材")).toBeNull();
    expect(screen.queryByRole("button", { name: "添加音色 ID" })).toBeNull();
    expect(screen.getByLabelText("输出格式")).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "放大模型提示词" }));
    expect(screen.getByRole("textbox", { name: "模型提示词放大编辑器" })).toHaveTextContent("@音频1");
    expect(screen.getByRole("textbox", { name: "模型提示词放大编辑器" })).toHaveAttribute("contenteditable", "false");
  });

  it("新增菜单包含音频生成", () => {
    const add = vi.fn();
    render(<AigcCanvasNodePicker onAdd={add} onClose={vi.fn()} position={{ left: 0, top: 0 }} />);
    fireEvent.click(screen.getByRole("option", { name: /音频生成/ }));
    expect(add).toHaveBeenCalledWith("audio_generation");
  });

  it("普通和放大编辑器支持键盘与中文输入法，手输引用不自动绑定", async () => {
    const store = setup(definition(node({ local_prompt: "手输 @音频1 ",
      local_audio_slots: [{ id: "one", type: "speaker", speaker: "voice-one" }, { id: "two", type: "speaker", speaker: "voice-two" }] })));
    const editor = screen.getByRole("textbox", { name: "提示词" });
    expect(editor.querySelector("[data-image-reference]")).toBeNull();
    typeText(editor, "@音频");
    await screen.findByRole("listbox");
    fireEvent.keyDown(editor, { key: "ArrowDown" });
    fireEvent.keyDown(editor, { key: "Enter" });
    expect(editor.querySelector("[data-image-reference]")).toHaveTextContent("@音频2");
    fireEvent.click(screen.getByRole("button", { name: "放大模型提示词" }));
    const expanded = screen.getByRole("textbox", { name: "模型提示词放大编辑器" });
    expect(expanded).toHaveFocus();
    typeText(expanded, "@");
    await within(screen.getByRole("dialog")).findByRole("listbox");
    fireEvent.compositionStart(expanded);
    fireEvent.keyDown(expanded, { key: "Escape", isComposing: true, keyCode: 229 });
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.queryByRole("listbox")).toBeNull();
    fireEvent.compositionEnd(expanded);
    await screen.findByRole("listbox");
    fireEvent.keyDown(expanded, { key: "Enter" });
    const config = (store.getState().definition.nodes[0] as AudioGenerationNode).config;
    expect(config.local_prompt_parts).toEqual([
      { type: "text", text: "手输 @音频1 " },
      { type: "reference", key: "local:two", name: "音色 voice-two" },
      { type: "reference", key: "local:one", name: "音色 voice-one" }
    ]);
  });

  it("上传前拒绝互斥文件且不发请求，上传晚到不覆盖新连线", async () => {
    const upload = vi.mocked(apiClient.uploadAigcMedia);
    upload.mockReset();
    const store = setup(definition(node({ local_asset_ids: { reference_images: ["image"] } })));
    fireEvent.change(screen.getByLabelText("本地上传参考素材"), { target: { files: [new File(["mp3"], "voice.mp3", { type: "audio/mpeg" })] } });
    expect(upload).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("互斥");
    act(() => store.getState().updateNodeConfig("generation", node().config));
    let resolve!: (asset: Asset) => void;
    upload.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    fireEvent.change(screen.getByLabelText("本地上传参考素材"), { target: { files: [new File(["mp3"], "voice.mp3", { type: "audio/mpeg" })] } });
    act(() => store.getState().addNode("audio"));
    const sourceId = store.getState().definition.nodes.find((candidate) => candidate.type === "audio")!.id;
    act(() => { store.getState().connect({ id: "new-wire", sourceNodeId: sourceId, sourceHandle: "audio", targetNodeId: "generation", targetHandle: "reference_audios" }); });
    await act(async () => resolve({ id: "late", status: "succeeded", type: "uploaded_audio", mime_type: "audio/mpeg", metadata: {}, created_at: "" } as Asset));
    expect((store.getState().definition.nodes[0] as AudioGenerationNode).config.local_audio_slots ?? []).toEqual([]);
    expect(screen.getByRole("alert")).toHaveTextContent("连线输入");
  });

  it.each([[1440, 900], [834, 1112], [390, 844]])("浮层在 %sx%s 的宽度不溢出且保持可滚动", (width, height) => {
    const canvas = { left: 0, top: 0, right: width, bottom: height, width, height };
    const anchor = { left: 100, top: 100, right: 340, bottom: 300, width: 240, height: 200 };
    const position = modelConfigPosition(canvas, anchor, 800, true, 680)!;
    expect(position.left).toBeGreaterThanOrEqual(0);
    expect(position.left + position.width).toBeLessThanOrEqual(width);
    expect(position.maxHeight).toBeLessThanOrEqual(height);
    expect(position.scrollPanel).toBe(true);
  });
});

describe("音频引用与结果集成", () => {
  it("仅接受规定格式，未知元数据不被当成超限", () => {
    expect(audioReferenceFileError(new File(["gif"], "animated.gif", { type: "image/gif" }))).toContain("JPEG/PNG/WebP");
    expect(audioReferenceFileError(new File(["bad"], "voice.mp3", { type: "image/png" }))).toBeTruthy();
    expect(audioReferenceFileError(new File(["wav"], "voice.wav", { type: "audio/wav" }))).toBeNull();
    expect(audioReferenceAssetCompatibility({ type: "generated_audio", metadata: {}, mime_type: "audio/mpeg", size_bytes: null } as Asset).state).toBe("pending");
    expect(audioReferenceAssetCompatibility({
      id: "long-audio", project_id: null, category: null, status: "succeeded", stage: null,
      type: "generated_audio", metadata: { duration_seconds: 31 }, mime_type: "audio/mpeg", size_bytes: 100,
      url: null, object_key: null, source_task_id: null, created_at: "", updated_at: ""
    }).state).toBe("incompatible");
  });
  it("手输引用保持文本，不可用的上游仍覆盖本地", () => {
    const model = node({ local_prompt: "@音频1", local_audio_slots: [{ id: "one", type: "speaker", speaker: "voice" }] });
    const graph = definition(model);
    graph.edges.push({ id: "missing", sourceNodeId: "unavailable", sourceHandle: "audio", targetNodeId: model.id, targetHandle: "reference_audios" });
    const inventory = audioReferenceInventory(graph, model);
    expect(inventory).toMatchObject([{ key: "edge:missing", assetId: null, speaker: null }]);
    expect(projectAudioPrompt(audioPromptParts(model.config), inventory)).toBe("@音频1");
    expect(projectAudioPrompt([{ type: "reference", key: "local:one", name: "备用音色" }], inventory)).toBe("备用音色");
    expect(audioFormatPatch("wav")).toEqual({ format: "wav", sample_rate: 40000 });
  });

  it("历史冲突可读可保存，并给出具体冲突", () => {
    const model = node({ local_asset_ids: { reference_images: ["image"] }, local_audio_slots: [{ id: "voice", type: "speaker", speaker: "voice" }] });
    expect(audioReferenceConflict(audioReferenceInventory(definition(model), model))).toContain("互斥");
    expect(() => serializeAigcEditorDefinition(definition(model))).not.toThrow();
  });

  it("generated_audio 在无 MIME 时仍可选；下载扩展名、命名、授权 URL 正确", () => {
    expect(isSelectableMediaAsset({ status: "succeeded", type: "generated_audio", mime_type: null } as Asset, "audio")).toBe(true);
    const asset: AigcResultAsset = { asset_id: "output", ordinal: 0, available: true, mime_type: "audio/wav",
      download_url: "/api/assets/output/content", metadata: { origin: "aigc", name: "片头.wav", name_scheme: "user_defined_v1" } };
    expect(getAigcAudioDownload(asset, "音频")).toMatchObject({ filename: "片头.wav" });
    expect(getAigcAudioDownload({ ...asset, available: false }, "音频")).toBeNull();
  });

  it("自动输出仅投影同 Run、成功结果，不改写 snapshot；合并保留用户修改和服务端节点", () => {
    const snapshot = definition();
    const current: AigcPipelineDefinitionV2 = { ...snapshot, nodes: [...snapshot.nodes,
      { id: "output", type: "audio", config: { asset_id: "saved", title: "用户标题", generated_by_model_node_id: "generation",
        generated_output_handle: "audio", generated_from_run_id: "current" }, position: { x: 420, y: 100 }, size: { width: 240, height: 160 } }],
    edges: [{ id: "managed", sourceNodeId: "generation", sourceHandle: "audio", targetNodeId: "output", targetHandle: "audio" }] };
    const detail: AigcPipelineRunDetail = {
      run: { id: "current", pipeline_id: "pipeline", run_number: 1, pipeline_revision: 1, mode: "full",
        start_node_id: null, source_run_id: null, source_node_id: null, status: "succeeded", definition_snapshot: snapshot,
        input_snapshot: {}, error: null, cancellation_requested: false, created_at: "", updated_at: "", started_at: null, finished_at: null },
      nodes: [{ node_id: "generation", included_in_plan: true, status: "succeeded", current_task_id: null,
        reused_from_task_id: null, input_hash: null, attempts: [], result: { kind: "assets", text: null, text_digest: null,
          assets: [{ asset_id: "fresh", ordinal: 0, available: true, mime_type: "audio/mpeg", download_url: "/api/assets/fresh/content" }] } }]
    };
    const before = JSON.stringify(snapshot);
    expect(projectAigcModalityRunResult(detail, "output", current)?.asset?.asset_id).toBe("fresh");
    expect(projectAigcModalityRunResult({ ...detail, run: { ...detail.run, id: "other-run" } }, "output", current)).toBeNull();
    expect(projectAigcModalityRunResult({ ...detail, nodes: [{ ...detail.nodes[0], status: "canceled" }] }, "output", current)).toBeNull();
    expect(JSON.stringify(snapshot)).toBe(before);
    const base = { definition: snapshot, name: "", description: "" };
    const local = { ...base, definition: definition(node({ local_prompt: "新的台词" })) };
    const merged = mergeAigcServerRevision(base, local, { ...base, definition: current });
    expect(merged.definition.nodes).toHaveLength(2);
    expect(merged.definition.nodes[0].config).toMatchObject({ local_prompt: "新的台词" });
    expect(merged.definition.nodes[1]).toMatchObject({ position: { x: 420, y: 100 }, config: { title: "用户标题" } });
    const store = makeStore(current);
    store.getState().removeEdge("managed");
    expect(store.getState().definition.nodes[1].config).toMatchObject({ asset_id: "saved", generated_by_model_node_id: null, generated_from_run_id: null });
  });
});

describe("audioFormatPatch 格式切换采样率", () => {
  it("MP3 默认 44100 切 WAV：44100 对 WAV 合法，保留 44100", () => {
    expect(audioFormatPatch("wav", 44100)).toEqual({ format: "wav", sample_rate: 44100 });
  });
  it("MP3 24000 切 WAV：24000 双格式合法，保留 24000", () => {
    expect(audioFormatPatch("wav", 24000)).toEqual({ format: "wav", sample_rate: 24000 });
  });
  it("WAV 40000 切 MP3：40000 对 MP3 不合法，回退 MP3 默认 44100", () => {
    expect(audioFormatPatch("mp3", 40000)).toEqual({ format: "mp3", sample_rate: 44100 });
  });
  it("WAV 24000 切 MP3：24000 双格式合法，保留 24000", () => {
    expect(audioFormatPatch("mp3", 24000)).toEqual({ format: "mp3", sample_rate: 24000 });
  });
  it("无当前采样率（缺省调用）时返回目标格式默认值", () => {
    expect(audioFormatPatch("wav")).toEqual({ format: "wav", sample_rate: 40000 });
    expect(audioFormatPatch("mp3")).toEqual({ format: "mp3", sample_rate: 44100 });
    expect(audioFormatPatch("mp3", undefined)).toEqual({ format: "mp3", sample_rate: 44100 });
  });
});
