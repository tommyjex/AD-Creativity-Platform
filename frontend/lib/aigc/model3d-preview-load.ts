import { LoadingManager } from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { Model3DResources } from "./model3d-preview-dispose";
import { validateModel3DGLB } from "./model3d-preview-glb";
import { Model3DPreviewError, throwIfModel3DAborted } from "./model3d-preview";

export async function loadModel3DGLB(buffer: ArrayBuffer, signal: AbortSignal) {
  validateModel3DGLB(buffer);
  throwIfModel3DAborted(signal);
  const resources = new Model3DResources();
  const urls = new Set<string>();
  const pending = new Set<Promise<unknown>>();
  const manager = new LoadingManager();
  manager.setURLModifier((url) => {
    if (url.startsWith("blob:")) { urls.add(url); return url; }
    if (url.startsWith("data:")) return url;
    throw new Model3DPreviewError("模型包含外部资源引用，请下载完整模型包。");
  });
  const loader = new GLTFLoader(manager);
  loader.register((parser) => {
    const getDependency = parser.getDependency.bind(parser);
    parser.getDependency = (type: string, index: number) => {
      const result = Promise.resolve(getDependency(type, index)).then((value) => {
        resources.track(value);
        return value;
      });
      pending.add(result);
      // Keep rejected promises observed even when the root parse has already failed.
      void result.catch(() => undefined);
      return result;
    };
    return { name: "LOCAL_RESOURCE_OWNERSHIP" };
  });
  const dispose = () => {
    resources.dispose();
    urls.forEach((url) => URL.revokeObjectURL(url));
    urls.clear();
  };
  try {
    const gltf = await loader.parseAsync(buffer, "");
    gltf.scenes.forEach((scene) => resources.track(scene));
    throwIfModel3DAborted(signal);
    return { scene: gltf.scene, resources, dispose };
  } catch (error) {
    // A failed parallel dependency must not leave its successful siblings alive.
    let size = -1;
    while (size !== pending.size) {
      size = pending.size;
      await Promise.allSettled(pending);
    }
    dispose();
    throw error;
  }
}
