import type { Asset } from "@/lib/api-types";
import type { Model3DPreviewSource } from "@/lib/aigc/model3d-preview";
import { getAssetDownloadUrlById } from "@/lib/asset-display";

export function model3DLibrarySource(asset: Asset): Model3DPreviewSource {
  const text = (key: string) => typeof asset.metadata[key] === "string" ? asset.metadata[key] as string : undefined;
  return {
    assetId: asset.id, contentVersion: text("content_version") ?? asset.updated_at,
    format: text("model_format") ?? "3D", downloadUrl: getAssetDownloadUrlById(asset.id) ?? "",
    thumbnailUrl: text("cover_url"), fileName: text("name"),
    // Lists never fetch GLB or create a renderer, even when no cover exists.
    previewUnavailableReason: "从画布打开模型可交互预览；此处支持下载。"
  };
}
