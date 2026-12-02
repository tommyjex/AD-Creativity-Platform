"use client";

import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { apiClient } from "@/lib/api-client";
import type { Model3DPreviewItem } from "@/lib/api-types";
import type { Model3DPreviewSource, Model3DThumbnail } from "@/lib/aigc/model3d-preview";

export const model3DQueryKey = (pipelineId: string, assetId: string, version?: string) =>
  ["aigc", "model3d", pipelineId, assetId, version ?? "latest"] as const;

type Pending = { resolve: (item: Model3DPreviewItem) => void; reject: (error: unknown) => void };
const batches = new WeakMap<QueryClient, Map<string, Map<string, Pending[]>>>();

// Each asset retains its own cache/invalidation identity, while same-tick reads
// share one authorized manifest request (chunked at the API's 200-ID boundary).
export function fetchModel3DPreview(client: QueryClient, pipelineId: string, assetId: string): Promise<Model3DPreviewItem> {
  let pipelines = batches.get(client);
  if (!pipelines) { pipelines = new Map(); batches.set(client, pipelines); }
  let pending = pipelines.get(pipelineId);
  if (!pending) {
    pending = new Map();
    pipelines.set(pipelineId, pending);
    const batch = pending;
    queueMicrotask(() => {
      pipelines!.delete(pipelineId);
      const ids = [...batch.keys()];
      for (let offset = 0; offset < ids.length; offset += 200) {
        const chunk = ids.slice(offset, offset + 200);
        void apiClient.getAigcModel3DPreviews(pipelineId, chunk).then(({ items }) => {
          const byId = new Map(items.map((item) => [item.asset_id, item]));
          for (const id of chunk) {
            const item = byId.get(id);
            if (item) client.setQueryData(model3DQueryKey(pipelineId, id, item.content_version), item);
            for (const request of batch.get(id) ?? []) {
              if (item) request.resolve(item);
              else request.reject(new Error("3D 资产不可用"));
            }
          }
        }).catch((error: unknown) => {
          for (const id of chunk) for (const request of batch.get(id) ?? []) request.reject(error);
        });
      }
    });
  }
  return new Promise((resolve, reject) => {
    pending!.set(assetId, [...pending!.get(assetId) ?? [], { resolve, reject }]);
  });
}

export function useModel3DPreview(pipelineId: string | null, assetId: string | null, contentVersion?: string) {
  const client = useQueryClient();
  return useQuery({
    queryKey: model3DQueryKey(pipelineId ?? "", assetId ?? "", contentVersion),
    enabled: Boolean(pipelineId && assetId),
    queryFn: () => fetchModel3DPreview(client, pipelineId!, assetId!),
    staleTime: Infinity,
    retry: false
  });
}

export async function saveModel3DThumbnail(client: QueryClient, pipelineId: string, thumbnail: Model3DThumbnail) {
  await apiClient.uploadAigcModel3DCover(pipelineId, thumbnail.assetId, thumbnail.contentVersion, thumbnail.blob, thumbnail.renderVersion);
  await client.invalidateQueries({
    queryKey: ["aigc", "model3d", pipelineId, thumbnail.assetId],
    predicate: (query) => query.queryKey[4] === "latest" || query.queryKey[4] === thumbnail.contentVersion
  });
}

export function model3DPreviewSource(item: Model3DPreviewItem): Model3DPreviewSource {
  return {
    assetId: item.asset_id,
    contentVersion: item.content_version,
    format: item.model_format,
    glbUrl: item.preview_available ? item.glb_url ?? undefined : undefined,
    downloadUrl: item.download_url ?? "",
    thumbnailUrl: item.cover_url ?? undefined,
    byteSize: item.size_bytes,
    whiteMesh: item.texture === false && item.task_mode === "image_to_mesh",
    textureMaxDimension: item.texture_resolution === "4K" ? 4096 : item.texture_resolution === "8K" ? 8192 : undefined,
    previewUnavailableReason: item.preview_unavailable_reason ?? undefined
  };
}
