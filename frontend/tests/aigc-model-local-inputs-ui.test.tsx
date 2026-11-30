import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi, beforeEach, beforeAll, afterAll } from "vitest";
import { AigcModelLocalInputs, modelLocalInputPorts } from "@/components/workspace/aigc/aigc-model-local-inputs";
import { AigcQueryProvider } from "@/components/workspace/aigc/providers/aigc-query-provider";
import { AigcEditorStoreProvider, useAigcEditorStore } from "@/components/workspace/aigc/providers/aigc-editor-store-provider";
import { createAigcEditorStore } from "@/lib/aigc/editor-store";
import { AIGC_DEFAULT_TEXT_MODEL } from "@/lib/aigc/node-registry";
import { SEEDREAM_PRO_MODEL } from "@/lib/aigc/seedream-models";
import type { AigcPipelineDefinitionV2, AigcPromptOptimizeRequest, AigcV2Node } from "@/lib/aigc/types";
import type { Asset } from "@/lib/api-types";

const api = vi.hoisted(() => ({
  listAssets: vi.fn(), listToolAssets: vi.fn(), uploadAigcMedia: vi.fn(), optimizeAigcPrompt: vi.fn()
}));
vi.mock("@/lib/api-client", () => ({ apiClient: api, getPublicBackendBaseUrl: () => "", getUserFacingErrorMessage: () => "Upload failed" }));
beforeEach(() => {
  api.listAssets.mockResolvedValue([
    { id: "asset-a", status: "succeeded", mime_type: "image/png", metadata: { name: "Picture A" }, created_at: "2026-01-01", size_bytes: 100 },
    { id: "asset-b", status: "succeeded", mime_type: "image/png", metadata: { name: "Picture B" }, created_at: "2026-01-02", size_bytes: 100 }
  ]);
  api.listToolAssets.mockResolvedValue([]);
  api.uploadAigcMedia.mockReset();
  api.optimizeAigcPrompt.mockReset();
});

function llm(): AigcV2Node {
  return { id: "model", type: "llm", position: { x: 0, y: 0 }, size: { width: 320, height: 240 },
    config: { model: AIGC_DEFAULT_TEXT_MODEL, temperature: 0.7, system_prompt: "", local_prompt: "Local draft", local_asset_ids: { image: ["asset-a"] } } };
}
function makeStore(node = llm(), wired = false) {
  const definition: AigcPipelineDefinitionV2 = { schemaVersion: 2, viewport: { x: 0, y: 0, zoom: 1 }, nodes: [
    { id: "source", type: "text", position: { x: 0, y: 0 }, size: { width: 320, height: 240 }, config: { title: null, text: "Wired prompt" } },
    node
  ], edges: wired ? [{ id: "wire", sourceNodeId: "source", sourceHandle: "text", targetNodeId: "model", targetHandle: "prompt" }] : [] };
  return createAigcEditorStore({ definition, entityId: "test", name: "Test", description: "", mode: "pipeline", revision: 1 });
}
function Harness({ readOnly = false, mode = "pipeline", compact = false }: { readOnly?: boolean; mode?: "pipeline" | "template"; compact?: boolean }) {
  const node = useAigcEditorStore((state) => state.definition.nodes.find((item) => item.id === "model"))!;
  return <AigcModelLocalInputs node={node} readOnly={readOnly} mode={mode} compact={compact} />;
}
function mount(store = makeStore(), props: Parameters<typeof Harness>[0] = {}) {
  const wrapper = ({ children }: { children: React.ReactNode }) => <AigcQueryProvider><AigcEditorStoreProvider store={store}>{children}</AigcEditorStoreProvider></AigcQueryProvider>;
  return { store, ...render(<Harness {...props} />, { wrapper }) };
}

function imageNode(withReference = false): AigcV2Node {
  return {
    ...llm(), type: "image_to_image",
    config: {
      model: SEEDREAM_PRO_MODEL, operation: "image_to_image", auto_route: true,
      size: "2K", aspect_ratio: "1:1", format: "png",
      local_prompt: withReference ? "参考图商品作为主体" : "一张商品图",
      ...(withReference ? {
        local_asset_ids: { image: ["asset-a"] },
        local_image_slots: ["a"],
        local_prompt_parts: [
          { type: "reference", key: "local:a", name: "参考图" },
          { type: "text", text: "商品作为主体" }
        ]
      } : {})
    }
  };
}

describe("image prompt optimization", () => {
  it("uses effective text-to-image mode and supports canvas undo after expansion", async () => {
    api.optimizeAigcPrompt.mockResolvedValue({ optimized_text: "A product against soft daylight." });
    const { store } = mount(makeStore(imageNode()));
    fireEvent.click(screen.getByRole("button", { name: "放大模型提示词" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "AI 优化提示词" }));
    await screen.findByText("提示词已优化，可撤销恢复。");
    expect(api.optimizeAigcPrompt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      target_type: "text_to_image", text: "一张商品图",
      target_config: expect.objectContaining({ reference_image_count: 0, model: SEEDREAM_PRO_MODEL })
    }), expect.objectContaining({ signal: expect.any(AbortSignal) }));
    act(() => store.getState().undo());
    expect(store.getState().definition.nodes[1].config).toMatchObject({ local_prompt: "一张商品图" });
  });

  it.each(["kept", "removed", "duplicated"])("handles a reference marker that is %s", async (result) => {
    api.optimizeAigcPrompt.mockImplementation(async (request: AigcPromptOptimizeRequest) => {
      const marker = request.text.match(/\[\[AIGC_IMAGE_REF_\d+\]\]/)?.[0];
      return { optimized_text: `Keep the product ${result === "kept" ? marker :
        result === "duplicated" ? `${marker} ${marker}` : ""}` };
    });
    const { store } = mount(makeStore(imageNode(true)));
    fireEvent.click(screen.getByRole("button", { name: "AI 优化提示词" }));
    await screen.findByText(result === "kept" ? /提示词已优化/ : /已保留原文/);
    expect(api.optimizeAigcPrompt.mock.calls[0][0]).toMatchObject({
      target_type: "image_to_image", target_config: { reference_image_count: 1 }
    });
    expect(store.getState().definition.nodes[1].config).toMatchObject({
      local_prompt: result === "kept" ? "Keep the product 参考图" : "参考图商品作为主体",
      local_prompt_parts: expect.arrayContaining([{ type: "reference", key: "local:a", name: "参考图" }])
    });
  });

  it("leaves a concurrent edit intact and prevents a second request while pending", async () => {
    let resolve!: (value: { optimized_text: string }) => void;
    api.optimizeAigcPrompt.mockImplementation(() => new Promise((done) => { resolve = done; }));
    const { store } = mount(makeStore(imageNode()));
    const button = screen.getByRole("button", { name: "AI 优化提示词" });
    fireEvent.click(button);
    expect(button).toBeDisabled();
    fireEvent.click(button);
    const current = store.getState().definition.nodes[1];
    if (current.type !== "image_to_image") throw new Error("Expected image model fixture");
    act(() => store.getState().updateNodeConfig(current.id, { ...current.config, local_prompt: "新草稿" }));
    await act(async () => resolve({ optimized_text: "Stale result" }));
    expect(api.optimizeAigcPrompt).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("status")).toHaveTextContent("本次优化结果未应用");
    expect(store.getState().definition.nodes[1].config).toMatchObject({ local_prompt: "新草稿" });
  });

  it("keeps the original after an optimization failure and allows retry", async () => {
    api.optimizeAigcPrompt.mockRejectedValue(new Error("unavailable"));
    const { store } = mount(makeStore(imageNode()));
    const button = screen.getByRole("button", { name: "AI 优化提示词" });
    fireEvent.click(button);
    expect(await screen.findByRole("status")).toHaveTextContent("Upload failed");
    expect(button).toBeEnabled();
    expect(store.getState().definition.nodes[1].config).toMatchObject({ local_prompt: "一张商品图" });
  });

  it("does not offer optimization for a connected prompt or a read-only editor", () => {
    const wired = mount(makeStore(imageNode(), true));
    expect(screen.queryByRole("button", { name: "AI 优化提示词" })).toBeNull();
    wired.unmount();
    mount(makeStore(imageNode()), { readOnly: true });
    expect(screen.queryByRole("button", { name: "AI 优化提示词" })).toBeNull();
  });
});

describe("video composer inputs", () => {
  let restoreScroll: () => void;
  let restoreBounds: () => void;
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
    restoreScroll();
    restoreBounds();
    Reflect.deleteProperty(Range.prototype, "getClientRects");
    Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
  });
  const videoNode = (config: Partial<Extract<AigcV2Node, { type: "video_generation" }>["config"]> = {}): AigcV2Node => ({
    ...llm(), type: "video_generation", config: {
      model: "doubao-seedance-2-5-260628", generation_mode: "multimodal_reference", resolution: "720p",
      aspect_ratio: "adaptive", duration_seconds: -1, generate_audio: true,
      local_asset_ids: { reference_images: ["asset-a", "asset-b"], reference_videos: ["clip"], reference_audios: ["voice"] },
      local_reference_slots: { reference_images: ["a", "b"], reference_videos: ["v"], reference_audios: ["s"] },
      ...config
    }
  });
  const refA = { type: "reference", key: "local:reference_images:a", name: "Picture A" } as const;
  const localPrompt = () => screen.getByRole("textbox", { name: "提示词" });
  const videoConfig = (store: ReturnType<typeof makeStore>) => store.getState().definition.nodes.find((item) => item.id === "model")?.config;
  function typeText(editor: HTMLElement, text: string) {
    editor.focus();
    const typed = document.createTextNode(text);
    editor.append(typed);
    document.getSelection()?.collapse(typed, typed.length);
    fireEvent.input(editor, { inputType: "insertText", data: text });
  }

  it("routes mixed files from a single upload input and displays a mixed library", async () => {
    api.listToolAssets.mockResolvedValue([
      { id: "library-clip", status: "succeeded", mime_type: "video/mp4", metadata: { name: "Library clip" }, created_at: "2026-01-03" },
      { id: "library-voice", status: "succeeded", mime_type: "audio/mpeg", metadata: { name: "Library voice" }, created_at: "2026-01-04" }
    ]);
    api.uploadAigcMedia.mockImplementation(async (kind: string) => ({
      id: `uploaded-${kind}`, status: "succeeded", mime_type: `${kind}/${kind === "image" ? "png" : kind === "video" ? "mp4" : "mpeg"}`,
      metadata: { name: `Uploaded ${kind}` }, created_at: "2026-01-05"
    }));
    const { store } = mount(makeStore(videoNode({ local_asset_ids: {}, local_reference_slots: {} })), { compact: true });
    const input = screen.getByLabelText("本地上传参考素材");
    expect(screen.getAllByLabelText("本地上传参考素材")).toHaveLength(1);
    expect(input).toHaveAttribute("multiple");
    fireEvent.change(input, { target: { files: [
      new File(["image"], "still.PNG"),
      new File(["video"], "clip.MOV", { type: "application/octet-stream" }),
      new File(["audio"], "voice.mp3", { type: "audio/mpeg" })
    ] } });
    await waitFor(() => expect(videoConfig(store)).toMatchObject({
      local_asset_ids: { reference_images: ["uploaded-image"], reference_videos: ["uploaded-video"], reference_audios: ["uploaded-audio"] }
    }));
    expect(api.uploadAigcMedia.mock.calls.map(([kind]) => kind)).toEqual(["image", "video", "audio"]);
    fireEvent.click(await screen.findByRole("button", { name: "从资产库选择参考素材" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("button", { name: "选择参考素材：Picture A" })).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "选择参考素材：Library clip" })).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "选择参考素材：Library voice" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "确认选择" }));
    expect(videoConfig(store)).toMatchObject({ local_asset_ids: { reference_audios: ["uploaded-audio", "library-voice"] } });
  });

  it("skips full types and mismatched files without uploading or discarding existing references", async () => {
    const ids = Array.from({ length: 10 }, (_, index) => `clip-${index}`);
    const { store } = mount(makeStore(videoNode({ local_asset_ids: { reference_videos: ids } })), { compact: true });
    fireEvent.change(screen.getByLabelText("本地上传参考素材"), { target: { files: [
      new File(["video"], "clip.mp4", { type: "video/mp4" }),
      new File(["wrong"], "voice.mp3", { type: "image/png" })
    ] } });
    await screen.findByRole("alert");
    expect(api.uploadAigcMedia).not.toHaveBeenCalled();
    expect(videoConfig(store)).toMatchObject({ local_asset_ids: { reference_videos: ids } });
  });

  it("shows matching typed cards and inserts a filtered choice by keyboard without binding legacy text", async () => {
    const { store } = mount(makeStore(videoNode({ local_prompt: "已有 @图片1 " })), { compact: true });
    expect(screen.getByText("@图片1")).toBeInTheDocument();
    expect(screen.getByText("@视频1")).toBeInTheDocument();
    expect(screen.getByText("@音频1")).toBeInTheDocument();
    const editor = localPrompt();
    expect(editor.querySelector("[data-image-reference]")).toBeNull();
    typeText(editor, "@视频");
    const list = await screen.findByRole("listbox", { name: "参考素材候选" });
    expect(within(list).getAllByRole("option")).toHaveLength(1);
    fireEvent.keyDown(editor, { key: "Enter" });
    expect(editor).toHaveFocus();
    expect(editor.querySelector("[data-image-reference]")).toHaveTextContent("@视频1");
    expect(videoConfig(store)).toMatchObject({
      local_prompt_parts: [{ type: "text", text: "已有 @图片1 " }, { type: "reference", key: "local:reference_videos:v" }]
    });
  });

  it("keeps the composer and expanded editor open during IME and closes candidate before dialog", async () => {
    const { store } = mount(makeStore(videoNode()), { compact: true });
    const expand = screen.getByRole("button", { name: "放大模型提示词" });
    fireEvent.click(expand);
    const editor = screen.getByRole("textbox", { name: "模型提示词放大编辑器" });
    expect(editor).toHaveFocus();
    typeText(editor, "@");
    await screen.findByRole("listbox");
    fireEvent.compositionStart(editor);
    fireEvent.keyDown(editor, { key: "Enter", isComposing: true, keyCode: 229 });
    fireEvent.keyDown(editor, { key: "Escape", isComposing: true, keyCode: 229 });
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(videoConfig(store)).not.toHaveProperty("local_prompt_parts", expect.any(Array));
    fireEvent.compositionEnd(editor);
    const list = await screen.findByRole("listbox");
    expect(within(list).getAllByRole("option")).toHaveLength(4);
    fireEvent.keyDown(editor, { key: "ArrowDown" });
    expect(within(list).getByRole("option", { selected: true })).toHaveTextContent("@图片2");
    fireEvent.keyDown(editor, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(editor).toHaveFocus();
    fireEvent.keyDown(editor, { key: "Escape" });
    await waitFor(() => expect(expand).toHaveFocus());
  });

  it("exposes expanded audio candidates inside the dialog and inserts them by click", async () => {
    const { store } = mount(makeStore(videoNode()), { compact: true });
    fireEvent.click(screen.getByRole("button", { name: "放大模型提示词" }));
    const dialog = screen.getByRole("dialog", { name: "模型提示词" });
    const editor = within(dialog).getByRole("textbox", { name: "模型提示词放大编辑器" });
    typeText(editor, "@音频");

    const list = await within(dialog).findByRole("listbox", { name: "参考素材候选" });
    expect(editor).toHaveAttribute("aria-controls", list.id);
    const candidate = within(list).getByRole("option", { name: /音频1/ });
    fireEvent.mouseDown(candidate);
    fireEvent.click(candidate);

    expect(dialog).toBeInTheDocument();
    expect(editor).toHaveFocus();
    expect(within(dialog).queryByRole("listbox")).toBeNull();
    expect(videoConfig(store)).toMatchObject({
      local_prompt_parts: [expect.objectContaining({ type: "reference", key: "local:reference_audios:s" })]
    });
  });

  it("filters by asset name and keeps focus when clicking a candidate", async () => {
    const { store } = mount(makeStore(videoNode()), { compact: true });
    await screen.findByRole("img", { name: "Picture B" });
    const editor = localPrompt();
    typeText(editor, "@Picture");
    const list = await screen.findByRole("listbox");
    const candidate = within(list).getByRole("option", { name: /Picture B/ });
    fireEvent.mouseDown(candidate);
    fireEvent.click(candidate);
    expect(editor).toHaveFocus();
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(videoConfig(store)).toMatchObject({
      local_prompt: "Picture B",
      local_prompt_parts: [{ type: "reference", key: "local:reference_images:b", name: "Picture B" }]
    });
  });

  it("renumbers the same local slot on reorder and restores it after a wire or mode switch", async () => {
    const store = makeStore(videoNode({ local_prompt: "Picture A", local_prompt_parts: [refA] }));
    store.setState((state) => ({ definition: { ...state.definition, nodes: [...state.definition.nodes,
      { ...llm(), id: "image-source", type: "image", config: { asset_id: "asset-b", bbox: null, bbox_asset_id: null, title: null } }
    ] } }));
    mount(store, { compact: true });
    const chip = () => localPrompt().querySelector("[data-image-reference]");
    expect(chip()).toHaveTextContent("@图片1");
    fireEvent.click(screen.getByRole("button", { name: "前移参考图片2" }));
    expect(chip()).toHaveTextContent("@图片2");
    expect(videoConfig(store)).toMatchObject({ local_reference_slots: { reference_images: ["b", "a"] }, local_prompt_parts: [refA] });
    act(() => { expect(store.getState().connect({
      id: "wire-image", sourceNodeId: "image-source", sourceHandle: "image", targetNodeId: "model", targetHandle: "reference_images"
    })).toBe(true); });
    expect(screen.getByTestId("model-wired-reference_images")).toHaveTextContent("@图片1");
    expect(screen.queryByLabelText("本地上传参考图片")).toBeNull();
    expect(screen.getByLabelText("本地上传参考素材")).toBeInTheDocument();
    expect(screen.getByLabelText("本地上传参考素材").getAttribute("accept")).not.toContain("image/");
    expect(chip()).toHaveAttribute("data-missing");
    expect(chip()).toHaveTextContent("Picture A");
    act(() => store.getState().removeEdge("wire-image"));
    expect(chip()).toHaveTextContent("@图片2");
    const node = store.getState().definition.nodes.find((item) => item.id === "model")!;
    if (node.type !== "video_generation") throw new Error("Expected video fixture");
    act(() => store.getState().updateNodeConfig(node.id, { ...node.config, generation_mode: "first_last_frame" }));
    expect(chip()).toHaveAttribute("data-missing");
    expect(screen.getByLabelText("本地上传首帧")).toBeInTheDocument();
    expect(screen.getByLabelText("本地上传尾帧")).toBeInTheDocument();
    await act(async () => typeText(localPrompt(), "@"));
    expect(screen.queryByRole("listbox")).toBeNull();
    act(() => {
      const current = store.getState().definition.nodes.find((item) => item.id === "model")!;
      if (current.type !== "video_generation") throw new Error("Expected video fixture");
      store.getState().updateNodeConfig(node.id, { ...current.config, generation_mode: "multimodal_reference" });
    });
    expect(chip()).toHaveTextContent("@图片2");
    fireEvent.click(screen.getByRole("button", { name: "移除参考图片2" }));
    expect(chip()).toHaveAttribute("data-missing");
    expect(screen.getByText(/失效引用将按素材名称发送/)).toBeInTheDocument();
  });

  it("selects a duplicate with a new slot, and does not attach an upload after its port becomes inactive", async () => {
    let complete!: (asset: Pick<Asset, "id">) => void;
    api.uploadAigcMedia.mockImplementation(() => new Promise((resolve) => { complete = resolve; }));
    const { store } = mount(makeStore(videoNode()), { compact: true });
    const picker = await screen.findByRole("button", { name: "从资产库选择参考素材" });
    await waitFor(() => expect(picker).toBeEnabled());
    fireEvent.click(picker);
    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "选择参考素材：Picture A" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "确认选择" }));
    expect(videoConfig(store)).toMatchObject({
      local_asset_ids: { reference_images: ["asset-a", "asset-b", "asset-a"] },
      local_reference_slots: { reference_images: ["a", "b", expect.not.stringMatching(/^[ab]$/)] }
    });
    fireEvent.change(screen.getByLabelText("本地上传参考素材"), { target: { files: [new File(["clip"], "clip.mp4", { type: "video/mp4" })] } });
    expect(api.uploadAigcMedia).toHaveBeenCalledWith("video", expect.any(File), { filename: "clip.mp4", mimeType: "video/mp4" });
    const node = store.getState().definition.nodes.find((item) => item.id === "model")!;
    if (node.type !== "video_generation") throw new Error("Expected video fixture");
    act(() => store.getState().updateNodeConfig(node.id, { ...node.config, generation_mode: "text_to_video" }));
    await act(async () => complete({ id: "late-video" }));
    expect(videoConfig(store)).toMatchObject({ generation_mode: "text_to_video", local_asset_ids: { reference_videos: ["clip"] } });
  });

  it("accepts an audio upload without overwriting prompt or other port edits, and blocks read-only changes", async () => {
    let complete!: (asset: Pick<Asset, "id">) => void;
    api.uploadAigcMedia.mockImplementation(() => new Promise((resolve) => { complete = resolve; }));
    const store = makeStore(videoNode());
    const first = mount(store, { compact: true });
    fireEvent.change(screen.getByLabelText("本地上传参考素材"), { target: { files: [new File(["audio"], "audio.mp3", { type: "audio/mpeg" })] } });
    await act(async () => typeText(localPrompt(), "Updated prompt"));
    fireEvent.click(screen.getByRole("button", { name: "移除参考视频1" }));
    await act(async () => complete({ id: "new-voice" }));
    expect(videoConfig(store)).toMatchObject({
      local_prompt: "Updated prompt", local_asset_ids: { reference_videos: [], reference_audios: ["voice", "new-voice"] },
      local_reference_slots: { reference_audios: ["s", expect.any(String)] }
    });
    first.unmount();
    mount(store, { compact: true, readOnly: true });
    expect(localPrompt()).toHaveAttribute("contenteditable", "false");
    expect(screen.queryByLabelText("本地上传参考素材")).toBeNull();
    expect(screen.queryByRole("button", { name: "移除参考音频1" })).toBeNull();
  });
});

describe("model local input configuration", () => {
  it("writes prompt immediately to the store and preserves it across unmount/reopen", () => {
    const first = mount();
    fireEvent.change(screen.getByLabelText("提示词"), { target: { value: "Newest prompt" } });
    expect(first.store.getState().dirty).toBe(true);
    expect(first.store.getState().definition.nodes.find((item) => item.id === "model")?.config).toMatchObject({ local_prompt: "Newest prompt" });
    first.unmount();
    mount(first.store);
    expect(screen.getByLabelText("提示词")).toHaveValue("Newest prompt");
  });
  it("shows wired read-only content without overwriting the retained local prompt", () => {
    const { store } = mount(makeStore(llm(), true));
    expect(screen.getByTestId("model-wired-prompt")).toHaveTextContent("Wired prompt");
    expect(screen.queryByLabelText("提示词")).toBeNull();
    act(() => store.getState().removeEdge("wire"));
    expect(screen.getByLabelText("提示词")).toHaveValue("Local draft");
  });
  it("ignores invalid wired port types rather than hiding the effective local prompt", () => {
    const store = makeStore(llm(), true);
    const definition = store.getState().definition;
    definition.edges[0].sourceHandle = "image";
    mount(store);
    expect(screen.queryByTestId("model-wired-prompt")).toBeNull();
    expect(screen.getByLabelText("提示词")).toHaveValue("Local draft");
  });
  it("shows video-tool input only, and preserves mode-specific video reference ports", () => {
    for (const type of ["video_enhancement", "video_face_blur", "video_subtitle_extraction"] as const) {
      expect(modelLocalInputPorts({ ...llm(), type, config: {} } as AigcV2Node, []).map((port) => port.id)).toEqual(["video"]);
    }
    const video: AigcV2Node = { ...llm(), type: "video_generation", config: {
      model: "doubao-seedance-2-5-260628", generation_mode: "first_last_frame", resolution: "720p",
      aspect_ratio: "adaptive", duration_seconds: -1, generate_audio: true
    } };
    expect(modelLocalInputPorts(video, []).map((port) => port.id)).toEqual(["prompt", "first_frame", "last_frame"]);
    expect(modelLocalInputPorts({ ...video, config: { ...video.config, generation_mode: "multimodal_reference" } }, [])
      .map((port) => port.id)).toEqual(["prompt", "reference_images", "reference_videos", "reference_audios"]);
  });
  it("reuses the asset Dialog and replaces a single-port reference without deleting the asset", async () => {
    const { store } = mount();
    fireEvent.click(await screen.findByRole("button", { name: "从资产库选择图片" }));
    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "选择图片：Picture B" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "确认选择" }));
    expect(store.getState().definition.nodes.find((item) => item.id === "model")?.config).toMatchObject({ local_asset_ids: { image: ["asset-b"] } });
    fireEvent.click(screen.getByRole("button", { name: "移除图片1" }));
    expect(store.getState().definition.nodes.find((item) => item.id === "model")?.config).toMatchObject({ local_asset_ids: { image: [] } });
    expect(api.uploadAigcMedia).not.toHaveBeenCalled();
  });
  it("keeps prompt edits made during an upload and stores only the returned ID", async () => {
    let complete!: (asset: Asset) => void;
    api.uploadAigcMedia.mockImplementation(() => new Promise<Asset>((resolve) => { complete = resolve; }));
    const { store } = mount();
    await screen.findByRole("button", { name: "从资产库选择图片" });
    fireEvent.change(screen.getByLabelText("本地上传图片"), { target: { files: [new File(["image"], "image.png", { type: "image/png" })] } });
    fireEvent.change(screen.getByLabelText("提示词"), { target: { value: "Edited while uploading" } });
    await act(async () => complete({ id: "uploaded", project_id: null, type: "uploaded_image", category: null,
      status: "succeeded", stage: null, object_key: "image.png", url: "https://signed.invalid", size_bytes: 100,
      source_task_id: null, updated_at: "2026-01-03", mime_type: "image/png", created_at: "2026-01-03", metadata: {} }));
    await waitFor(() => expect(store.getState().definition.nodes.find((item) => item.id === "model")?.config).toMatchObject({
      local_prompt: "Edited while uploading", local_asset_ids: { image: ["uploaded"] }
    }));
    expect(JSON.stringify(store.getState().definition)).not.toContain("signed.invalid");
  });
  it("read-only users cannot modify or upload; templates retain prompt editing but no concrete assets", () => {
    const first = mount(makeStore(), { readOnly: true });
    expect(screen.getByLabelText("提示词")).toHaveAttribute("readonly");
    expect(screen.queryByLabelText("本地上传图片")).toBeNull();
    expect(screen.queryByRole("button", { name: "移除图片1" })).toBeNull();
    first.unmount();
    mount(makeStore(), { mode: "template" });
    expect(screen.getByLabelText("提示词")).not.toHaveAttribute("readonly");
    expect(screen.queryByLabelText("本地上传图片")).toBeNull();
    expect(screen.getByText(/模板不保存具体素材/)).toBeInTheDocument();
  });
  it("offers ordered references only on active image-operation ports", async () => {
    const node: AigcV2Node = { ...llm(), type: "image_to_image", config: { model: SEEDREAM_PRO_MODEL,
      operation: "image_to_image", generation_mode: "basic", size: "2K", aspect_ratio: "1:1", format: "png",
      local_asset_ids: { image: ["asset-a", "asset-b"], edit_image: ["editing"] } } };
    const { store } = mount(makeStore(node));
    await screen.findByText(/Picture B/);
    fireEvent.click(screen.getByRole("button", { name: "上移图片2" }));
    expect(store.getState().definition.nodes.find((item) => item.id === "model")?.config).toMatchObject({
      local_asset_ids: { image: ["asset-b", "asset-a"], edit_image: ["editing"] }
    });
    expect(modelLocalInputPorts(node, []).map((port) => port.id)).toEqual(["image", "prompt"]);
    expect(modelLocalInputPorts({ ...node, config: { ...node.config, operation: "text_to_image" } }, []).map((port) => port.id)).toEqual(["prompt"]);
    expect(modelLocalInputPorts({ ...node, config: { ...node.config, operation: "image_edit" } }, []).map((port) => port.id)).toEqual(["edit_image", "edit_layer", "prompt"]);
  });
});
