import { Model3DPreviewError, throwIfModel3DAborted } from "./model3d-preview";

const compressed = new Set(["KHR_draco_mesh_compression", "EXT_meshopt_compression", "KHR_texture_basisu"]);
const supportedRequired = new Set([
  "KHR_materials_unlit", "KHR_materials_clearcoat", "KHR_materials_dispersion",
  "KHR_materials_ior", "KHR_materials_sheen", "KHR_materials_specular",
  "KHR_materials_transmission", "KHR_materials_iridescence", "KHR_materials_anisotropy",
  "KHR_materials_volume", "KHR_materials_emissive_strength", "KHR_texture_transform",
  "KHR_mesh_quantization", "KHR_lights_punctual", "EXT_texture_webp", "EXT_mesh_gpu_instancing"
]);

export function validateModel3DGLB(buffer: ArrayBuffer): Record<string, unknown> {
  const invalid = () => new Model3DPreviewError("GLB 文件损坏或版本不受支持，请下载原始文件。");
  if (buffer.byteLength < 20) throw invalid();
  const view = new DataView(buffer);
  if (view.getUint32(0, true) !== 0x46546c67 || view.getUint32(4, true) !== 2 ||
      view.getUint32(8, true) !== buffer.byteLength) throw invalid();
  let offset = 12;
  let json: Record<string, unknown> | undefined;
  let binary = false;
  while (offset < buffer.byteLength) {
    if (offset + 8 > buffer.byteLength) throw invalid();
    const length = view.getUint32(offset, true);
    const type = view.getUint32(offset + 4, true);
    if (length % 4 || offset + 8 + length > buffer.byteLength || (offset === 12 && type !== 0x4e4f534a)) throw invalid();
    if (type === 0x4e4f534a) {
      if (json) throw invalid();
      try {
        json = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, offset + 8, length)));
      } catch { throw invalid(); }
      if (!json || typeof json !== "object" || Array.isArray(json)) throw invalid();
    } else if (type === 0x004e4942) {
      if (binary) throw invalid();
      binary = true;
    }
    offset += 8 + length;
  }
  if (!json || (json.asset as { version?: string } | undefined)?.version !== "2.0") throw invalid();

  // Inspect all nested URI fields, including extension payloads, before giving data
  // to the loader. Never let a private asset cause an arbitrary network request.
  function inspect(value: unknown): void {
    if (!value || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value)) {
      if (compressed.has(key)) {
        throw new Model3DPreviewError("此模型使用尚未支持的 Draco、Meshopt 或 KTX2 压缩，请下载文件查看。");
      }
      if (key === "uri" && (typeof child !== "string" ||
          !/^data:(?:application\/(?:octet-stream|gltf-buffer)|image\/(?:png|jpeg|webp));base64,[a-zA-Z0-9+/=\s]*$/.test(child))) {
        throw new Model3DPreviewError("模型包含外部资源引用，无法安全预览。请下载完整模型包。");
      }
      inspect(child);
    }
  }
  inspect(json);
  for (const field of ["extensionsUsed", "extensionsRequired"]) {
    const extensions = json[field] ?? [];
    if (!Array.isArray(extensions) || extensions.some((name) => typeof name !== "string")) throw invalid();
    for (const name of extensions) {
      if (compressed.has(name)) throw new Model3DPreviewError(`此模型使用尚未支持的压缩扩展 ${name}，请下载文件查看。`);
      if (field === "extensionsRequired" && !supportedRequired.has(name)) {
        throw new Model3DPreviewError("此模型需要尚未支持的 glTF 扩展，请下载文件查看。");
      }
    }
  }
  return json;
}

export async function fetchModel3DGLB(url: string, signal: AbortSignal, maxBytes: number) {
  const resolved = new URL(url, window.location.href);
  if (resolved.origin !== window.location.origin || !/^https?:$/.test(resolved.protocol) ||
      resolved.username || resolved.password) {
    throw new Model3DPreviewError("模型预览只允许经过授权的同源文件地址。");
  }
  const response = await fetch(resolved, { signal, credentials: "same-origin", redirect: "error", cache: "no-store" });
  if (!response.ok) throw new Model3DPreviewError(
    response.status === 401 || response.status === 403 ? "无权访问此模型，请重新登录或检查权限。" :
      "模型文件下载失败，请重试预览或下载文件。"
  );
  const tooLarge = () => new Model3DPreviewError("模型文件超出本次预览的内存预算，请下载文件查看。");
  if (Number(response.headers.get("content-length")) > maxBytes) {
    await response.body?.cancel();
    throw tooLarge();
  }
  if (!response.body) throw new Model3DPreviewError("模型文件为空，请下载原始文件。");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      throwIfModel3DAborted(signal);
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw tooLarge();
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally { reader.releaseLock(); }
  throwIfModel3DAborted(signal);
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength; }
  validateModel3DGLB(result.buffer);
  return result.buffer;
}
