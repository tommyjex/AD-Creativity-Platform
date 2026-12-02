import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AigcModel3DAssetPreview, AigcModel3DIntegrationProvider } from "@/components/workspace/aigc/aigc-model3d-integration";
import { AigcEditorStoreProvider } from "@/components/workspace/aigc/providers/aigc-editor-store-provider";
import { AigcMediaAssetDialog } from "@/components/workspace/aigc/aigc-media-asset-dialog";
import { apiClient } from "@/lib/api-client";
import { createAigcEditorStore } from "@/lib/aigc/editor-store";
import type { Asset } from "@/lib/api-types";

afterEach(() => vi.restoreAllMocks());
describe("3D canvas and library integration", () => {
  it("retries a not-yet-referenced asset after autosave without refetching successful peers", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const store = createAigcEditorStore();
    const manifest = vi.spyOn(apiClient, "getAigcModel3DPreviews")
      .mockRejectedValueOnce(new Error("not yet referenced"))
      .mockResolvedValueOnce({ items: [{
        asset_id: "new", model_format: "obj", storage_format: "zip", mime_type: "application/zip", size_bytes: 100,
        content_version: "v1", texture_resolution: "4K", preview_available: false, preview_unavailable_reason: "此格式暂不支持预览",
        cover_url: null, glb_url: null, download_url: "/api/assets/new/content?download=true", archive_url: null
      }] });
    const view = render(<QueryClientProvider client={client}><AigcEditorStoreProvider store={store}>
      <AigcModel3DIntegrationProvider pipelineId="pipeline" canWrite={false}>
        <AigcModel3DAssetPreview assetId="new" />
      </AigcModel3DIntegrationProvider>
    </AigcEditorStoreProvider></QueryClientProvider>);
    await screen.findByRole("button", { name: "重试预览信息" });
    await act(async () => store.getState().markSaved(store.getState().revision + 1));
    await screen.findByText("此格式暂不支持预览，请下载模型文件。");
    expect(manifest).toHaveBeenCalledTimes(2);
    view.unmount();
    client.clear();
  });
  it("mounts twenty real preview cards with a single manifest and zero detail requests", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const detail = vi.spyOn(apiClient, "getAsset");
    const manifest = vi.spyOn(apiClient, "getAigcModel3DPreviews").mockImplementation(async (_, ids) => ({ items: ids.map((asset_id) => ({
      asset_id, model_format: "glb", storage_format: "glb", mime_type: "model/gltf-binary", size_bytes: 100,
      content_version: "v1", texture_resolution: "4K", preview_available: true, preview_unavailable_reason: null,
      cover_url: `/api/assets/${asset_id}/model3d-cover?content_version=v1`, glb_url: `/api/assets/${asset_id}/content?content_version=v1`,
      download_url: `/api/assets/${asset_id}/content?download=true`, archive_url: null
    })) }));
    const view = render(<QueryClientProvider client={client}><AigcEditorStoreProvider store={createAigcEditorStore()}>
      <AigcModel3DIntegrationProvider pipelineId="pipeline" canWrite={false}>
        {Array.from({ length: 20 }, (_, index) => <AigcModel3DAssetPreview key={index} assetId={`asset-${index}`} />)}
      </AigcModel3DIntegrationProvider>
    </AigcEditorStoreProvider></QueryClientProvider>);
    await waitFor(() => expect(screen.getAllByRole("button", { name: "查看 3D 模型" })).toHaveLength(20));
    expect(manifest).toHaveBeenCalledTimes(1);
    expect(manifest.mock.calls[0][1]).toHaveLength(20);
    expect(detail).not.toHaveBeenCalled();
    expect(view.container.querySelectorAll("canvas")).toHaveLength(0);
    expect(screen.getAllByRole("img", { name: "3D 模型封面" })).toHaveLength(20);
    fireEvent.doubleClick(screen.getAllByRole("link", { name: "下载模型" })[0]);
    expect(screen.queryByRole("dialog")).toBeNull();
    view.unmount();
    client.clear();
  });
  it("paginates ZIP-backed model library entries without metadata/detail/model downloads", () => {
    const detail = vi.spyOn(apiClient, "getAsset");
    const manifest = vi.spyOn(apiClient, "getAigcModel3DPreviews");
    const fetcher = vi.spyOn(globalThis, "fetch");
    const assets: Asset[] = Array.from({ length: 25 }, (_, index) => ({
      id: `asset-${index}`, type: "generated_model3d", status: "succeeded", mime_type: "application/zip",
      project_id: null, category: null, stage: null, url: null, object_key: null, size_bytes: 100, source_task_id: null,
      created_at: "2026-12-02T00:00:00Z", updated_at: "2026-12-02T00:00:00Z",
      metadata: { name: `Model ${index}`, asset_type: "generated_model3d", model_format: index === 0 ? "glb" : "obj", storage_format: "zip",
        ...(index === 0 ? { cover_url: "/api/assets/asset-0/model3d-cover?content_version=v1&render_version=neutral-room-v1" } : {}) }
    }));
    const onSelect = vi.fn();
    const view = render(<AigcMediaAssetDialog assets={assets} currentAssetId={null} isLoading={false}
      kind="model3d" label="3D 模型" onSelect={onSelect} />);
    fireEvent.click(screen.getByRole("button", { name: "从资产库选择3D 模型" }));
    expect(screen.getAllByRole("button", { name: /^选择3D 模型：/ })).toHaveLength(24);
    expect(screen.getByRole("img", { name: "Model 0" })).toHaveAttribute("src",
      "/api/assets/asset-0/model3d-cover?content_version=v1&render_version=neutral-room-v1");
    expect(document.querySelectorAll("canvas")).toHaveLength(0);
    expect(detail).not.toHaveBeenCalled();
    expect(manifest).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
    view.unmount();
  });
});
