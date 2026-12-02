export interface Model3DPreviewSource {
  assetId: string;
  contentVersion: string;
  format: string;
  glbUrl?: string | null;
  downloadUrl: string;
  thumbnailUrl?: string | null;
  fileName?: string;
  byteSize?: number | null;
  textureMaxDimension?: number | null;
  whiteMesh?: boolean;
  previewUnavailableReason?: string | null;
}

export interface Model3DThumbnail {
  assetId: string;
  contentVersion: string;
  renderVersion: string;
  blob: Blob;
}

export const MODEL3D_RENDER_VERSION = "neutral-room-v1";
export const MODEL3D_AUTO_MAX_BYTES = 64 * 1024 * 1024;
export const MODEL3D_MAX_THUMBNAIL_BYTES = 1024 * 1024;

export function model3DPreviewKey(source: Pick<Model3DPreviewSource, "assetId" | "contentVersion">) {
  return JSON.stringify([source.assetId, source.contentVersion, MODEL3D_RENDER_VERSION]);
}

export function model3DPreviewUnavailable(source: Model3DPreviewSource): string | null {
  if (source.format.toLowerCase() !== "glb") return "此格式暂不支持预览，请下载模型文件。";
  return source.previewUnavailableReason || (!source.glbUrl ? "模型预览文件不可用，请下载原始文件。" : null);
}

export function canAutoThumbnail(source: Model3DPreviewSource): boolean {
  return !model3DPreviewUnavailable(source) && !source.thumbnailUrl &&
    typeof source.byteSize === "number" && Number.isFinite(source.byteSize) &&
    source.byteSize > 0 && source.byteSize <= MODEL3D_AUTO_MAX_BYTES &&
    (source.whiteMesh === true || (
      typeof source.textureMaxDimension === "number" && Number.isFinite(source.textureMaxDimension) &&
      source.textureMaxDimension > 0 && source.textureMaxDimension <= 4096
    ));
}

// Blobs, not object URLs: mounted consumers own and revoke their own URLs.
const thumbnails = new Map<string, Model3DThumbnail>();
const listeners = new Set<() => void>();

export function getModel3DThumbnail(source: Model3DPreviewSource) {
  return thumbnails.get(model3DPreviewKey(source));
}

export function subscribeModel3DThumbnails(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function cacheModel3DThumbnail(thumbnail: Model3DThumbnail) {
  if (thumbnail.renderVersion !== MODEL3D_RENDER_VERSION ||
      thumbnail.blob.type !== "image/webp" || !thumbnail.blob.size ||
      thumbnail.blob.size > MODEL3D_MAX_THUMBNAIL_BYTES) {
    throw new Error("模型封面必须为不超过 1 MiB 的 WebP。");
  }
  const key = model3DPreviewKey(thumbnail);
  thumbnails.delete(key);
  thumbnails.set(key, thumbnail);
  while (thumbnails.size > 32) thumbnails.delete(thumbnails.keys().next().value!);
  listeners.forEach((listener) => listener());
}

export function model3DPreviewError(error: unknown): Error {
  if (error instanceof Model3DPreviewError) return error;
  return new Model3DPreviewError("模型加载失败，文件可能损坏或设备资源不足。请重试预览或下载文件。");
}

export class Model3DPreviewError extends Error {}

export function model3DAbortError() {
  return new DOMException("Preview cancelled", "AbortError");
}

export function throwIfModel3DAborted(signal: AbortSignal) {
  if (signal.aborted) throw model3DAbortError();
}
