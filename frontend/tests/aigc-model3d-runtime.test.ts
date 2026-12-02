import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Model3DPreviewError, type Model3DPreviewSource } from "@/lib/aigc/model3d-preview";
import { openModel3DPreview, requestModel3DThumbnail } from "@/lib/aigc/model3d-preview-runtime";
import { fetchModel3DGLB } from "@/lib/aigc/model3d-preview-glb";
import { model3DBoxFixture } from "./fixtures/model3d-glb";

const renderer = vi.hoisted(() => ({ createModel3DRenderer: vi.fn() }));
vi.mock("@/lib/aigc/model3d-preview-renderer", () => renderer);
const source: Model3DPreviewSource = {
  assetId: "runtime", contentVersion: "v1", format: "glb", glbUrl: "/box.glb",
  downloadUrl: "/box.glb", byteSize: 4096, textureMaxDimension: 4096
};
const fixture = model3DBoxFixture().buffer;
const blob = new Blob(["webp"], { type: "image/webp" });
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", vi.fn(async () => new Response(fixture)));
  renderer.createModel3DRenderer.mockImplementation(async () => ({
    dispose: vi.fn(), reset: vi.fn(), thumbnail: vi.fn(async () => blob)
  }));
});
afterEach(() => vi.unstubAllGlobals());

describe("preview runtime", () => {
  it("coalesces same-version thumbnail consumers; cancelling one does not cancel the other", async () => {
    const first = new AbortController();
    const second = new AbortController();
    const one = requestModel3DThumbnail({ ...source, assetId: "coalesced" }, first.signal);
    const two = requestModel3DThumbnail({ ...source, assetId: "coalesced" }, second.signal);
    first.abort();
    await expect(one).rejects.toMatchObject({ name: "AbortError" });
    expect((await two).blob).toBe(blob);
    expect(fetch).toHaveBeenCalledOnce();
    expect(renderer.createModel3DRenderer).toHaveBeenCalledOnce();
  });
  it("waits for an aborted in-flight parse to settle before a viewer can create a renderer", async () => {
    let finish!: () => void;
    const disposeBackground = vi.fn();
    renderer.createModel3DRenderer.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ dispose: disposeBackground, reset: vi.fn(), thumbnail: vi.fn(async () => blob) });
    }));
    const backgroundController = new AbortController();
    const background = requestModel3DThumbnail({ ...source, assetId: "preempt" }, backgroundController.signal);
    await vi.waitFor(() => expect(renderer.createModel3DRenderer).toHaveBeenCalledOnce());
    const viewerController = new AbortController();
    const viewer = openModel3DPreview(source, document.createElement("div"), viewerController.signal, { onError: vi.fn() });
    await Promise.resolve();
    expect(renderer.createModel3DRenderer).toHaveBeenCalledOnce();
    finish();
    const session = await viewer;
    expect(disposeBackground).toHaveBeenCalledOnce();
    expect(renderer.createModel3DRenderer).toHaveBeenCalledTimes(2);
    session.dispose();
    await background;
    expect(renderer.createModel3DRenderer).toHaveBeenCalledTimes(3);
  });
  it("releases a failed renderer lease so retry can proceed", async () => {
    renderer.createModel3DRenderer.mockRejectedValueOnce(new Model3DPreviewError("WebGL unavailable"));
    await expect(openModel3DPreview(source, document.createElement("div"), new AbortController().signal, { onError: vi.fn() })).rejects.toThrow("WebGL");
    const session = await openModel3DPreview(source, document.createElement("div"), new AbortController().signal, { onError: vi.fn() });
    session.dispose();
  });
  it("skips queued background fetching when the active viewer has already cached the cover", async () => {
    const current = { ...source, assetId: "viewer-satisfies-queue" };
    const viewer = await openModel3DPreview(current, document.createElement("div"), new AbortController().signal, { onError: vi.fn() });
    const background = requestModel3DThumbnail(current, new AbortController().signal);
    await viewer.thumbnail();
    viewer.dispose();
    expect((await background).blob).toBe(blob);
    expect(fetch).toHaveBeenCalledOnce();
    expect(renderer.createModel3DRenderer).toHaveBeenCalledOnce();
  });
});

describe("authorized bounded GLB fetch", () => {
  it("rejects cross-origin URLs without fetching", async () => {
    await expect(fetchModel3DGLB("https://attacker.invalid/model.glb", new AbortController().signal, 4096)).rejects.toThrow(/同源/);
    expect(fetch).not.toHaveBeenCalled();
  });
  it("rejects oversized streams even when content-length is missing", async () => {
    await expect(fetchModel3DGLB("/box.glb", new AbortController().signal, 1)).rejects.toThrow(/预算/);
    expect(fetch).toHaveBeenCalledWith(expect.any(URL), expect.objectContaining({ redirect: "error", credentials: "same-origin", cache: "no-store" }));
  });
  it("aborts its actual fetch on close", async () => {
    let actualSignal: AbortSignal | undefined;
    vi.mocked(fetch).mockImplementation((_url, options) => new Promise((_resolve, reject) => {
      actualSignal = options?.signal as AbortSignal;
      actualSignal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    }));
    const controller = new AbortController();
    const promise = openModel3DPreview(source, document.createElement("div"), controller.signal, { onError: vi.fn() });
    await vi.waitFor(() => expect(actualSignal).toBeDefined());
    controller.abort();
    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
    expect(actualSignal?.aborted).toBe(true);
  });
});
