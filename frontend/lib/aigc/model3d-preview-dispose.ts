import type { BufferGeometry, InstancedMesh, Material, Object3D, Skeleton, Texture } from "three";

export class Model3DResources {
  private geometries = new Set<BufferGeometry>();
  private materials = new Set<Material>();
  private textures = new Set<Texture>();
  private images = new Set<{ close: () => void }>();
  private instances = new Set<InstancedMesh>();
  private skeletons = new Set<Skeleton>();

  track(value: unknown) {
    if (!value || typeof value !== "object") return;
    if ((value as Texture).isTexture) {
      this.textures.add(value as Texture);
    } else if ((value as Material).isMaterial) {
      const material = value as Material;
      this.materials.add(material);
      for (const property of Object.values(material)) {
        if (property?.isTexture) this.textures.add(property);
      }
    } else if ((value as BufferGeometry).isBufferGeometry) {
      this.geometries.add(value as BufferGeometry);
    } else if ((value as Object3D).isObject3D) {
      (value as Object3D).traverse((object) => {
        const mesh = object as Object3D & {
          geometry?: BufferGeometry; material?: Material | Material[];
          skeleton?: Skeleton;
        };
        this.track(mesh.geometry);
        if (Array.isArray(mesh.material)) mesh.material.forEach((material) => this.track(material));
        else this.track(mesh.material);
        if (mesh.skeleton) this.skeletons.add(mesh.skeleton);
        if ((object as InstancedMesh).isInstancedMesh) this.instances.add(object as InstancedMesh);
      });
    }
  }

  assertTextureSize(max: number) {
    for (const texture of this.textures) {
      const image = texture.image as { width?: number; height?: number } | undefined;
      if ((image?.width ?? 0) > max || (image?.height ?? 0) > max) return false;
    }
    return true;
  }

  dispose() {
    this.instances.forEach((instance) => instance.dispose());
    this.skeletons.forEach((skeleton) => skeleton.dispose());
    for (const texture of this.textures) {
      const images = Array.isArray(texture.image) ? texture.image : [texture.image];
      for (const image of images) {
        if (image && typeof image.close === "function") this.images.add(image);
      }
      texture.dispose();
    }
    this.images.forEach((image) => image.close());
    this.geometries.forEach((geometry) => geometry.dispose());
    this.materials.forEach((material) => material.dispose());
    this.textures.clear();
    this.images.clear();
    this.geometries.clear();
    this.materials.clear();
    this.instances.clear();
    this.skeletons.clear();
  }
}
