import { act, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { apiClient, createApiClient } from "@/lib/api-client";
import { fetchModel3DPreview, model3DPreviewSource, model3DQueryKey, saveModel3DThumbnail, useModel3DPreview } from "@/lib/aigc/model3d-queries";
import type { Model3DPreviewItem } from "@/lib/api-types";

function item(asset_id: string, version = "v1"): Model3DPreviewItem {
  return { asset_id, model_format: "glb", storage_format: "glb", mime_type: "model/gltf-binary",
    size_bytes: 100, content_version: version, texture_resolution: "4K", preview_available: true,
    preview_unavailable_reason: null, cover_url: `/api/assets/${asset_id}/model3d-cover?content_version=${version}`,
    glb_url: `/api/assets/${asset_id}/content?content_version=${version}`,
    download_url: `/api/assets/${asset_id}/content?download=true`, archive_url: null };
}
describe("3D manifest queries", () => {
  beforeEach(() => vi.restoreAllMocks());
  it("batches 20 asset reads and deduplicates IDs without detail requests", async () => {
    const client = new QueryClient();
    const manifest = vi.spyOn(apiClient, "getAigcModel3DPreviews").mockImplementation(async (_, ids) => ({ items: ids.map((id) => item(id)) }));
    const detail = vi.spyOn(apiClient, "getAsset");
    const reads = Array.from({ length: 20 }, (_, i) => fetchModel3DPreview(client, "pipeline", `asset-${i}`));
    reads.push(fetchModel3DPreview(client, "pipeline", "asset-0"));
    expect(await Promise.all(reads)).toHaveLength(21);
    expect(manifest).toHaveBeenCalledTimes(1);
    expect(manifest.mock.calls[0][1]).toHaveLength(20);
    expect(detail).not.toHaveBeenCalled();
    expect(client.getQueryData(model3DQueryKey("pipeline", "asset-0", "v1"))).toEqual(item("asset-0"));
  });
  it("mounts twenty independent query consumers with one manifest and zero asset detail calls", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const manifest = vi.spyOn(apiClient, "getAigcModel3DPreviews").mockImplementation(async (_, ids) => ({ items: ids.map((id) => item(id)) }));
    const detail = vi.spyOn(apiClient, "getAsset");
    function Consumer({ id }: { id: string }) {
      const query = useModel3DPreview("pipeline", id);
      return <span data-testid="model3d-consumer">{query.data?.asset_id ?? "pending"}</span>;
    }
    render(<QueryClientProvider client={client}>
      {Array.from({ length: 20 }, (_, index) => <Consumer key={index} id={`asset-${index}`} />)}
    </QueryClientProvider>);
    await waitFor(() => expect(screen.getAllByTestId("model3d-consumer").every((node) => node.textContent !== "pending")).toBe(true));
    expect(manifest).toHaveBeenCalledTimes(1);
    expect(manifest.mock.calls[0][1]).toHaveLength(20);
    expect(detail).not.toHaveBeenCalled();
    client.clear();
  });
  it("chunks at 200 and rejects missing assets without fabricating metadata", async () => {
    const client = new QueryClient();
    const manifest = vi.spyOn(apiClient, "getAigcModel3DPreviews").mockImplementation(async (_, ids) => ({ items: ids.map((id) => item(id)) }));
    await Promise.all(Array.from({ length: 201 }, (_, i) => fetchModel3DPreview(client, "pipeline", `asset-${i}`)));
    expect(manifest.mock.calls.map((call) => call[1].length)).toEqual([200, 1]);
    manifest.mockResolvedValueOnce({ items: [] });
    await expect(fetchModel3DPreview(client, "pipeline", "missing")).rejects.toThrow(/不可用/);
  });
  it("reuses per-version data on remount and cover writes invalidate only that asset/version", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const manifest = vi.spyOn(apiClient, "getAigcModel3DPreviews").mockImplementation(async (_, ids) => ({ items: ids.map((id) => item(id)) }));
    vi.spyOn(apiClient, "uploadAigcModel3DCover").mockResolvedValue({});
    function Consumer({ id, version }: { id: string; version?: string }) {
      const query = useModel3DPreview("pipeline", id, version);
      return <span>{query.data?.asset_id}</span>;
    }
    const view = render(<QueryClientProvider client={client}><Consumer id="a" /><Consumer id="b" /></QueryClientProvider>);
    await screen.findByText("a");
    await screen.findByText("b");
    expect(manifest).toHaveBeenCalledTimes(1);
    view.rerender(<QueryClientProvider client={client}><Consumer id="a" version="v1" /><Consumer id="b" /></QueryClientProvider>);
    expect(manifest).toHaveBeenCalledTimes(1);
    client.setQueryData(model3DQueryKey("pipeline", "a", "old"), item("a", "old"));
    const blob = new Blob(["webp"], { type: "image/webp" });
    await act(() => saveModel3DThumbnail(client, "pipeline", { assetId: "a", contentVersion: "v1", renderVersion: "neutral-room-v1", blob }));
    await waitFor(() => expect(manifest).toHaveBeenCalledTimes(2));
    expect(manifest.mock.calls[1][1]).toEqual(["a"]);
    expect(client.getQueryState(model3DQueryKey("pipeline", "b"))?.isInvalidated).toBe(false);
    expect(client.getQueryState(model3DQueryKey("pipeline", "a", "old"))?.isInvalidated).toBe(false);
    expect(apiClient.uploadAigcModel3DCover).toHaveBeenCalledWith("pipeline", "a", "v1", blob, "neutral-room-v1");
  });
  it("maps the renderer contract without supplying a non-previewable GLB", () => {
    expect(model3DPreviewSource(item("a"))).toMatchObject({ assetId: "a", contentVersion: "v1", textureMaxDimension: 4096 });
    expect(model3DPreviewSource({ ...item("a"), preview_available: false, texture_resolution: "8K" }))
      .toMatchObject({ glbUrl: undefined, textureMaxDimension: 8192 });
  });
  it("sends raw WebP and both version parameters in the cover API", async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }));
    const client = createApiClient({ fetcher });
    const blob = new Blob(["webp"], { type: "image/webp" });
    await client.uploadAigcModel3DCover("p", "a", "v1", blob, "neutral-room-v1");
    expect(String(fetcher.mock.calls[0][0])).toContain("/api/aigc/pipelines/p/assets/a/model3d-cover?content_version=v1&render_version=neutral-room-v1");
    expect(fetcher.mock.calls[0][1]).toMatchObject({ method: "PUT", body: blob });
    expect(new Headers(fetcher.mock.calls[0][1].headers).get("Content-Type")).toBe("image/webp");
  });
});
