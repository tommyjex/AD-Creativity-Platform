import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { NodeProps } from "@xyflow/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { NodeConfig } from "@/components/workspace/aigc/aigc-editor";
import { AigcFlowNodeCard, type AigcFlowNode } from "@/components/workspace/aigc/aigc-flow-node";
import { AigcNodeInteractionProvider } from "@/components/workspace/aigc/aigc-node-interaction-context";
import { buildPromptOptimizationRequest } from "@/components/workspace/aigc/aigc-prompt-editor";
import { AigcRunActionsProvider } from "@/components/workspace/aigc/aigc-run-context";
import { AigcEditorStoreProvider, useAigcEditorStore } from "@/components/workspace/aigc/providers/aigc-editor-store-provider";
import { AigcQueryProvider } from "@/components/workspace/aigc/providers/aigc-query-provider";
import { createAigcEditorStore } from "@/lib/aigc/editor-store";
import { validateVideoGenerationAssets, validateVideoGenerationDefinition } from "@/lib/aigc/video-generation";
import type { AigcPipelineDefinitionV2, AigcV2Node, VideoGenerationConfig as VideoConfig } from "@/lib/aigc/types";
import type { Asset } from "@/lib/api-types";
import { SEEDANCE_DEFAULT_MODEL } from "@/lib/seedance";

const FLASH = "doubao-seedance-2-5-flash-261115";
const apiMocks = vi.hoisted(() => ({
  listAssets: vi.fn(),
  listToolAssets: vi.fn(),
  createAigcPipelineRun: vi.fn()
}));

vi.mock("@/lib/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-client")>();
  return { ...actual, apiClient: { ...actual.apiClient, ...apiMocks } };
});

vi.mock("@xyflow/react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@xyflow/react")>();
  return {
    ...actual,
    Handle: (props: { id?: string; isConnectable?: boolean; "aria-label"?: string }) => (
      <span
        aria-label={props["aria-label"]}
        data-connectable={String(props.isConnectable)}
        data-testid={`handle-${props.id}`}
      />
    ),
    NodeResizer: () => null
  };
});

type VideoNode = Extract<AigcV2Node, { type: "video_generation" }>;

function videoNode(config: Partial<VideoConfig> = {}): VideoNode {
  return {
    id: "generation",
    type: "video_generation",
    position: { x: 0, y: 0 },
    size: { width: 320, height: 240 },
    config: {
      model: SEEDANCE_DEFAULT_MODEL,
      generation_mode: "multimodal_reference",
      task_type: "generate",
      resolution: "1080p",
      aspect_ratio: "21:9",
      duration_seconds: 30,
      generate_audio: true,
      ...config
    }
  };
}

function definition(
  node = videoNode(),
  counts = { images: 0, videos: 0, audios: 0 }
): AigcPipelineDefinitionV2 {
  const value: AigcPipelineDefinitionV2 = {
    schemaVersion: 2,
    viewport: { x: 0, y: 0, zoom: 1 },
    nodes: [
      {
        id: "prompt",
        type: "text",
        position: { x: 0, y: 0 },
        size: { width: 320, height: 240 },
        config: { title: null, text: "Preserve the product and camera motion" }
      },
      node
    ],
    edges: [
      { id: "prompt-edge", sourceNodeId: "prompt", sourceHandle: "text", targetNodeId: node.id, targetHandle: "prompt" }
    ]
  };
  for (const [kind, count, handle] of [
    ["image", counts.images, "reference_images"],
    ["video", counts.videos, "reference_videos"],
    ["audio", counts.audios, "reference_audios"]
  ] as const) {
    for (let index = 0; index < count; index++) {
      const id = `${kind}-${index}`;
      const base = { id, position: { x: 0, y: 0 }, size: { width: 320, height: 240 } };
      const source: AigcV2Node = kind === "image"
        ? { ...base, type: "image", config: { title: null, asset_id: id, bbox: null, bbox_asset_id: null } }
        : { ...base, type: kind, config: { title: null, asset_id: id } };
      value.nodes.push(source);
      value.edges.push({
        id: `${id}-edge`, sourceNodeId: id, sourceHandle: kind,
        targetNodeId: node.id, targetHandle: handle
      });
    }
  }
  return value;
}

function makeStore(value: AigcPipelineDefinitionV2) {
  return createAigcEditorStore({
    definition: value, entityId: "flash-ui-test", name: "Video",
    description: "", mode: "pipeline", revision: 1
  });
}

function Harness({ canvas = false }: { canvas?: boolean }) {
  const node = useAigcEditorStore((state) =>
    state.definition.nodes.find((candidate) => candidate.id === (state.selectedNodeId ?? "generation"))
  );
  if (node?.type !== "video_generation") return null;
  return (
    <>
      <NodeConfig mode="pipeline" node={node} runDetail={undefined} />
      {canvas ? (
        <AigcFlowNodeCard {...({
          id: node.id, data: { node }, type: node.type, selected: false,
          dragging: false, isConnectable: true,
          positionAbsoluteX: 0, positionAbsoluteY: 0, zIndex: 0
        } as NodeProps<AigcFlowNode>)} />
      ) : null}
    </>
  );
}

async function renderConfig(value = definition(), canvas = false) {
  const store = makeStore(value);
  const continueFromNode = vi.fn();
  render(
    <AigcQueryProvider>
      <AigcEditorStoreProvider store={store}>
        <AigcNodeInteractionProvider>
          <AigcRunActionsProvider value={{
            continueFromNode, openLayerEditor: vi.fn(), pendingForNode: () => false
          }}>
            <Harness canvas={canvas} />
          </AigcRunActionsProvider>
        </AigcNodeInteractionProvider>
      </AigcEditorStoreProvider>
    </AigcQueryProvider>
  );
  await waitFor(() => expect(apiMocks.listAssets).toHaveBeenCalled());
  return { store, continueFromNode };
}

function target(value: AigcPipelineDefinitionV2): VideoNode {
  const node = value.nodes.find((candidate) => candidate.id === "generation");
  if (node?.type !== "video_generation") throw new Error("missing video node");
  return node;
}

function mediaAsset(id: string, duration: number): Asset {
  return {
    id, project_id: null, type: id.startsWith("audio") ? "uploaded_audio" : "uploaded_video",
    category: null, status: "succeeded", stage: null, url: null,
    object_key: null, mime_type: null, size_bytes: null, source_task_id: null,
    created_at: "2026-11-19T00:00:00Z", updated_at: "2026-11-19T00:00:00Z",
    metadata: {
      inspection_version: 1, duration_seconds: duration,
      width: 3840, height: 2160
    }
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  apiMocks.listAssets.mockResolvedValue([]);
  apiMocks.listToolAssets.mockResolvedValue([]);
});

describe("Seedance Flash node selection", () => {
  it("uses the exact ID, dynamic 480p/720p and intelligent/4..30 duration options", async () => {
    await renderConfig();
    expect(screen.getByLabelText("模型")).toHaveValue(SEEDANCE_DEFAULT_MODEL);
    expect(screen.getByRole("option", { name: "Seedance 2.5 Flash" })).toHaveValue(FLASH);
    fireEvent.change(screen.getByLabelText("模型"), { target: { value: FLASH } });
    expect(within(screen.getByLabelText("分辨率")).getAllByRole("option").map((item) => item.textContent))
      .toEqual(["480p", "720p"]);
    expect(within(screen.getByLabelText("时长")).getAllByRole("option").map((item) => (item as HTMLOptionElement).value))
      .toEqual(["-1", ...Array.from({ length: 27 }, (_, index) => String(index + 4))]);
    expect(screen.getByText(/全模态上限/)).toHaveTextContent("图片 10、视频 5、音频 5");
    expect(screen.getByText(/输入时长/)).toHaveTextContent(/视频 2-30 秒\/个，\s*音频 2-30 秒\/段；视频、音频各自合计不超过 30 秒/);
    fireEvent.change(screen.getByLabelText("任务类型"), { target: { value: "edit" } });
    expect(screen.getByText(/输入时长/)).toHaveTextContent("视频 4-30 秒/个");
    fireEvent.change(screen.getByLabelText("任务类型"), { target: { value: "extend" } });
    expect(screen.getByText(/输入时长/)).toHaveTextContent("视频 2-30 秒/个");
  });

  it("normalizes 1080p visibly, keeps 11 edges locatable and updates real canvas ports", async () => {
    const value = definition(videoNode(), { images: 11, videos: 0, audios: 0 });
    const { store, continueFromNode } = await renderConfig(value, true);
    const before = structuredClone(store.getState().definition);
    fireEvent.change(screen.getByLabelText("模型"), { target: { value: FLASH } });
    expect(screen.getByLabelText("分辨率")).toHaveValue("720p");
    expect(screen.getByRole("status")).toHaveTextContent("分辨率已从 1080p 恢复为 720p");
    expect(screen.getByRole("status")).toHaveTextContent("未触发生成");
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("最多连接 10 个素材，当前为 11 个");
    expect(alert).toHaveAttribute("data-node-id", "generation");
    expect(alert).toHaveAttribute("data-port-id", "reference_images");
    expect(screen.getByText("图片 11/10")).toBeInTheDocument();
    expect(screen.getByText("视频 0/5")).toBeInTheDocument();
    expect(screen.getByText("音频 0/5")).toBeInTheDocument();
    expect(screen.getByTestId("handle-reference_images")).toHaveAttribute("data-connectable", "false");
    expect(store.getState().definition.edges).toEqual(before.edges);
    expect(store.getState().definition.nodes.filter((node) => node.id !== "generation"))
      .toEqual(before.nodes.filter((node) => node.id !== "generation"));
    expect(target(store.getState().definition)).toEqual({
      ...target(before), config: { ...target(before).config, model: FLASH, resolution: "720p" }
    });
    expect(continueFromNode).not.toHaveBeenCalled();
    expect(apiMocks.createAigcPipelineRun).not.toHaveBeenCalled();
    act(() => store.getState().removeEdge("image-10-edge"));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("图片 10/10")).toBeInTheDocument();
  });

  it.each([480, 720])("preserves %sp and 30/-1 durations without a normalization notice", async (resolution) => {
    const { store } = await renderConfig(definition(videoNode({ resolution: `${resolution}p` as "480p" | "720p" })));
    for (const duration of [30, -1]) {
      fireEvent.change(screen.getByLabelText("模型"), { target: { value: SEEDANCE_DEFAULT_MODEL } });
      fireEvent.change(screen.getByLabelText("时长"), { target: { value: String(duration) } });
      fireEvent.change(screen.getByLabelText("模型"), { target: { value: FLASH } });
      expect(screen.getByLabelText("时长")).toHaveValue(String(duration));
      expect(screen.getByLabelText("分辨率")).toHaveValue(`${resolution}p`);
      expect(target(store.getState().definition).config).toMatchObject({ model: FLASH, duration_seconds: duration });
      expect(screen.queryByRole("status")).toBeNull();
    }
  });

  it("does not carry a model-change notice to another selected video node", async () => {
    const value = definition();
    value.nodes.push({ ...videoNode({ resolution: "720p" }), id: "other-generation" });
    const { store } = await renderConfig(value);
    fireEvent.change(screen.getByLabelText("模型"), { target: { value: FLASH } });
    expect(screen.getByRole("status")).toHaveTextContent("1080p 恢复为 720p");
    expect(screen.getByRole("status")).toHaveClass("bg-muted", "text-muted-foreground");
    act(() => store.getState().selectNode("other-generation"));
    expect(screen.getByLabelText("模型")).toHaveValue(SEEDANCE_DEFAULT_MODEL);
    expect(screen.queryByRole("status")).toBeNull();
    act(() => store.getState().selectNode("generation"));
    expect(screen.getByLabelText("模型")).toHaveValue(FLASH);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("accepts a 30-second pure-audio node and preserves Flash on save/restore", async () => {
    apiMocks.listAssets.mockResolvedValue([mediaAsset("audio-0", 30)]);
    const value = definition(videoNode(), { images: 0, videos: 0, audios: 1 });
    value.edges = value.edges.filter((edge) => edge.targetHandle !== "prompt");
    const { store } = await renderConfig(value);
    fireEvent.change(screen.getByLabelText("模型"), { target: { value: FLASH } });
    expect(screen.queryByRole("alert")).toBeNull();
    const saved = JSON.parse(JSON.stringify(store.getState().definition)) as AigcPipelineDefinitionV2;
    const restored = makeStore(saved);
    expect(restored.getState().definition).toEqual(saved);
    expect(restored.getState().dirty).toBe(false);
    expect(target(restored.getState().definition).config).toMatchObject({ model: FLASH, duration_seconds: 30, resolution: "720p" });
    expect(validateVideoGenerationDefinition(saved)).toEqual([]);
    expect(validateVideoGenerationAssets(saved, "generation", [mediaAsset("audio-0", 30)])).toEqual([]);
  });

  it.each(["generate", "edit", "extend"] as const)("preserves %s optimization context, model and per-port reference order after restore", async (task_type) => {
    const value = definition(videoNode({ task_type }), { images: 2, videos: 2, audios: 2 });
    // Explicitly reverse input order to detect sorting by node ID.
    value.edges.reverse();
    const { store } = await renderConfig(value);
    fireEvent.change(screen.getByLabelText("模型"), { target: { value: FLASH } });
    const saved = structuredClone(store.getState().definition);
    const restored = makeStore(JSON.parse(JSON.stringify(saved))).getState().definition;
    const request = buildPromptOptimizationRequest(restored, target(restored), "Original prompt", "Keep motion", []);
    expect(request.target_type).toBe("video_generation");
    expect(request.text).toBe("Original prompt");
    expect(request.target_config).toMatchObject({
      model: FLASH, task_type, generation_mode: "multimodal_reference",
      duration_seconds: 30, aspect_ratio: "21:9", generate_audio: true,
      references: [
        { source_node_id: "image-1", ordinal: 1, role: "reference_image", media_type: "image", source_handle: "image", target_handle: "reference_images" },
        { source_node_id: "image-0", ordinal: 2, role: "reference_image", media_type: "image", source_handle: "image", target_handle: "reference_images" },
        { source_node_id: "video-1", ordinal: 1, role: "reference_video", media_type: "video", source_handle: "video", target_handle: "reference_videos" },
        { source_node_id: "video-0", ordinal: 2, role: "reference_video", media_type: "video", source_handle: "video", target_handle: "reference_videos" },
        { source_node_id: "audio-1", ordinal: 1, role: "reference_audio", media_type: "audio", source_handle: "audio", target_handle: "reference_audios" },
        { source_node_id: "audio-0", ordinal: 2, role: "reference_audio", media_type: "audio", source_handle: "audio", target_handle: "reference_audios" }
      ]
    });
    expect(restored).toEqual(saved);
    expect(store.getState().definition).toEqual(saved);
  });
});

describe("Seedance Flash locatable validation", () => {
  it.each([
    ["images", "reference_images", 10],
    ["videos", "reference_videos", 5],
    ["audios", "reference_audios", 5]
  ] as const)("accepts the %s boundary and rejects excess without mutating edges", (kind, portId, limit) => {
    const value = definition(videoNode({ model: FLASH, resolution: "720p" }), {
      images: 0, videos: 0, audios: 0, [kind]: limit
    });
    expect(validateVideoGenerationDefinition(value)).toEqual([]);
    const excess = definition(target(value), { images: 0, videos: 0, audios: 0, [kind]: limit + 1 });
    const before = structuredClone(excess);
    expect(validateVideoGenerationDefinition(excess)).toEqual([expect.objectContaining({
      code: "input_connection_limit_exceeded", nodeId: "generation", portId,
      message: expect.stringContaining(`最多连接 ${limit} 个素材`)
    })]);
    expect(excess).toEqual(before);
  });

  it.each([4, 30, -1])("accepts output duration %s", (duration_seconds) => {
    expect(validateVideoGenerationDefinition(definition(videoNode({ model: FLASH, resolution: "720p", duration_seconds })))).toEqual([]);
  });

  it.each(["1080p", "4k"] as const)("rejects explicit Flash %s rather than changing the model", (resolution) => {
    const value = definition(videoNode({ model: FLASH, resolution }));
    expect(validateVideoGenerationDefinition(value)[0]).toMatchObject({ nodeId: "generation", code: "invalid_resolution" });
    expect(target(value).config).toMatchObject({ model: FLASH, resolution });
  });

  it.each([16, 30])("allows %s-second pure-audio references, while 2.0 retains its restriction", (seconds) => {
    const value = definition(videoNode({ model: FLASH, resolution: "720p" }), { images: 0, videos: 0, audios: 1 });
    value.edges = value.edges.filter((edge) => edge.targetHandle !== "prompt");
    expect(validateVideoGenerationDefinition(value)).toEqual([]);
    expect(validateVideoGenerationAssets(value, "generation", [mediaAsset("audio-0", seconds)])).toEqual([]);
    target(value).config.model = "doubao-seedance-2-0-fast-260128";
    target(value).config.duration_seconds = -1;
    expect(validateVideoGenerationDefinition(value)[0]).toMatchObject({ code: "audio_only_not_supported", nodeId: "generation" });
    expect(validateVideoGenerationAssets(value, "generation", [mediaAsset("audio-0", seconds)])[0]).toMatchObject({ code: "invalid_media_input" });
  });

  it.each([
    ["generate", 2, true], ["extend", 2, true], ["edit", 2, false],
    ["edit", 4, true], ["generate", 30, true], ["generate", 31, false]
  ] as const)("validates %s input duration %s (valid=%s), including high-resolution input", (task_type, seconds, valid) => {
    const value = definition(videoNode({ model: FLASH, resolution: "720p", task_type }), { images: 0, videos: 1, audios: 0 });
    const issues = validateVideoGenerationAssets(value, "generation", [mediaAsset("video-0", seconds)]);
    expect(issues.length === 0).toBe(valid);
    if (!valid) expect(issues[0]).toMatchObject({ nodeId: "generation", code: "invalid_media_input" });
  });

  it("uses separate 30-second budgets for audio/video and locates each overrun", () => {
    const value = definition(videoNode({ model: FLASH, resolution: "720p" }), { images: 0, videos: 2, audios: 2 });
    const assets = [
      mediaAsset("video-0", 16), mediaAsset("video-1", 14),
      mediaAsset("audio-0", 16), mediaAsset("audio-1", 14)
    ];
    expect(validateVideoGenerationAssets(value, "generation", assets)).toEqual([]);
    for (const kind of ["video", "audio"]) {
      const overrun = assets.map((asset) => asset.id === `${kind}-1` ? mediaAsset(asset.id, 15) : asset);
      expect(validateVideoGenerationAssets(value, "generation", overrun)).toEqual([{
        code: "invalid_media_input", nodeId: "generation",
        message: `${kind === "video" ? "参考视频" : "参考音频"}总时长 31 秒，不能超过 30 秒`
      }]);
    }
  });
});
