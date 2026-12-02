export function encodeModel3DGLB(json: Record<string, unknown>, binary = new Uint8Array()) {
  const text = new TextEncoder().encode(JSON.stringify(json));
  const jsonSize = Math.ceil(text.length / 4) * 4;
  const binSize = Math.ceil(binary.length / 4) * 4;
  const result = new ArrayBuffer(20 + jsonSize + (binSize ? 8 + binSize : 0));
  const view = new DataView(result);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, result.byteLength, true);
  view.setUint32(12, jsonSize, true);
  view.setUint32(16, 0x4e4f534a, true);
  new Uint8Array(result, 20, jsonSize).fill(32);
  new Uint8Array(result, 20, text.length).set(text);
  if (binSize) {
    view.setUint32(20 + jsonSize, binSize, true);
    view.setUint32(24 + jsonSize, 0x004e4942, true);
    new Uint8Array(result, 28 + jsonSize, binary.length).set(binary);
  }
  return result;
}

// Deterministic 12-triangle, 24-vertex PBR box. Unequal dimensions and a translated
// node exercise world-space framing. A 1x1 embedded PNG exercises texture loading.
export function model3DBoxFixture(textured = false) {
  const faces = [
    [1, 1.5, .5, 1, 1.5, -.5, 1, -1.5, .5, 1, -1.5, -.5],
    [-1, 1.5, -.5, -1, 1.5, .5, -1, -1.5, -.5, -1, -1.5, .5],
    [-1, 1.5, -.5, 1, 1.5, -.5, -1, 1.5, .5, 1, 1.5, .5],
    [-1, -1.5, .5, 1, -1.5, .5, -1, -1.5, -.5, 1, -1.5, -.5],
    [-1, 1.5, .5, 1, 1.5, .5, -1, -1.5, .5, 1, -1.5, .5],
    [1, 1.5, -.5, -1, 1.5, -.5, 1, -1.5, -.5, -1, -1.5, -.5]
  ];
  const normals = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
  const arrays = [
    new Float32Array(faces.flat()),
    new Float32Array(normals.flatMap((normal) => Array.from({ length: 4 }, () => normal).flat())),
    new Float32Array(Array.from({ length: 6 }, () => [0, 1, 1, 1, 0, 0, 1, 0]).flat()),
    new Uint16Array(Array.from({ length: 6 }, (_, face) => [0, 2, 1, 2, 3, 1].map((index) => index + face * 4)).flat())
  ];
  const binary = new Uint8Array(arrays.reduce((total, array) => total + array.byteLength, 0));
  let offset = 0;
  const bufferViews = arrays.map((array) => {
    const result = { buffer: 0, byteOffset: offset, byteLength: array.byteLength };
    binary.set(new Uint8Array(array.buffer, array.byteOffset, array.byteLength), offset);
    offset += array.byteLength;
    return result;
  });
  const json = {
    asset: { version: "2.0", generator: "local-deterministic-test-fixture" },
    scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0, translation: [11, -7, 4] }],
    buffers: [{ byteLength: binary.length }], bufferViews,
    accessors: [
      { bufferView: 0, componentType: 5126, count: 24, type: "VEC3", min: [-1, -1.5, -0.5], max: [1, 1.5, 0.5] },
      { bufferView: 1, componentType: 5126, count: 24, type: "VEC3" },
      { bufferView: 2, componentType: 5126, count: 24, type: "VEC2" },
      { bufferView: 3, componentType: 5123, count: 36, type: "SCALAR" }
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 }, indices: 3, material: 0 }] }],
    materials: [{ pbrMetallicRoughness: {
      baseColorFactor: [0.12, 0.65, 0.8, 1], metallicFactor: 0.3, roughnessFactor: 0.35,
      ...(textured ? { baseColorTexture: { index: 0 } } : {})
    } }],
    ...(textured ? {
      images: [{ uri: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aLTsAAAAASUVORK5CYII=" }],
      textures: [{ source: 0 }]
    } : {})
  };
  return { buffer: encodeModel3DGLB(json, binary), json, binary };
}
