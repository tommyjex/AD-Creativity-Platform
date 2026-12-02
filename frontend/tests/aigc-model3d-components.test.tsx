import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AigcModel3DPreview } from "@/components/workspace/aigc/aigc-model3d-preview";
import { AigcModel3DViewer } from "@/components/workspace/aigc/aigc-model3d-viewer";
import { cacheModel3DThumbnail, MODEL3D_RENDER_VERSION, Model3DPreviewError, type Model3DPreviewSource } from "@/lib/aigc/model3d-preview";

const runtime = vi.hoisted(() => ({
  requestModel3DThumbnail: vi.fn(), openModel3DPreview: vi.fn()
}));
vi.mock("@/lib/aigc/model3d-preview-runtime", () => runtime);
const source: Model3DPreviewSource = {
  assetId: "component", contentVersion: "v1", format: "glb",
  glbUrl: "/box.glb", downloadUrl: "/box.zip", byteSize: 1024, textureMaxDimension: 4096
};

beforeEach(() => {
  vi.clearAllMocks();
  runtime.requestModel3DThumbnail.mockImplementation(() => new Promise(() => undefined));
  runtime.openModel3DPreview.mockImplementation(() => new Promise(() => undefined));
});
afterEach(() => vi.unstubAllGlobals());

describe("static model card", () => {
  it("does not load GLB or mount a thumbnail outside visibility", async () => {
    const { container } = render(<AigcModel3DPreview source={{ ...source, thumbnailUrl: "/cover.webp" }} visible={false} />);
    await Promise.resolve();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("canvas")).toBeNull();
    expect(runtime.requestModel3DThumbnail).not.toHaveBeenCalled();
  });
  it("twenty existing covers remain static and contained", async () => {
    const { container } = render(<>{Array.from({ length: 20 }, (_, i) =>
      <AigcModel3DPreview key={i} source={{ ...source, assetId: `${i}`, thumbnailUrl: `/cover-${i}.webp` }} visible />
    )}</>);
    expect(container.querySelectorAll("img")).toHaveLength(20);
    expect(container.querySelector("img")).toHaveClass("object-contain");
    expect(container.querySelector("canvas")).toBeNull();
    await Promise.resolve();
    expect(runtime.requestModel3DThumbnail).not.toHaveBeenCalled();
  });
  it("displays a persisted GLB library cover independently of interactive availability", async () => {
    const onOpen = vi.fn();
    render(<AigcModel3DPreview source={{
      ...source, glbUrl: null, previewUnavailableReason: "Library cards never fetch GLB",
      thumbnailUrl: "/stored-model-cover.webp"
    }} visible onOpen={onOpen} />);
    const image = screen.getByRole("img");
    expect(image).toHaveAttribute("src", "/stored-model-cover.webp");
    expect(image).toHaveClass("object-contain");
    fireEvent.doubleClick(image);
    expect(onOpen).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(runtime.requestModel3DThumbnail).not.toHaveBeenCalled();
  });
  it("replaces a local object URL with the persisted cover without cleanup removing the new src", () => {
    const revoke = vi.fn();
    vi.stubGlobal("URL", { createObjectURL: () => "blob:local-cover", revokeObjectURL: revoke });
    const cachedSource = { ...source, assetId: "local-to-persisted" };
    cacheModel3DThumbnail({
      ...cachedSource, renderVersion: MODEL3D_RENDER_VERSION,
      blob: new Blob(["webp"], { type: "image/webp" })
    });
    const { rerender } = render(<AigcModel3DPreview source={cachedSource} visible />);
    expect(screen.getByRole("img")).toHaveAttribute("src", "blob:local-cover");
    rerender(<AigcModel3DPreview source={{ ...cachedSource, thumbnailUrl: "/persisted.webp" }} visible />);
    expect(screen.getByRole("img")).toHaveAttribute("src", "/persisted.webp");
    expect(revoke).toHaveBeenCalledWith("blob:local-cover");
  });
  it("only requests eligible visible GLBs, and aborts on asset switch or hiding", async () => {
    const { rerender } = render(<AigcModel3DPreview source={source} visible />);
    await waitFor(() => expect(runtime.requestModel3DThumbnail).toHaveBeenCalledOnce());
    const signal = runtime.requestModel3DThumbnail.mock.calls[0][1] as AbortSignal;
    rerender(<AigcModel3DPreview source={{ ...source, contentVersion: "v2" }} visible />);
    await waitFor(() => expect(runtime.requestModel3DThumbnail).toHaveBeenCalledTimes(2));
    expect(signal.aborted).toBe(true);
    const next = runtime.requestModel3DThumbnail.mock.calls[1][1] as AbortSignal;
    rerender(<AigcModel3DPreview source={{ ...source, contentVersion: "v2" }} visible={false} />);
    expect(next.aborted).toBe(true);
  });
  it("does not auto-fetch unknown/8K models or non-GLB formats, and offers download", async () => {
    const { rerender } = render(<AigcModel3DPreview source={{ ...source, byteSize: null }} visible />);
    rerender(<AigcModel3DPreview source={{ ...source, textureMaxDimension: 8192 }} visible />);
    rerender(<AigcModel3DPreview source={{ ...source, format: "obj", thumbnailUrl: "/input-should-not-display.png" }} visible />);
    expect(screen.getByText(/此格式暂不支持预览/)).toBeInTheDocument();
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "下载模型" })).toHaveAttribute("href", "/box.zip");
    await Promise.resolve();
    expect(runtime.requestModel3DThumbnail).not.toHaveBeenCalled();
  });
  it("delegates opening without blocking node drag surfaces", () => {
    const onOpen = vi.fn();
    const { container } = render(<AigcModel3DPreview source={source} visible autoThumbnail={false} onOpen={onOpen} />);
    fireEvent.doubleClick(screen.getByText("双击查看"));
    expect(onOpen).toHaveBeenCalledOnce();
    expect(container.firstElementChild).not.toHaveClass("nodrag");
    fireEvent.doubleClick(screen.getByRole("link", { name: "下载模型" }));
    expect(onOpen).toHaveBeenCalledOnce();
  });
});

describe("viewer lifecycle", () => {
  it("does not load while closed; aborts a pending load when closed", async () => {
    const { rerender } = render(<AigcModel3DViewer source={source} open={false} onOpenChange={vi.fn()} />);
    expect(runtime.openModel3DPreview).not.toHaveBeenCalled();
    rerender(<AigcModel3DViewer source={source} open onOpenChange={vi.fn()} />);
    await waitFor(() => expect(runtime.openModel3DPreview).toHaveBeenCalledOnce());
    const signal = runtime.openModel3DPreview.mock.calls[0][2] as AbortSignal;
    rerender(<AigcModel3DViewer source={source} open={false} onOpenChange={vi.fn()} />);
    expect(signal.aborted).toBe(true);
  });
  it("retries only preview loading, resets, disposes on replacement and unmount", async () => {
    const dispose = vi.fn();
    const reset = vi.fn();
    runtime.openModel3DPreview
      .mockRejectedValueOnce(new Model3DPreviewError("此设备无法启用 WebGL"))
      .mockResolvedValue({ dispose, reset, thumbnail: vi.fn().mockRejectedValue(new Error("encode failed")) });
    const onError = vi.fn();
    const { rerender, unmount } = render(<AigcModel3DViewer source={source} open onOpenChange={vi.fn()} onPreviewError={onError} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("WebGL");
    expect(onError).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "重试预览" }));
    await waitFor(() => expect(screen.queryByRole("status")).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "重置视角" }));
    expect(reset).toHaveBeenCalledOnce();
    rerender(<AigcModel3DViewer source={{ ...source, assetId: "replacement" }} open onOpenChange={vi.fn()} />);
    await waitFor(() => expect(runtime.openModel3DPreview).toHaveBeenCalledTimes(3));
    expect(dispose).toHaveBeenCalledOnce();
    unmount();
    expect(dispose).toHaveBeenCalledTimes(2);
  });
});
