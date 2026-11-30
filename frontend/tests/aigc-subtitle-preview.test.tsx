import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AigcSubtitlePreview } from "@/components/workspace/aigc/aigc-subtitle-preview";
import { parseSrtPreview } from "@/lib/aigc/subtitle-preview";
import type { AigcResultAsset } from "@/lib/aigc/types";

const srt = "\uFEFF1\r\n00:00:01,000 --> 00:00:03,500\r\nFirst line\r\nSecond line\r\n\r\n2\r\n00:00:04,000 --> 00:00:05,000\r\nLast line";
const asset: AigcResultAsset = {
  asset_id: "subtitle", ordinal: 0, available: true,
  download_url: "/api/assets/subtitle/content", mime_type: "application/x-subrip"
};
function client() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}
afterEach(() => vi.unstubAllGlobals());

describe("shared subtitle preview", () => {
  it("preserves timecodes, CRLF/BOM and multiline content while skipping invalid blocks", () => {
    expect(parseSrtPreview(srt)).toEqual([
      { key: "0:00:00:01,000 --> 00:00:03,500", time: "00:00:01,000 --> 00:00:03,500", text: "First line\nSecond line" },
      { key: "1:00:00:04,000 --> 00:00:05,000", time: "00:00:04,000 --> 00:00:05,000", text: "Last line" }
    ]);
    expect(parseSrtPreview("invalid --> time\ntext\n\n1\n00:99:00,000 --> 00:00:01,000\nbad")).toEqual([]);
  });

  it("caches across consumers and downloads the original asset", async () => {
    const fetcher = vi.fn().mockResolvedValue({ ok: true, text: async () => srt });
    vi.stubGlobal("fetch", fetcher);
    const cache = client();
    const first = render(<QueryClientProvider client={cache}><AigcSubtitlePreview asset={asset} title="Captions" /></QueryClientProvider>);
    await screen.findByText("Last line");
    expect(screen.getByText("First line Second line")).toHaveClass("whitespace-pre-wrap");
    expect(screen.getByText("00:00:01,000 --> 00:00:03,500")).toBeInTheDocument();
    const link = screen.getByRole("link", { name: "下载字幕：Captions" });
    expect(link.getAttribute("href")).toContain("/api/assets/subtitle/content");
    expect(link.getAttribute("download")).toMatch(/\.srt$/);
    first.unmount();
    render(<QueryClientProvider client={cache}><AigcSubtitlePreview asset={asset} title="Captions" compact /></QueryClientProvider>);
    await screen.findByText("Last line");
    expect(fetcher).toHaveBeenCalledTimes(1);
    cache.clear();
  });

  it("cancels obsolete requests on replacement and never shows stale captions", async () => {
    const signals: AbortSignal[] = [];
    vi.stubGlobal("fetch", vi.fn((_url, { signal }) => {
      signals.push(signal);
      return new Promise(() => {});
    }));
    const cache = client();
    const view = render(<QueryClientProvider client={cache}><AigcSubtitlePreview asset={asset} title="Captions" /></QueryClientProvider>);
    await waitFor(() => expect(signals).toHaveLength(1));
    view.rerender(<QueryClientProvider client={cache}><AigcSubtitlePreview asset={{ ...asset, asset_id: "new", download_url: "/api/assets/new/content" }} title="Captions" /></QueryClientProvider>);
    await waitFor(() => expect(signals).toHaveLength(2));
    expect(signals[0].aborted).toBe(true);
    expect(screen.queryByText("Last line")).not.toBeInTheDocument();
    view.unmount();
    expect(signals[1].aborted).toBe(true);
    cache.clear();
  });

  it("disables unavailable previews and retains the download when preview fetch fails", async () => {
    const fetcher = vi.fn().mockResolvedValue({ ok: false });
    vi.stubGlobal("fetch", fetcher);
    const cache = client();
    const view = render(<QueryClientProvider client={cache}><AigcSubtitlePreview asset={{ ...asset, available: false }} title="Captions" /></QueryClientProvider>);
    expect(fetcher).not.toHaveBeenCalled();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    view.rerender(<QueryClientProvider client={cache}><AigcSubtitlePreview asset={asset} title="Captions" /></QueryClientProvider>);
    await screen.findByText("字幕预览加载失败");
    expect(screen.getByRole("link")).toBeInTheDocument();
    cache.clear();
  });
});
