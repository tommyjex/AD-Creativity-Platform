import {
  cacheModel3DThumbnail, canAutoThumbnail, getModel3DThumbnail, MODEL3D_AUTO_MAX_BYTES,
  MODEL3D_RENDER_VERSION, Model3DPreviewError, model3DPreviewKey,
  model3DPreviewUnavailable, throwIfModel3DAborted,
  type Model3DPreviewSource, type Model3DThumbnail
} from "./model3d-preview";
import { model3DRendererBudget } from "./model3d-preview-budget";
import { fetchModel3DGLB } from "./model3d-preview-glb";
import type { createModel3DRenderer } from "./model3d-preview-renderer";

type Renderer = Awaited<ReturnType<typeof createModel3DRenderer>>;
class Preempted extends Error {}

export async function openModel3DPreview(
  source: Model3DPreviewSource, host: HTMLElement, signal: AbortSignal,
  options: { background?: boolean; onError: (error: Error) => void }
) {
  const unavailable = model3DPreviewUnavailable(source);
  if (unavailable) throw new Model3DPreviewError(unavailable);
  throwIfModel3DAborted(signal);
  const controller = new AbortController();
  let preempted = false;
  let fatal: Error | undefined;
  let renderer: Renderer | undefined;
  let release: (() => void) | undefined;
  let settled = false;
  const dispose = () => {
    controller.abort();
    renderer?.dispose();
    if (settled) release?.();
    signal.removeEventListener("abort", dispose);
  };
  signal.addEventListener("abort", dispose, { once: true });
  try {
    release = await model3DRendererBudget.acquire(options.background ? "background" : "viewer", controller.signal, () => {
      preempted = true;
      dispose();
    });
    throwIfModel3DAborted(controller.signal);
    const cached = options.background ? getModel3DThumbnail(source) : undefined;
    if (cached) {
      settled = true;
      dispose();
      return {
        dispose, reset: () => undefined,
        thumbnail: async () => { throwIfModel3DAborted(signal); return cached; }
      };
    }
    const [module, buffer] = await Promise.all([
      import("./model3d-preview-renderer"),
      fetchModel3DGLB(source.glbUrl!, controller.signal,
        options.background ? MODEL3D_AUTO_MAX_BYTES : 512 * 1024 * 1024)
    ]);
    throwIfModel3DAborted(controller.signal);
    renderer = await module.createModel3DRenderer(host, buffer, controller.signal, {
      interactive: !options.background,
      textureLimit: options.background ? 4096 : undefined,
      whiteMesh: source.whiteMesh,
      onError: (error) => {
        fatal = error;
        dispose();
        options.onError(error);
      }
    });
    throwIfModel3DAborted(controller.signal);
    settled = true;
    return {
      dispose,
      reset: renderer.reset,
      async thumbnail(): Promise<Model3DThumbnail> {
        try {
          throwIfModel3DAborted(controller.signal);
          const cached = getModel3DThumbnail(source);
          if (cached) return cached;
          const blob = await renderer!.thumbnail();
          throwIfModel3DAborted(controller.signal);
          const result = {
            assetId: source.assetId, contentVersion: source.contentVersion,
            renderVersion: MODEL3D_RENDER_VERSION, blob
          };
          cacheModel3DThumbnail(result);
          return result;
        } catch (error) {
          if (preempted) throw new Preempted();
          throw fatal ?? error;
        }
      }
    };
  } catch (error) {
    settled = true;
    dispose();
    if (preempted) throw new Preempted();
    throw fatal ?? error;
  }
}

interface ThumbnailJob {
  controller: AbortController;
  promise: Promise<Model3DThumbnail>;
  consumers: number;
}
const jobs = new Map<string, ThumbnailJob>();

export async function requestModel3DThumbnail(source: Model3DPreviewSource, signal: AbortSignal) {
  throwIfModel3DAborted(signal);
  const cached = getModel3DThumbnail(source);
  if (cached) return cached;
  if (!canAutoThumbnail(source)) throw new Model3DPreviewError("此模型需要主动打开预览后生成封面。");
  const key = model3DPreviewKey(source);
  let job = jobs.get(key);
  if (!job || job.controller.signal.aborted) {
    const controller = new AbortController();
    const created: ThumbnailJob = { controller, consumers: 0, promise: Promise.resolve(null as never) };
    created.promise = (async () => {
      // Detached host: no live canvas is attached to a static node.
      const host = document.createElement("div");
      while (true) {
        throwIfModel3DAborted(controller.signal);
        let session: Awaited<ReturnType<typeof openModel3DPreview>> | undefined;
        try {
          session = await openModel3DPreview(source, host, controller.signal, { background: true, onError: () => undefined });
          return await session.thumbnail();
        } catch (error) {
          if (!(error instanceof Preempted)) throw error;
          // Requeue behind the waiting interactive viewer, with no resources held.
        } finally { session?.dispose(); }
      }
    })().finally(() => { if (jobs.get(key) === created) jobs.delete(key); });
    job = created;
    jobs.set(key, created);
  }
  const current = job;
  current.consumers++;
  return new Promise<Model3DThumbnail>((resolve, reject) => {
    let finished = false;
    const finish = () => {
      if (finished) return false;
      finished = true;
      signal.removeEventListener("abort", cancel);
      current.consumers--;
      if (!current.consumers) current.controller.abort();
      return true;
    };
    const cancel = () => { if (finish()) reject(new DOMException("Preview cancelled", "AbortError")); };
    signal.addEventListener("abort", cancel, { once: true });
    current.promise.then(
      (result) => { if (finish()) resolve(result); },
      (error) => { if (finish()) reject(error); }
    );
    if (signal.aborted) cancel();
  });
}
