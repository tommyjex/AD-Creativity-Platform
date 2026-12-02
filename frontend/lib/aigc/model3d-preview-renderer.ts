import {
  ACESFilmicToneMapping, Box3, Color, Group, type InstancedMesh, Mesh, MeshStandardMaterial, PerspectiveCamera,
  PMREMGenerator, Scene, SRGBColorSpace, Vector2, Vector3, WebGLRenderer
} from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import {
  MODEL3D_MAX_THUMBNAIL_BYTES, Model3DPreviewError, throwIfModel3DAborted
} from "./model3d-preview";
import { loadModel3DGLB } from "./model3d-preview-load";

export async function createModel3DRenderer(
  host: HTMLElement, buffer: ArrayBuffer, signal: AbortSignal,
  options: { interactive: boolean; textureLimit?: number; whiteMesh?: boolean; onError: (error: Error) => void }
) {
  throwIfModel3DAborted(signal);
  let renderer: WebGLRenderer;
  try {
    renderer = new WebGLRenderer({ antialias: true, alpha: false });
  } catch {
    throw new Model3DPreviewError("此设备无法启用 WebGL，或图形资源不足。请重试预览或下载模型。");
  }
  let disposed = false;
  let frame = 0;
  let model: Awaited<ReturnType<typeof loadModel3DGLB>> | undefined;
  let environment: ReturnType<PMREMGenerator["fromScene"]> | undefined;
  let controls: OrbitControls | undefined;
  let observer: ResizeObserver | undefined;
  const scene = new Scene();
  const camera = new PerspectiveCamera(38, 4 / 3, 0.01, 100);
  const root = new Group();
  scene.add(root);
  scene.background = new Color("#20242a");
  renderer.outputColorSpace = SRGBColorSpace;
  renderer.toneMapping = ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1;
  renderer.setPixelRatio(options.interactive ? Math.min(window.devicePixelRatio || 1, 2) : 1);
  const canvas = renderer.domElement;
  canvas.style.cssText = "display:block;width:100%;height:100%;touch-action:none";
  canvas.setAttribute("aria-label", "3D 模型交互预览");
  host.appendChild(canvas);

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    cancelAnimationFrame(frame);
    frame = 0;
    signal.removeEventListener("abort", dispose);
    canvas.removeEventListener("webglcontextlost", contextLost);
    observer?.disconnect();
    controls?.dispose();
    model?.dispose();
    environment?.dispose();
    scene.clear();
    renderer.dispose();
    renderer.forceContextLoss();
    canvas.remove();
  };
  const contextLost = (event: Event) => {
    event.preventDefault();
    dispose();
    options.onError(new Model3DPreviewError("图形上下文已丢失，可能是设备资源不足。请重试预览或下载模型。"));
  };
  canvas.addEventListener("webglcontextlost", contextLost);
  signal.addEventListener("abort", dispose, { once: true });
  function render() {
    if (disposed) return;
    try { renderer.render(scene, camera); } catch {
      dispose();
      options.onError(new Model3DPreviewError("模型渲染失败，设备可能无法承载此模型。请下载文件查看。"));
    }
  }
  function invalidate() {
    if (disposed || frame) return;
    frame = requestAnimationFrame(() => { frame = 0; render(); });
  }
  function frameCamera(aspect: number) {
    camera.aspect = aspect;
    const limitingFov = Math.min(
      camera.fov * Math.PI / 360,
      Math.atan(Math.tan(camera.fov * Math.PI / 360) * aspect)
    );
    // The model is centered and scaled to a unit-radius world bounding sphere.
    const distance = 1.15 / Math.sin(limitingFov);
    camera.position.copy(new Vector3(1, 0.65, 1).normalize().multiplyScalar(distance));
    camera.near = 0.01;
    camera.far = distance + 100;
    camera.lookAt(0, 0, 0);
    camera.updateProjectionMatrix();
    if (controls) {
      controls.target.set(0, 0, 0);
      controls.minDistance = 1.05;
      controls.maxDistance = Math.min(80, distance * 10);
      controls.update();
    }
  }
  function resize() {
    if (disposed) return;
    const width = options.interactive ? Math.max(host.clientWidth, 1) : 640;
    const height = options.interactive ? Math.max(host.clientHeight, 1) : 480;
    renderer.setSize(width, height, false);
    frameCamera(width / height);
    invalidate();
  }

  try {
    const pmrem = new PMREMGenerator(renderer);
    const room = new RoomEnvironment();
    try { environment = pmrem.fromScene(room, 0.04); } finally {
      room.traverse((object) => { if ((object as InstancedMesh).isInstancedMesh) (object as InstancedMesh).dispose(); });
      room.dispose();
      pmrem.dispose();
    }
    scene.environment = environment.texture;
    const loaded = await loadModel3DGLB(buffer, signal);
    if (disposed || signal.aborted) {
      loaded.dispose();
      throwIfModel3DAborted(signal);
      throw new Model3DPreviewError("图形上下文已丢失，请重试预览。");
    }
    model = loaded;
    if (options.whiteMesh) {
      const neutral = new MeshStandardMaterial({ color: "#e4e6e9", roughness: 0.8, metalness: 0 });
      model.resources.track(neutral);
      model.scene.traverse((object) => { if (object instanceof Mesh) object.material = neutral; });
    }
    if (!model.resources.assertTextureSize(Math.min(options.textureLimit ?? Infinity, renderer.capabilities.maxTextureSize))) {
      throw new Model3DPreviewError("模型纹理超出设备能力或自动封面预算，请主动打开预览或下载模型。");
    }
    model.scene.updateMatrixWorld(true);
    const bounds = new Box3().setFromObject(model.scene, true);
    const center = bounds.getCenter(new Vector3());
    const radius = bounds.getSize(new Vector3()).length() / 2;
    if (bounds.isEmpty() || !Number.isFinite(radius) || radius <= 0 || !center.toArray().every(Number.isFinite)) {
      throw new Model3DPreviewError("模型没有可显示的有效几何体，请下载原始文件。");
    }
    root.add(model.scene);
    root.scale.setScalar(1 / radius);
    root.position.copy(center).multiplyScalar(-1 / radius);
    if (options.interactive) {
      controls = new OrbitControls(camera, canvas);
      controls.enableDamping = false;
      controls.autoRotate = false;
      controls.screenSpacePanning = true;
      controls.addEventListener("change", invalidate);
      observer = new ResizeObserver(resize);
      observer.observe(host);
    }
    resize();
    render();
    return {
      dispose,
      reset: () => { frameCamera(camera.aspect); invalidate(); },
      async thumbnail(): Promise<Blob> {
        throwIfModel3DAborted(signal);
        if (disposed) throw new Model3DPreviewError("预览已关闭。");
        // Capture through a separate camera so generating a cover never changes
        // the user's orbit/pan state. The shared renderer/context is reused.
        const size = renderer.getSize(new Vector2());
        const ratio = renderer.getPixelRatio();
        let pixels: HTMLCanvasElement;
        try {
          renderer.setPixelRatio(1);
          renderer.setSize(640, 480, false);
          const coverCamera = camera.clone();
          coverCamera.aspect = 4 / 3;
          coverCamera.position.copy(new Vector3(1, 0.65, 1).normalize().multiplyScalar(1.15 / Math.sin(coverCamera.fov * Math.PI / 360)));
          coverCamera.lookAt(0, 0, 0);
          coverCamera.updateProjectionMatrix();
          renderer.render(scene, coverCamera);
          pixels = document.createElement("canvas");
          pixels.width = 640;
          pixels.height = 480;
          const context = pixels.getContext("2d");
          if (!context) throw new Model3DPreviewError("无法生成模型封面。");
          context.drawImage(canvas, 0, 0);
        } finally {
          renderer.setPixelRatio(ratio);
          renderer.setSize(size.x, size.y, false);
          render();
        }
        const blob = await new Promise<Blob | null>((resolve) => pixels.toBlob(resolve, "image/webp", 0.86));
        throwIfModel3DAborted(signal);
        if (disposed || !blob || blob.type !== "image/webp" || blob.size > MODEL3D_MAX_THUMBNAIL_BYTES) {
          throw new Model3DPreviewError("无法生成不超过 1 MiB 的 WebP 封面，模型仍可下载。");
        }
        return blob;
      }
    };
  } catch (error) {
    dispose();
    throw error;
  }
}
