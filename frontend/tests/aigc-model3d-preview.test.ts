import { describe, expect, it, vi } from "vitest";
import {
  cacheModel3DThumbnail, canAutoThumbnail, getModel3DThumbnail,
  MODEL3D_AUTO_MAX_BYTES, MODEL3D_RENDER_VERSION, model3DPreviewKey,
  type Model3DPreviewSource
} from "@/lib/aigc/model3d-preview";
import { Model3DRendererBudget } from "@/lib/aigc/model3d-preview-budget";
import { validateModel3DGLB } from "@/lib/aigc/model3d-preview-glb";
import { loadModel3DGLB } from "@/lib/aigc/model3d-preview-load";
import { encodeModel3DGLB, model3DBoxFixture } from "./fixtures/model3d-glb";

const source: Model3DPreviewSource = {
  assetId: "budget-test", contentVersion: "v1", format: "glb",
  glbUrl: "/api/assets/box/preview.glb", downloadUrl: "/api/assets/box/content",
  byteSize: MODEL3D_AUTO_MAX_BYTES, textureMaxDimension: 4096
};

describe("automatic cover policy and cache", () => {
  it("requires known <=64 MiB and <=4K metadata, GLB, no existing cover", () => {
    expect(canAutoThumbnail(source)).toBe(true);
    for (const patch of [
      { byteSize: undefined }, { byteSize: null }, { byteSize: NaN }, { byteSize: 0 },
      { byteSize: MODEL3D_AUTO_MAX_BYTES + 1 }, { textureMaxDimension: undefined },
      { textureMaxDimension: 8192 }, { format: "obj" }, { glbUrl: null },
      { thumbnailUrl: "/cover.webp" }, { previewUnavailableReason: "multiple GLBs" }
    ]) expect(canAutoThumbnail({ ...source, ...patch })).toBe(false);
  });
  it("versions covers and bounds the cache; rejects invalid or oversized encodings", () => {
    const thumbnail = { ...source, renderVersion: MODEL3D_RENDER_VERSION, blob: new Blob(["webp"], { type: "image/webp" }) };
    cacheModel3DThumbnail(thumbnail);
    expect(getModel3DThumbnail(source)).toBe(thumbnail);
    expect(getModel3DThumbnail({ ...source, contentVersion: "v2" })).toBeUndefined();
    expect(model3DPreviewKey(source)).toContain(MODEL3D_RENDER_VERSION);
    expect(() => cacheModel3DThumbnail({ ...thumbnail, blob: new Blob(["png"], { type: "image/png" }) })).toThrow();
    expect(() => cacheModel3DThumbnail({ ...thumbnail, blob: new Blob([new Uint8Array(1024 * 1024 + 1)], { type: "image/webp" }) })).toThrow();
    for (let i = 0; i < 33; i++) cacheModel3DThumbnail({ ...thumbnail, assetId: `cache-${i}` });
    expect(getModel3DThumbnail(source)).toBeUndefined();
  });
});

describe("exclusive renderer budget", () => {
  it("preempts background, waits for disposal, prioritizes viewer, then resumes serial work", async () => {
    const budget = new Model3DRendererBudget();
    const preempt = vi.fn();
    const releaseBackground = await budget.acquire("background", new AbortController().signal, preempt);
    const order: string[] = [];
    const background = budget.acquire("background", new AbortController().signal, vi.fn()).then((release) => { order.push("background"); return release; });
    const viewer = budget.acquire("viewer", new AbortController().signal, vi.fn()).then((release) => { order.push("viewer"); return release; });
    expect(preempt).toHaveBeenCalledOnce();
    await Promise.resolve();
    expect(order).toEqual([]);
    releaseBackground();
    const releaseViewer = await viewer;
    expect(order).toEqual(["viewer"]);
    releaseViewer();
    releaseViewer();
    (await background)();
    expect(order).toEqual(["viewer", "background"]);
  });
  it("removes cancelled waiters without leaking a lease", async () => {
    const budget = new Model3DRendererBudget();
    const release = await budget.acquire("viewer", new AbortController().signal, vi.fn());
    const controller = new AbortController();
    const pending = budget.acquire("background", controller.signal, vi.fn());
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    release();
    (await budget.acquire("viewer", new AbortController().signal, vi.fn()))();
  });
});

describe("real GLB parsing and resource disposal", () => {
  it("loads deterministic geometry with GLTFLoader and disposes shared resources once", async () => {
    const { buffer } = model3DBoxFixture();
    const result = await loadModel3DGLB(buffer, new AbortController().signal);
    expect(result.scene.children).toHaveLength(1);
    const mesh = result.scene.children[0] as import("three").Mesh;
    expect(mesh.geometry.getAttribute("position").count).toBe(24);
    expect(mesh.geometry.index?.count).toBe(36);
    const disposeGeometry = vi.spyOn(mesh.geometry, "dispose");
    const disposeMaterial = vi.spyOn(mesh.material as import("three").Material, "dispose");
    result.dispose();
    result.dispose();
    expect(disposeGeometry).toHaveBeenCalledOnce();
    expect(disposeMaterial).toHaveBeenCalledOnce();
  });
  it("rejects corrupt headers and chunk bounds", () => {
    const { buffer } = model3DBoxFixture();
    expect(validateModel3DGLB(buffer).asset).toBeDefined();
    for (const [offset, value] of [[0, 0], [4, 1], [8, 20], [12, 0xffffffff], [16, 0]]) {
      const copy = buffer.slice(0);
      new DataView(copy).setUint32(offset, value, true);
      expect(() => validateModel3DGLB(copy)).toThrow(/GLB/);
    }
  });
  it.each(["https://attacker.invalid/steal", "//attacker.invalid/image", "../texture.png", "blob:external", "data:image/svg+xml;base64,PHN2Zz4="])(
    "rejects external/unsafe URI %s before any loader fetch", async (uri) => {
      const fetch = vi.spyOn(globalThis, "fetch");
      await expect(loadModel3DGLB(encodeModel3DGLB({ asset: { version: "2.0" }, images: [{ uri }] }), new AbortController().signal)).rejects.toThrow(/外部资源/);
      expect(fetch).not.toHaveBeenCalled();
      fetch.mockRestore();
    }
  );
  it.each(["KHR_draco_mesh_compression", "EXT_meshopt_compression", "KHR_texture_basisu"])("rejects unsupported compression %s", (extension) => {
    expect(() => validateModel3DGLB(encodeModel3DGLB({ asset: { version: "2.0" }, extensionsUsed: [extension] }))).toThrow(/压缩/);
  });
  it("rejects unknown required extensions and nested external references", () => {
    expect(() => validateModel3DGLB(encodeModel3DGLB({ asset: { version: "2.0" }, extensionsRequired: ["VENDOR_unknown"] }))).toThrow(/扩展/);
    expect(() => validateModel3DGLB(encodeModel3DGLB({ asset: { version: "2.0" }, extensions: { nested: { uri: "https://attacker.invalid" } } }))).toThrow(/外部资源/);
  });
});
