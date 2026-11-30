import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { AigcModelLocalInputs, modelLocalInputPorts } from "@/components/workspace/aigc/aigc-model-local-inputs";
import { AigcQueryProvider } from "@/components/workspace/aigc/providers/aigc-query-provider";
import { AigcEditorStoreProvider, useAigcEditorStore } from "@/components/workspace/aigc/providers/aigc-editor-store-provider";
import { createAigcEditorStore } from "@/lib/aigc/editor-store";
import { AIGC_DEFAULT_TEXT_MODEL } from "@/lib/aigc/node-registry";
import { SEEDREAM_PRO_MODEL } from "@/lib/aigc/seedream-models";
import type { AigcPipelineDefinitionV2, AigcV2Node } from "@/lib/aigc/types";
import type { Asset } from "@/lib/api-types";

const api = vi.hoisted(() => ({ listAssets: vi.fn(), listToolAssets: vi.fn(), uploadAigcMedia: vi.fn() }));
vi.mock("@/lib/api-client", () => ({ apiClient: api, getPublicBackendBaseUrl: () => "", getUserFacingErrorMessage: () => "Upload failed" }));
beforeEach(() => {
  api.listAssets.mockResolvedValue([
    { id: "asset-a", status: "succeeded", mime_type: "image/png", metadata: { name: "Picture A" }, created_at: "2026-01-01", size_bytes: 100 },
    { id: "asset-b", status: "succeeded", mime_type: "image/png", metadata: { name: "Picture B" }, created_at: "2026-01-02", size_bytes: 100 }
  ]);
  api.listToolAssets.mockResolvedValue([]);
  api.uploadAigcMedia.mockReset();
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
function Harness({ readOnly = false, mode = "pipeline" }: { readOnly?: boolean; mode?: "pipeline" | "template" }) {
  const node = useAigcEditorStore((state) => state.definition.nodes.find((item) => item.id === "model"))!;
  return <AigcModelLocalInputs node={node} readOnly={readOnly} mode={mode} />;
}
function mount(store = makeStore(), props: Parameters<typeof Harness>[0] = {}) {
  const wrapper = ({ children }: { children: React.ReactNode }) => <AigcQueryProvider><AigcEditorStoreProvider store={store}>{children}</AigcEditorStoreProvider></AigcQueryProvider>;
  return { store, ...render(<Harness {...props} />, { wrapper }) };
}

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
