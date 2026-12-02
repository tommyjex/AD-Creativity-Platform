import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AigcModel3DGenerationInputs, AigcModel3DGenerationSettings } from "@/components/workspace/aigc/aigc-model3d-generation-config";
import { AigcEditorStoreProvider, useAigcEditorStore } from "@/components/workspace/aigc/providers/aigc-editor-store-provider";
import { AigcQueryProvider } from "@/components/workspace/aigc/providers/aigc-query-provider";
import { createAigcEditorStore, serializeAigcEditorDefinition } from "@/lib/aigc/editor-store";
import { AIGC_DEFAULT_MODEL3D_CONFIG } from "@/lib/aigc/model3d-generation-contract";
import type { AigcPipelineDefinitionV2, Model3DGenerationConfig } from "@/lib/aigc/types";

vi.mock("@/lib/api-client", async (original) => {
  const actual = await original<typeof import("@/lib/api-client")>();
  return { ...actual, apiClient: { ...actual.apiClient, listAssets: vi.fn().mockResolvedValue([]), listToolAssets: vi.fn().mockResolvedValue([]) } };
});
function Harness({ readOnly = false }: { readOnly?: boolean }) {
  const node = useAigcEditorStore((state) => state.definition.nodes[0]);
  return node.type === "model3d_generation" ? <>
    <AigcModel3DGenerationInputs node={node} readOnly={readOnly} mode="pipeline" />
    <AigcModel3DGenerationSettings node={node} readOnly={readOnly} />
  </> : null;
}
function setup(config: Partial<Model3DGenerationConfig> = {}, readOnly = false, connected = false) {
  const definition: AigcPipelineDefinitionV2 = { schemaVersion: 2, viewport: { x: 0, y: 0, zoom: 1 },
    nodes: [{ id: "model", type: "model3d_generation", position: { x: 0, y: 0 }, size: { width: 240, height: 160 },
      config: { ...AIGC_DEFAULT_MODEL3D_CONFIG, ...config } },
    { id: "image", type: "image", position: { x: 0, y: 0 }, size: { width: 240, height: 160 }, config: {
      asset_id: "upstream-image", bbox: null, bbox_asset_id: null, title: null
    } }], edges: connected ? [{ id: "edge", sourceNodeId: "image", sourceHandle: "image", targetNodeId: "model", targetHandle: "reference_images" }] : [] };
  const store = createAigcEditorStore({ definition, entityId: "pipeline", name: "", description: "", mode: "pipeline", revision: 1 });
  const view = render(<AigcQueryProvider><AigcEditorStoreProvider store={store}><Harness readOnly={readOnly} /></AigcEditorStoreProvider></AigcQueryProvider>);
  return { store, view };
}
describe("3D generation configuration", () => {
  it("exposes six formats, five qualities, 32px upload/library controls and no prompt", async () => {
    const { store } = setup();
    await waitFor(() => expect(screen.getByRole("button", { name: "从资产库选择参考图片" })).toBeEnabled());
    expect(screen.getByRole("button", { name: "从资产库选择参考图片" })).toHaveClass("h-8");
    expect(screen.getByLabelText("本地上传参考图片").parentElement).toHaveClass("h-8");
    expect(screen.queryByRole("textbox", { name: /提示词/ })).toBeNull();
    expect(within(screen.getByLabelText("3D 输出格式")).getAllByRole("option")).toHaveLength(6);
    expect(within(screen.getByLabelText("几何质量")).getAllByRole("option")).toHaveLength(5);
    fireEvent.change(screen.getByLabelText("几何质量"), { target: { value: "ultra" } });
    fireEvent.change(screen.getByLabelText("纹理分辨率"), { target: { value: "8K" } });
    fireEvent.change(screen.getByLabelText("3D 输出格式"), { target: { value: "obj" } });
    expect(store.getState().definition.nodes[0].config).toMatchObject({ geometry_quality: "ultra", texture_resolution: "8K", file_format: "obj" });
    expect(screen.getByText(/此格式暂不支持预览/)).toBeInTheDocument();
  });
  it("keeps roles bound to asset IDs after reorder, save and reopen", () => {
    const { store, view } = setup({ local_asset_ids: { reference_images: ["a", "b"] } });
    expect(screen.getByLabelText("参考图片1视角")).toHaveValue("");
    expect(screen.getByLabelText("参考图片2视角")).toHaveValue("");
    fireEvent.change(screen.getByLabelText("参考图片1视角"), { target: { value: "front_view" } });
    fireEvent.change(screen.getByLabelText("参考图片2视角"), { target: { value: "back_view" } });
    fireEvent.click(screen.getByRole("button", { name: "前移参考图片2" }));
    expect(screen.getByLabelText("参考图片1视角")).toHaveValue("back_view");
    expect(screen.getByLabelText("参考图片2视角")).toHaveValue("front_view");
    const saved = serializeAigcEditorDefinition(store.getState().definition);
    view.unmount();
    setup(saved.nodes[0].config as Model3DGenerationConfig);
    expect(screen.getByLabelText("参考图片1视角")).toHaveValue("back_view");
  });
  it("preserves local backup through upstream roles and disconnect", () => {
    const { store } = setup({ local_asset_ids: { reference_images: ["a"] }, reference_image_roles: { "local:a": "front_view" } }, false, true);
    expect(screen.queryByLabelText("本地上传参考图片")).toBeNull();
    fireEvent.change(screen.getByLabelText("参考图片1视角"), { target: { value: "left_view" } });
    expect(store.getState().definition.nodes[0].config).toHaveProperty("reference_image_roles.edge:edge", "left_view");
    fireEvent.click(screen.getByRole("button", { name: "移除参考图片1" }));
    expect(screen.getByLabelText("参考图片1视角")).toHaveValue("front_view");
    expect(store.getState().definition.nodes[0].config).toHaveProperty("local_asset_ids.reference_images", ["a"]);
  });
  it("renders viewer permissions without editable controls", () => {
    setup({ local_asset_ids: { reference_images: ["a"] } }, true);
    expect(screen.getByLabelText("参考图片1视角")).toBeDisabled();
    expect(screen.getByLabelText("几何质量")).toBeDisabled();
    expect(screen.queryByLabelText("本地上传参考图片")).toBeNull();
    expect(screen.queryByRole("button", { name: "移除参考图片1" })).toBeNull();
  });
});
