import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { SeedreamImageConfig } from "@/components/workspace/aigc/aigc-editor";
import { AigcCanvasNodePicker } from "@/components/workspace/aigc/aigc-canvas-context-menu";
import { AIGC_RGBA_PREVIEW_STYLE, NodeImageMedia } from "@/components/workspace/aigc/aigc-flow-node";
import { buildPromptOptimizationRequest } from "@/components/workspace/aigc/aigc-prompt-editor";
import { AigcEditorStoreProvider, useAigcEditorStore } from "@/components/workspace/aigc/providers/aigc-editor-store-provider";
import { AigcQueryProvider } from "@/components/workspace/aigc/providers/aigc-query-provider";
import { createAigcEditorStore } from "@/lib/aigc/editor-store";
import { AIGC_EDITOR_NODE_REGISTRY } from "@/lib/aigc/node-registry";
import { deriveAigcNodeDisplayNames } from "@/lib/aigc/node-display-name";
import { getAigcConnectionValidationError } from "@/lib/aigc/connection-validation";
import { aigcImageTransparencyWarning, getAigcImageDownload } from "@/lib/aigc/download";
import { SEEDREAM_55_MODEL, SEEDREAM_PRO_MODEL, SEEDREAM_FLASH_MODEL } from "@/lib/aigc/seedream-models";
import type { AigcPipelineDefinitionV2, AigcResultAsset, AigcV2Node, ImageToImageConfig } from "@/lib/aigc/types";

vi.mock("@/lib/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-client")>();
  return {
    ...actual,
    apiClient: {
      ...actual.apiClient,
      listAssets: vi.fn().mockResolvedValue([]),
      listToolAssets: vi.fn().mockResolvedValue([])
    }
  };
});

function imageNode(config: Partial<ImageToImageConfig> = {}): Extract<AigcV2Node, { type: "image_to_image" }> {
  return {
    id: "generation",
    type: "image_to_image",
    position: { x: 0, y: 0 },
    size: { width: 320, height: 240 },
    custom_name: null,
    config: {
      model: SEEDREAM_PRO_MODEL,
      operation: "text_to_image",
      generation_mode: "basic",
      size: "2K",
      aspect_ratio: "1:1",
      format: "png",
      ...config
    }
  };
}

function definition(node = imageNode()): AigcPipelineDefinitionV2 {
  return {
    schemaVersion: 2,
    viewport: { x: 0, y: 0, zoom: 1 },
    nodes: [
      { id: "prompt", type: "text", position: { x: 0, y: 0 }, size: { width: 320, height: 240 }, config: { title: null, text: "保留产品细节" } },
      { id: "reference", type: "image", position: { x: 0, y: 0 }, size: { width: 320, height: 240 }, config: { title: null, bbox: null, bbox_asset_id: null, asset_id: "reference-asset" } },
      node
    ],
    edges: [
      { id: "prompt-edge", sourceNodeId: "prompt", sourceHandle: "text", targetNodeId: node.id, targetHandle: "prompt" },
      { id: "image-edge", sourceNodeId: "reference", sourceHandle: "image", targetNodeId: node.id, targetHandle: "image" }
    ]
  };
}

function makeStore(value = definition()) {
  return createAigcEditorStore({
    definition: value,
    entityId: "ui-test",
    description: "",
    name: "图片生成",
    mode: "pipeline",
    revision: 1
  });
}

function ConfigHarness() {
  const node = useAigcEditorStore((state) => state.definition.nodes.find((candidate) => candidate.id === "generation"));
  return node?.type === "image_to_image"
    ? <SeedreamImageConfig displayName="图片生成" node={node} />
    : null;
}

function renderConfig(node = imageNode()) {
  const store = makeStore(definition(node));
  render(
    <AigcQueryProvider>
      <AigcEditorStoreProvider store={store}><ConfigHarness /></AigcEditorStoreProvider>
    </AigcQueryProvider>
  );
  return store;
}

describe("统一图片生成 UI", () => {
  it("新增入口唯一，旧新增调用也创建自动生图配置", () => {
    expect(AIGC_EDITOR_NODE_REGISTRY.filter((item) => item.label === "图片生成")).toHaveLength(1);
    const onAdd = vi.fn();
    render(<AigcCanvasNodePicker onAdd={onAdd} onClose={vi.fn()} position={{ left: 0, top: 0 }} />);
    fireEvent.click(screen.getByRole("option", { name: /图片生成/ }));
    expect(onAdd).toHaveBeenCalledWith("image_to_image");
    expect(screen.queryByRole("option", { name: /文生图|Seedream 图片模型/ })).toBeNull();
    const store = makeStore({ ...definition(), nodes: [], edges: [] });
    store.getState().addNode("text_to_image");
    expect(store.getState().definition.nodes[0]).toMatchObject({
      type: "image_to_image",
      config: { auto_route: true, operation: "image_to_image", generation_mode: "basic", model: SEEDREAM_55_MODEL, aspect_ratio: "1:1", size: "2K", format: "png" }
    });
  });

  it("四种操作共用标题编号，custom 名称优先", () => {
    const nodes = ["text_to_image", "image_to_image", "image_edit", "layer_decomposition"].map((operation, index) => ({
      ...imageNode({ operation: operation as ImageToImageConfig["operation"] }),
      id: `image-${index}`,
      custom_name: index === 2 ? "产品精修" : null
    }));
    const names = deriveAigcNodeDisplayNames(nodes);
    expect([...names.values()].map((entry) => entry.displayName)).toEqual(["图片生成1", "图片生成2", "产品精修", "图片生成4"]);
  });

  it("5.0 禁用 RGBA；5.5 RGBA 固定 PNG，切回基础保留 PNG", () => {
    const store = renderConfig(imageNode({ format: "jpeg" }));
    expect(within(screen.getByRole("group", { name: "操作模式" })).getAllByRole("button")).toHaveLength(2);
    const settings = within(screen.getByTestId("aigc-image-settings"));
    expect(screen.queryByText("更多设置")).toBeNull();
    expect(settings.getByRole("option", { name: "RGBA 生图" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("模型"), { target: { value: SEEDREAM_55_MODEL } });
    fireEvent.change(settings.getByLabelText("生图类型"), { target: { value: "rgba" } });
    expect(screen.getByLabelText("输出格式")).toBeDisabled();
    expect(screen.getByRole("option", { name: "PNG（RGBA 模式固定）" })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "JPEG" })).toBeNull();
    expect(store.getState().definition.nodes.find((node) => node.id === "generation")?.config).toMatchObject({ generation_mode: "rgba", format: "png" });
    fireEvent.change(settings.getByLabelText("生图类型"), { target: { value: "basic" } });
    expect(screen.getByLabelText("输出格式")).not.toBeDisabled();
    expect(screen.getByLabelText("输出格式")).toHaveValue("png");
  });

  it.each([SEEDREAM_PRO_MODEL, SEEDREAM_FLASH_MODEL])("切换到 %s 显示基础模式恢复说明并保留提示词连线", (model) => {
    const store = renderConfig(imageNode({ model: SEEDREAM_55_MODEL, generation_mode: "rgba" }));
    const before = structuredClone(store.getState().definition);
    fireEvent.change(screen.getByLabelText("模型"), { target: { value: model } });
    expect(screen.getByText("已恢复基础生图。")).toBeInTheDocument();
    expect(store.getState().definition.edges).toEqual(before.edges);
    expect(store.getState().definition.nodes[0]).toEqual(before.nodes[0]);
    expect(store.getState().definition.nodes[2].config).toMatchObject({ model, generation_mode: "basic", format: "png" });
  });

  it("切换图层拆分默认使用 5.5、恢复基础模式并保留连线", () => {
    const store = renderConfig(imageNode({ model: SEEDREAM_55_MODEL, generation_mode: "rgba" }));
    const edges = structuredClone(store.getState().definition.edges);
    fireEvent.click(screen.getByRole("button", { name: "图层拆分" }));
    expect(screen.getByText("已恢复基础生图。")).toBeInTheDocument();
    expect(screen.getByLabelText("模型")).toHaveValue(SEEDREAM_55_MODEL);
    expect(screen.queryByLabelText("生图类型")).toBeNull();
    expect(screen.queryByLabelText("输出格式")).toBeNull();
    expect(store.getState().definition.edges).toEqual(edges);
    expect(store.getState().definition.nodes[2].config).toMatchObject({ model: SEEDREAM_55_MODEL, generation_mode: "basic" });
    fireEvent.change(screen.getByLabelText("模型"), { target: { value: SEEDREAM_PRO_MODEL } });
    expect(store.getState().definition.nodes[2].config).toMatchObject({ model: SEEDREAM_PRO_MODEL });
  });

  it("统一生成模式保留连线，断开参考图后自动切换", () => {
    const store = renderConfig(imageNode({ operation: "image_to_image" }));
    fireEvent.click(screen.getByRole("button", { name: "生成图片" }));
    expect(screen.getByTestId("aigc-image-route")).toHaveTextContent("自动 · 图生图");
    const state = store.getState();
    expect(state.definition.edges).toHaveLength(2);
    expect(getAigcConnectionValidationError({
      source: "reference", sourceHandle: "image", target: "generation", targetHandle: "image"
    }, state.definition.nodes, [])).toBeNull();
    act(() => state.removeEdge("image-edge"));
    expect(screen.getByTestId("aigc-image-route")).toHaveTextContent("自动 · 文生图");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("RGBA 自定义尺寸复用官方映射，保存恢复不丢模式或格式", () => {
    const store = renderConfig(imageNode({ model: SEEDREAM_55_MODEL, generation_mode: "rgba", aspect_ratio: "16:9", size: "1.5K" }));
    expect(screen.getByLabelText("分辨率")).toHaveValue("1.5K");
    fireEvent.click(screen.getByRole("button", { name: "自定义像素" }));
    expect(screen.getByLabelText("宽度")).toHaveValue(2048);
    expect(screen.getByLabelText("高度")).toHaveValue(1152);
    expect(screen.queryByLabelText("画幅比例")).toBeNull();
    expect(screen.queryByLabelText("分辨率")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "分辨率档位" }));
    expect(screen.getByLabelText("分辨率")).toHaveValue("1.5K");
    fireEvent.click(screen.getByRole("button", { name: "自定义像素" }));
    fireEvent.change(screen.getByLabelText("宽度"), { target: { value: "1920" } });
    const restored = makeStore(JSON.parse(JSON.stringify(store.getState().definition)));
    expect(restored.getState().definition.nodes[2].config).toMatchObject({ size: "1920x1152", generation_mode: "rgba", format: "png" });
    expect(restored.getState().dirty).toBe(false);
    fireEvent.change(screen.getByLabelText("宽度"), { target: { value: "" } });
    expect(screen.getByText("请输入宽度")).toBeInTheDocument();
    expect(screen.getByLabelText(/^宽度/)).toHaveValue(null);
    expect(screen.getByLabelText("输出格式")).toBeDisabled();
  });

  it("提示词优化按有效操作选择上下文，并保留编辑、拆分和 BBox 指令", () => {
    for (const operation of ["text_to_image", "image_to_image", "image_edit", "layer_decomposition"] as const) {
      const target = imageNode({ operation });
      const value = definition(target);
      const before = structuredClone(value);
      const request = buildPromptOptimizationRequest(value, target, "原提示词", "优化细节", ["保留框选区域"]);
      expect(request.target_type).toBe(operation === "text_to_image" ? "text_to_image" : "image_to_image");
      expect(request.text).toBe("原提示词");
      expect(request.reference_instructions).toEqual(["保留框选区域"]);
      if (request.target_type === "text_to_image") expect(request.target_config.reference_image_count).toBe(0);
      if (request.target_type === "image_to_image") expect(request.target_config.operation).toBe(operation);
      expect(value).toEqual(before);
    }
  });

  it.each(["text_to_image", "image_to_image"] as const)("RGBA %s 优化携带模式，但不覆写用户提示词或配置", (operation) => {
    const target = imageNode({ operation, model: SEEDREAM_55_MODEL, generation_mode: "rgba" });
    const value = definition(target);
    const before = structuredClone(value);
    const request = buildPromptOptimizationRequest(value, target, "原提示词", "透明边缘清晰", []);
    expect(request.target_config).toMatchObject({ generation_mode: "rgba", model: SEEDREAM_55_MODEL });
    expect(request.text).toBe("原提示词");
    expect(value).toEqual(before);
  });

  it("透明预览仅 CSS 棋盘格，原 URL/object-contain 和未验证下载保留", () => {
    const metadata = { generation_mode: "rgba", has_alpha: false, has_transparency: false, warning: "rgba_transparency_unverified" };
    const warning = aigcImageTransparencyWarning(metadata);
    render(<NodeImageMedia alt="RGBA 结果" emptyText="无图片" hasBbox={false} rgba transparencyWarning={warning} url="/api/assets/rgba/content" />);
    expect(screen.getByTestId("aigc-image-preview")).toHaveStyle({ backgroundColor: "#202226", backgroundSize: "16px 16px" });
    expect(AIGC_RGBA_PREVIEW_STYLE.backgroundImage).toContain("conic-gradient(#2b2f34");
    expect(screen.getByRole("img")).toHaveClass("object-contain");
    expect(screen.getByRole("img")).toHaveAttribute("src", "/api/assets/rgba/content");
    expect(screen.getByRole("status")).toHaveTextContent("仍可使用和下载原图");
    const asset: AigcResultAsset = {
      asset_id: "rgba", available: true, download_url: "/api/assets/rgba/content",
      mime_type: "image/png", ordinal: 0, metadata
    };
    expect(getAigcImageDownload(asset, "图片生成")).toMatchObject({ filename: "图片生成.png", url: expect.stringContaining("/rgba/") });
    expect(aigcImageTransparencyWarning({ generation_mode: "rgba", has_alpha: true, has_transparency: true })).toBeNull();
    expect(aigcImageTransparencyWarning({ warning: "rgba_transparency_unverified" })).not.toBeNull();
  });
});
