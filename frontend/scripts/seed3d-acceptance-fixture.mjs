import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { makePng, mediaAsset } from "./seedream55-acceptance-fixture.mjs";

export const MODEL = "doubao-seed3d-3-0-261128";
export const FORMATS = ["glb", "fbx", "obj", "3mf", "usd", "usdz"];
export const ROLES = ["front_view", "back_view", "left_view", "right_view", "top_view", "bottom_view"];
export const QUALITIES = ["low", "medium", "high", "xhigh", "ultra"];
export const GENERATOR = "seed3d-generator";
export const OUTPUT = "seed3d-output-0";
export const timestamp = "2026-12-02T00:00:00Z";
export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// An asymmetric textured box: face colors and unequal axes make rotation observable.
// The embedded PNG and geometry are deterministic; no provider or remote assets.
export function buildGlb(variant = "valid") {
  const white = variant === "white";
  const corners = [
    [-1, -0.7, -0.4], [1, -0.7, -0.4], [1, 0.7, -0.4], [-1, 0.7, -0.4],
    [-1, -0.7, 0.4], [1, -0.7, 0.4], [1, 0.7, 0.4], [-1, 0.7, 0.4]
  ];
  const faces = [
    [[4, 5, 6, 7], [0, 0, 1], [1, 0.7, 0.5]],
    [[1, 0, 3, 2], [0, 0, -1], [0.3, 1, 0.5]],
    [[5, 1, 2, 6], [1, 0, 0], [0.4, 0.5, 1]],
    [[0, 4, 7, 3], [-1, 0, 0], [1, 0.3, 0.6]],
    [[7, 6, 2, 3], [0, 1, 0], [0.6, 1, 1]],
    [[0, 1, 5, 4], [0, -1, 0], [1, 1, 0.3]]
  ];
  const positions = [], normals = [], colors = [], uv = [], indices = [];
  for (const [points, normal, color] of faces) {
    const base = positions.length / 3;
    for (const point of points) {
      positions.push(...corners[point]);
      normals.push(...normal);
      colors.push(...color);
    }
    uv.push(0, 0, 1, 0, 1, 1, 0, 1);
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  const floatBuffer = (values) => {
    const bytes = Buffer.alloc(values.length * 4);
    values.forEach((value, i) => bytes.writeFloatLE(value, i * 4));
    return bytes;
  };
  const indexBytes = Buffer.alloc(indices.length * 2);
  indices.forEach((value, i) => indexBytes.writeUInt16LE(value, i * 2));
  const chunks = white ? [
    floatBuffer(positions), floatBuffer(normals), floatBuffer(colors), floatBuffer(uv), indexBytes
  ] : [
    floatBuffer(positions), floatBuffer(normals), floatBuffer(colors),
    floatBuffer(uv), indexBytes, makePng(false)
  ];
  let offset = 0;
  const bufferViews = chunks.map((chunk, i) => {
    const view = { buffer: 0, byteOffset: offset, byteLength: chunk.length };
    if (i < 4) view.target = 34962;
    if (i === 4) view.target = 34963;
    offset += Math.ceil(chunk.length / 4) * 4;
    return view;
  });
  const binary = Buffer.alloc(offset);
  chunks.forEach((chunk, i) => chunk.copy(binary, bufferViews[i].byteOffset));
  const json = {
    asset: { version: "2.0", generator: "Seed3D independent QA fixture v1" },
    scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{
      attributes: { POSITION: 0, NORMAL: 1, COLOR_0: 2, TEXCOORD_0: 3 },
      indices: 4, material: 0, mode: 4
    }] }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 24, type: "VEC3", min: [-1, -0.7, -0.4], max: [1, 0.7, 0.4] },
      { bufferView: 1, componentType: 5126, count: 24, type: "VEC3" },
      { bufferView: 2, componentType: 5126, count: 24, type: "VEC3" },
      { bufferView: 3, componentType: 5126, count: 24, type: "VEC2" },
      { bufferView: 4, componentType: 5123, count: 36, type: "SCALAR" }
    ],
    materials: [{ pbrMetallicRoughness: {
      baseColorTexture: { index: 0 }, metallicFactor: 0.15, roughnessFactor: 0.65
    } }],
    textures: [{ sampler: 0, source: 0 }],
    samplers: [{ magFilter: 9728, minFilter: 9728, wrapS: 33071, wrapT: 33071 }],
    images: [{ bufferView: 5, mimeType: "image/png" }],
    buffers: [{ byteLength: binary.length }], bufferViews
  };
  if (white) {
    json.meshes[0].primitives[0].attributes = { POSITION: 0, NORMAL: 1 };
    delete json.meshes[0].primitives[0].material;
    for (const field of ["materials", "textures", "samplers", "images"]) delete json[field];
  }
  if (variant === "external") json.images = [{ uri: "https://seed3d-forbidden.invalid/texture.png" }];
  if (variant === "unsupported") json.extensionsRequired = ["QA_unsupported_extension"];
  if (variant === "compressed") json.extensionsRequired = ["KHR_draco_mesh_compression"];
  const text = Buffer.from(JSON.stringify(json));
  const padded = Buffer.alloc(Math.ceil(text.length / 4) * 4, 0x20);
  text.copy(padded);
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + padded.length + 8 + binary.length, 8);
  const chunkHeader = (length, type) => {
    const bytes = Buffer.alloc(8);
    bytes.writeUInt32LE(length);
    bytes.writeUInt32LE(type, 4);
    return bytes;
  };
  const bytes = Buffer.concat([
    header, chunkHeader(padded.length, 0x4e4f534a), padded,
    chunkHeader(binary.length, 0x004e4942), binary
  ]);
  if (variant === "corrupt") bytes.writeUInt32LE(bytes.length + 4, 8);
  return bytes;
}

export function inspectGlb(bytes) {
  assert.equal(bytes.readUInt32LE(0), 0x46546c67);
  assert.equal(bytes.readUInt32LE(4), 2);
  assert.equal(bytes.readUInt32LE(8), bytes.length);
  const jsonLength = bytes.readUInt32LE(12);
  assert.equal(jsonLength % 4, 0);
  assert.equal(bytes.readUInt32LE(16), 0x4e4f534a);
  const json = JSON.parse(bytes.subarray(20, 20 + jsonLength).toString());
  const binStart = 20 + jsonLength;
  assert.equal(bytes.readUInt32LE(binStart + 4), 0x004e4942);
  assert.equal(binStart + 8 + bytes.readUInt32LE(binStart), bytes.length);
  for (const view of json.bufferViews) {
    assert.equal(view.byteOffset % 4, 0);
    assert(view.byteOffset + view.byteLength <= json.buffers[0].byteLength);
  }
  assert.equal(json.accessors[4].count % 3, 0);
  return {
    byteSize: bytes.length, sha256: sha256(bytes), vertices: 24,
    triangleFaces: json.accessors[4].count / 3,
    textures: [{ width: 64, height: 32, mimeType: "image/png", embedded: true }],
    extensions: json.extensionsRequired ?? [], geometry: "asymmetric box",
    boundary: "Tiny deterministic PBR fixture; not ultra/8K or provider performance evidence."
  };
}

export function modelAsset(id, format = "glb", covered = true, overrides = {}) {
  const glb = buildGlb();
  const metadata = {
    name: `QA-model.${format}`, model: MODEL, model_format: format, storage_format: format,
    asset_type: "generated_model3d",
    content_version: sha256(glb), size_bytes: glb.length, geometry_quality: "medium",
    texture_resolution: "4K", ...overrides
  };
  return {
    id, project_id: null, task_id: null, type: "generated_model3d", status: "succeeded",
    mime_type: format === "glb" ? "model/gltf-binary" : "application/octet-stream",
    url: `/api/assets/${id}/content`, metadata, created_at: timestamp, updated_at: timestamp,
    tool_asset_role: "output", asset_role: null,
    preview: {
      asset_id: id, model_format: format, storage_format: format,
      mime_type: format === "glb" ? "model/gltf-binary" : "application/octet-stream",
      size_bytes: metadata.size_bytes, content_version: metadata.content_version,
      texture_resolution: metadata.texture_resolution,
      ...(metadata.task_mode ? { task_mode: metadata.task_mode, texture: metadata.texture } : {}),
      preview_available: format === "glb",
      preview_unavailable_reason: format === "glb" ? null : "此格式暂不支持预览",
      cover_url: covered ? `/api/assets/${id}/model3d-cover?v=${metadata.content_version}` : null,
      glb_url: format === "glb" ? `/api/assets/${id}/content?v=${metadata.content_version}` : null,
      download_url: `/api/assets/${id}/content?download=1`, archive_url: null
    }
  };
}

export function makeFixture(scenario = "workflow", role = "editor") {
  const assets = new Map();
  const bytes = new Map();
  const referenceIds = Array.from({ length: 6 }, (_, i) => `seed3d-reference-${i}`);
  for (const id of referenceIds) {
    assets.set(id, mediaAsset(id));
    bytes.set(id, makePng(false));
  }
  if (scenario === "workflow") {
    const image = makePng(false);
    for (let i = 0; i < 25; i += 1) {
      const id = `seed3d-library-${i}`;
      const asset = mediaAsset(id);
      asset.metadata.name = `${id}.png`;
      assets.set(id, asset);
      bytes.set(id, image);
    }
  }
  const nodes = [];
  const node = (id, type, x, y, config) => ({
    id, type, position: { x, y }, size: { width: 260, height: 220 }, config
  });
  if (scenario === "workflow") nodes.push(node(GENERATOR, "model3d_generation", 80, 60, {
    model: MODEL, geometry_quality: "medium", texture_resolution: "4K", file_format: "glb",
    local_asset_ids: { reference_images: referenceIds },
    reference_image_roles: Object.fromEntries(referenceIds.map((id, i) => [`local:${id}`, ROLES[i]]))
  }));
  const count = scenario === "covered20" ? 20 : scenario === "auto" ? 4 : 1;
  for (let i = 0; i < count; i += 1) {
    const id = `seed3d-asset-${i}`;
    const covered = !["auto", "offscreen", "viewer"].includes(scenario);
    const asset = modelAsset(id, scenario === "stl" ? "stl" : "glb", covered);
    if (scenario === "viewer") asset.preview.texture_resolution = "8K";
    assets.set(id, asset);
    bytes.set(id, buildGlb());
    nodes.push(node(`seed3d-output-${i}`, "model3d",
      scenario === "offscreen" ? 100000 : scenario === "workflow" ? 450 : 60 + i % 5 * 285,
      scenario === "offscreen" ? 100000 : 70 + Math.floor(i / 5) * 245,
      { asset_id: id, title: null }));
  }
  // Keep the camera anchored on a normal node while the missing-cover GLB is offscreen.
  if (scenario === "offscreen") nodes.push(node("seed3d-anchor", "text", 60, 70, {
    text: "Offscreen GLB must not load", bbox_references: [], title: null
  }));
  const pipeline = {
    id: `s55-controlled-pipeline-seed3d-${scenario}-${role}`,
    name: "[Seed3D independent QA]", description: "Memory-only controlled browser fixture",
    definition: { schemaVersion: 2, nodes, edges: [], viewport: { x: 0, y: 0, zoom: 0.65 } },
    revision: 1, source_template_id: null, source_template_revision: null,
    latest_run_status: null, thumbnail_asset_id: null, thumbnail: null,
    created_at: timestamp, updated_at: timestamp
  };
  return {
    scenario, role, pipeline, assets, bytes, referenceIds, runs: new Map(),
    submissions: [], saves: [], requests: [], blocked: [], errors: [],
    expectedRun: false, coverWrites: [], reads: 0
  };
}

export function fixtureSelfTest() {
  const bytes = buildGlb();
  assert.deepEqual(bytes, buildGlb());
  const info = inspectGlb(bytes);
  assert.throws(() => inspectGlb(buildGlb("corrupt")));
  assert.equal(makeFixture("covered20").pipeline.definition.nodes.length, 20);
  assert.equal(makeFixture().pipeline.definition.nodes[0].config.geometry_quality, "medium");
  assert.equal(FORMATS.includes("stl"), false);
  return info;
}
