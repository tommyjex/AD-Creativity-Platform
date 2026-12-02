import type { Asset, ReferenceAssetKind } from "@/lib/api-types";
import { isModel3DAsset } from "@/lib/aigc/model3d-generation-contract";

export const AIGC_SELECTABLE_MEDIA_ASSETS_QUERY_KEY = ["aigc", "selectable-media-assets"] as const;

const MEDIA_ASSET_TYPES: Record<
  ReferenceAssetKind,
  ReadonlySet<Asset["type"]>
> = {
  image: new Set(["generated_image", "uploaded_image"]),
  video: new Set(["uploaded_video", "storyboard_video", "final_video"]),
  audio: new Set(["uploaded_audio", "generated_audio"])
};

export function getSelectableMediaAssetKind(asset: Asset): ReferenceAssetKind | null {
  return (["image", "video", "audio"] as const).find((kind) => isSelectableMediaAsset(asset, kind)) ?? null;
}

export function isSelectableMediaAsset(
  asset: Asset,
  kind: ReferenceAssetKind
): boolean {
  if (
    isModel3DAsset(asset) ||
    asset.status !== "succeeded" ||
    asset.asset_role === "internal_base" ||
    asset.asset_role === "internal_layer"
  ) {
    return false;
  }
  return Boolean(
    asset.mime_type?.startsWith(`${kind}/`) ||
      MEDIA_ASSET_TYPES[kind].has(asset.type)
  );
}
