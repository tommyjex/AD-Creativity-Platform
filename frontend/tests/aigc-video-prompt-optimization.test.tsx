import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AigcModelLocalInputs } from "@/components/workspace/aigc/aigc-model-local-inputs";
import { AigcPromptEditor, buildPromptOptimizationRequest } from "@/components/workspace/aigc/aigc-prompt-editor";
import { AigcVideoPromptOptimization } from "@/components/workspace/aigc/aigc-video-prompt-optimization";
import { AigcEditorStoreProvider, useAigcEditorStore } from "@/components/workspace/aigc/providers/aigc-editor-store-provider";
import { AigcQueryProvider } from "@/components/workspace/aigc/providers/aigc-query-provider";
import { createAigcEditorStore } from "@/lib/aigc/editor-store";
import type { AigcPipelineDefinitionV2, AigcPromptOptimizeResponse, AigcV2Node } from "@/lib/aigc/types";
import { projectVideoPrompt, videoPromptParts, videoReferenceInventory } from "@/lib/aigc/video-generation";
import { decodeVideoPrompt, encodeVideoPrompt } from "@/lib/aigc/video-prompt-optimization";

const optimize = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-client")>();
  return { ...actual, apiClient: { ...actual.apiClient, optimizeAigcPrompt: optimize } };
});

const position = { x: 0, y: 0 };
const size = { width: 240, height: 160 };
const product = { type: "reference", key: "local:reference_images:product", name: "包装照" } as const;
const camera = { type: "reference", key: "edge:footage-edge", name: "视频素材" } as const;
const localSummary = {
  source_type: "local", media_type: "image", target_handle: "reference_images",
  role: "reference_image", ordinal: 1
};
const wiredSummary = {
  source_node_id: "footage", source_handle: "video", media_type: "video",
  target_handle: "reference_videos", role: "reference_video", ordinal: 1
};

function setup(wiredPrompt = false) {
  const video: Extract<AigcV2Node, { type: "video_generation" }> = {
    id: "video-model", type: "video_generation", position, size,
    config: {
      model: "doubao-seedance-2-5-260628", generation_mode: "multimodal_reference",
      task_type: "generate", duration_seconds: 5, resolution: "720p", aspect_ratio: "16:9",
      generate_audio: true, local_prompt: "特写包装照",
      local_prompt_parts: [{ type: "text", text: "特写" }, product],
      local_asset_ids: { reference_images: ["product-asset", "extra-asset"], reference_videos: ["shadowed"] },
      local_reference_slots: { reference_images: ["product", "extra"] }
    }
  };
  const definition: AigcPipelineDefinitionV2 = {
    schemaVersion: 2,
    viewport: { x: 0, y: 0, zoom: 1 },
    nodes: [
      video,
      { id: "footage", type: "video", position, size, config: { asset_id: "footage-asset", title: null } },
      { id: "text", type: "text", position, size, config: { text: "上游原文（参考@图1）", title: null } }
    ],
    edges: [{
      id: "footage-edge", sourceNodeId: "footage", sourceHandle: "video",
      targetNodeId: video.id, targetHandle: "reference_videos"
    }]
  };
  if (wiredPrompt) definition.edges.push({
    id: "prompt-edge", sourceNodeId: "text", sourceHandle: "text", targetNodeId: video.id, targetHandle: "prompt"
  });
  const store = createAigcEditorStore();
  store.getState().initialize({ definition, description: "", entityId: "pipeline", mode: "pipeline", name: "Video", revision: 1 });
  const node = () => store.getState().definition.nodes.find((candidate) => candidate.id === video.id)!;
  const videoConfig = () => {
    const current = node();
    if (current.type !== "video_generation") throw new Error("expected video");
    return current.config;
  };
  return { definition, store, node, videoConfig };
}

function response(optimized_text: string): AigcPromptOptimizeResponse {
  return { optimized_text, optimized_reference_instructions: [], generation_type: null, optimization_explanation: "" };
}

function start(direction?: string) {
  fireEvent.click(screen.getByRole("button", { name: "AI 优化提示词" }));
  const dialog = screen.getByRole("dialog");
  if (direction) fireEvent.change(within(dialog).getByLabelText("优化方向（可选）"), { target: { value: direction } });
  fireEvent.click(within(dialog).getByRole("button", { name: "开始优化" }));
}

function deferred() {
  let resolve!: (value: AigcPromptOptimizeResponse) => void;
  optimize.mockReturnValueOnce(new Promise<AigcPromptOptimizeResponse>((done) => { resolve = done; }));
  return resolve;
}

function Composer() {
  const node = useAigcEditorStore((state) => state.definition.nodes.find(({ id }) => id === "video-model"))!;
  return <AigcModelLocalInputs node={node} mode="pipeline" readOnly={false} />;
}

describe("video prompt optimization", () => {
  beforeEach(() => optimize.mockReset());

  it("uses active media roles, restores requested bindings, and writes one undoable edit", async () => {
    const { store, videoConfig } = setup();
    const original = videoConfig();
    optimize.mockResolvedValueOnce(response("推近(参考@图1)，沿用（参考@视频1）。未知(参考@音频2)"));
    render(<AigcEditorStoreProvider store={store}>
      <AigcVideoPromptOptimization nodeId="video-model" />
    </AigcEditorStoreProvider>);

    start("加强运镜");
    expect(optimize).toHaveBeenCalledWith({
      target_type: "video_generation", target_node_id: "video-model",
      text: "特写(参考@图1)", optimization_direction: "加强运镜", reference_instructions: [],
      target_config: {
        model: original.model, generation_mode: "multimodal_reference", task_type: "generate",
        duration_seconds: 5, aspect_ratio: "16:9", generate_audio: true,
        references: [localSummary, { ...localSummary, ordinal: 2 }, wiredSummary]
      }
    }, { signal: expect.any(AbortSignal) });
    expect(await screen.findByRole("status")).toHaveTextContent("可撤销恢复");
    expect(videoConfig().local_prompt_parts).toEqual([
      { type: "text", text: "推近" }, product, { type: "text", text: "，沿用" },
      camera, { type: "text", text: "。未知(参考@音频2)" }
    ]);
    act(() => store.getState().undo());
    expect(videoConfig()).toEqual(original);
  });

  it("keeps the original prompt if the result loses a bound reference", async () => {
    const { store, videoConfig } = setup();
    optimize.mockResolvedValueOnce(response("移除图片引用"));
    render(<AigcEditorStoreProvider store={store}>
      <AigcVideoPromptOptimization nodeId="video-model" />
    </AigcEditorStoreProvider>);

    start();
    expect(await screen.findByRole("alert")).toHaveTextContent("已保留原文");
    expect(videoConfig().local_prompt).toBe("特写包装照");
  });

  it.each([
    ["包装正面.png", "包装正面.png"],
    ["素材（参考@图1）", "图片素材"]
  ])("uses safe fallback text for an optimizer-added reference named %s after source loss", async (title, expectedTitle) => {
    const { store, videoConfig } = setup();
    store.getState().updateNodeConfig("video-model", {
      ...videoConfig(), local_prompt: "特写", local_prompt_parts: undefined
    });
    store.getState().updateNodeConfig("footage", { asset_id: "footage-asset", title: "原始运镜" });
    const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    queryClient.setQueryData(["aigc", "selectable-media-assets"], [
      { id: "product-asset", status: "succeeded", mime_type: "image/png", metadata: { name: title } }
    ]);
    optimize.mockResolvedValueOnce(response("推近(参考@图1)，沿用(参考@视频1)"));
    render(<QueryClientProvider client={queryClient}><AigcEditorStoreProvider store={store}>
      <Composer />
    </AigcEditorStoreProvider></QueryClientProvider>);

    start();
    expect(await screen.findByRole("status")).toHaveTextContent("可撤销恢复");
    expect(videoPromptParts(videoConfig())).toEqual([
      { type: "text", text: "推近" }, { ...product, name: expectedTitle },
      { type: "text", text: "，沿用" }, { ...camera, name: "原始运镜" }
    ]);

    act(() => store.getState().updateNodeConfig("video-model", {
      ...videoConfig(),
      local_asset_ids: { ...videoConfig().local_asset_ids, reference_images: ["extra-asset"] },
      local_reference_slots: { reference_images: ["extra"] }
    }));
    const definition = store.getState().definition;
    const node = definition.nodes.find(({ id }) => id === "video-model");
    if (node?.type !== "video_generation") throw new Error("expected video");
    const inventory = videoReferenceInventory(definition, node);
    expect(inventory[0]).toMatchObject({ assetId: "extra-asset", index: 1 });
    expect(projectVideoPrompt(videoPromptParts(node.config), inventory)).toBe(`推近${expectedTitle}，沿用(参考@视频1)`);
  });

  it.each([
    ["text_to_video", "edit", "generate"],
    ["first_frame", "edit", "generate"],
    ["first_last_frame", "extend", "generate"],
    ["multimodal_reference", "edit", "edit"],
    ["multimodal_reference", "extend", "extend"]
  ] as const)("sends %s with %s as %s to the shared optimizer", (mode, task, expected) => {
    const { definition, node } = setup();
    const video = node();
    if (video.type !== "video_generation") throw new Error("expected video");
    const request = buildPromptOptimizationRequest(definition, {
      ...video, config: { ...video.config, generation_mode: mode, task_type: task }
    }, "特写", "", []);
    expect(request.target_config).toMatchObject({ generation_mode: mode, task_type: expected });
  });

  it("reports API failure and keeps optional direction empty when omitted", async () => {
    const { store, videoConfig } = setup();
    optimize.mockRejectedValueOnce(new Error("request failed"));
    render(<AigcEditorStoreProvider store={store}>
      <AigcVideoPromptOptimization nodeId="video-model" />
    </AigcEditorStoreProvider>);

    start();
    expect(optimize.mock.calls[0][0].optimization_direction).toBe("");
    expect(await screen.findByRole("alert")).not.toBeEmptyDOMElement();
    expect(screen.getByRole("button", { name: "开始优化" })).toBeEnabled();
    expect(videoConfig().local_prompt).toBe("特写包装照");
  });

  it("invalidates reordered inputs even if restored before a late response", async () => {
    const { store, videoConfig } = setup();
    const original = videoConfig();
    const resolve = deferred();
    render(<AigcEditorStoreProvider store={store}>
      <AigcVideoPromptOptimization nodeId="video-model" />
    </AigcEditorStoreProvider>);

    start();
    act(() => {
      store.getState().updateNodeConfig("video-model", {
        ...original,
        local_asset_ids: { ...original.local_asset_ids, reference_images: ["extra-asset", "product-asset"] },
        local_reference_slots: { reference_images: ["extra", "product"] }
      });
      store.getState().undo();
    });
    expect(screen.getByRole("status")).toHaveTextContent("本次优化结果未应用");
    expect(optimize.mock.calls[0][1].signal.aborted).toBe(true);
    await act(async () => resolve(response("迟到的优化(参考@图1)")));
    expect(videoConfig()).toEqual(original);
  });

  it("cancels an earlier request without affecting a new one", async () => {
    const { store, videoConfig } = setup();
    const resolveFirst = deferred();
    render(<AigcEditorStoreProvider store={store}>
      <AigcVideoPromptOptimization nodeId="video-model" />
    </AigcEditorStoreProvider>);

    start();
    fireEvent.click(screen.getByRole("button", { name: "取消优化" }));
    expect(optimize.mock.calls[0][1].signal.aborted).toBe(true);
    expect(screen.getByRole("status")).toHaveTextContent("已取消优化");

    const resolveSecond = deferred();
    start();
    await act(async () => resolveFirst(response("取消后迟到(参考@图1)")));
    expect(screen.getByRole("button", { name: "正在优化…" })).toBeDisabled();
    await act(async () => resolveSecond(response("最新结果(参考@图1)")));
    expect(videoConfig().local_prompt).toBe("最新结果包装照");
  });

  it("aborts on unmount and ignores the response even if the API does not abort", async () => {
    const { store, videoConfig } = setup();
    const resolve = deferred();
    const view = render(<AigcEditorStoreProvider store={store}>
      <AigcVideoPromptOptimization nodeId="video-model" />
    </AigcEditorStoreProvider>);

    start();
    view.unmount();
    expect(optimize.mock.calls[0][1].signal.aborted).toBe(true);
    await act(async () => resolve(response("迟到的优化(参考@图1)")));
    expect(videoConfig().local_prompt).toBe("特写包装照");
  });

  it("disables local optimization when wired, but gives the text optimizer the same inventory", async () => {
    const { store } = setup(true);
    const text = store.getState().definition.nodes.find((node) => node.type === "text")!;
    optimize.mockResolvedValueOnce(response("优化上游（参考@图1）"));
    render(<AigcQueryProvider><AigcEditorStoreProvider store={store}>
      <AigcVideoPromptOptimization nodeId="video-model" />
      <AigcPromptEditor node={text} />
    </AigcEditorStoreProvider></AigcQueryProvider>);

    expect(screen.getByRole("button", { name: "AI 优化提示词" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "优化提示词" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "开始优化" }));
    expect(optimize).toHaveBeenCalledWith(expect.objectContaining({
      target_type: "video_generation",
      text: "上游原文（参考@图1）",
      target_config: expect.objectContaining({
        references: [localSummary, { ...localSummary, ordinal: 2 }, wiredSummary]
      })
    }), { signal: expect.any(AbortSignal) });
    expect(await screen.findByText("提示词已优化，可撤销恢复。")).toBeInTheDocument();
    expect(store.getState().definition.nodes.find((node) => node.type === "text")?.config.text)
      .toBe("优化上游（参考@图1）");
  });

  it("keeps typed marker text unbound even when it collides with a structured reference", () => {
    const { definition, node } = setup();
    const video = node();
    if (video.type !== "video_generation") throw new Error("expected video");
    const inactive = { ...product, key: "local:reference_images:unavailable" };
    const parts = [{ type: "text", text: "原文（参考@图1）" } as const, product, inactive];
    const encoded = encodeVideoPrompt(parts, videoReferenceInventory(definition, video));
    expect(decodeVideoPrompt(encoded.text, encoded)).toEqual(parts);
    expect(decodeVideoPrompt(encoded.text.replace(/\[\[AIGC_VIDEO_REF_2\]\]/, ""), encoded)).toBeNull();
  });
});
