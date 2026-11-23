import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { deflateSync, inflateSync } from "node:zlib";

export const PRO = "doubao-seedream-5-0-pro-260628";
export const FLASH = "doubao-seedream-5-0-flash-260915";
export const SEEDREAM55 = "doubao-seedream-5-5-261028";
export const PREFIX = "[Seedream55 Playwright 隔离验收]";
export const ids = {
  prompt: "s55-prompt",
  legacyText: "s55-legacy-text",
  legacyImage: "s55-legacy-image",
  reference1: "s55-reference-1",
  reference2: "s55-reference-2",
  output: "s55-output"
};

export function makeFixture(label) {
  const token = randomUUID();
  const assetIds = [`s55-${token}-reference-1`, `s55-${token}-reference-2`];
  const config = { model: PRO, aspect_ratio: "1:1", size: "2K", format: "png" };
  const node = (id, type, x, y, config, custom_name) => ({
    id, type, position: { x, y }, size: { width: 260, height: 220 },
    config, ...(custom_name ? { custom_name } : {})
  });
  const definition = {
    schemaVersion: 2,
    nodes: [
      node(ids.prompt, "text", 40, 40, {
        text: "受控验收提示词，不调用模型。", bbox_references: [], title: null,
        upstream_text_override: null
      }),
      node(ids.legacyText, "text_to_image", 360, 40, { ...config }),
      node(ids.reference1, "image", 40, 340, {
        asset_id: assetIds[0], bbox: null, bbox_asset_id: null, title: "普通参考图一"
      }),
      node(ids.reference2, "image", 40, 640, {
        asset_id: assetIds[1], bbox: null, bbox_asset_id: null, title: "普通参考图二"
      }),
      node(ids.legacyImage, "image_to_image", 360, 340, { ...config }, "旧图生图保留名称"),
      node(ids.output, "image", 680, 40, {
        asset_id: null, bbox: null, bbox_asset_id: null, title: "受控透明结果"
      })
    ],
    edges: [
      edge("s55-prompt-text", ids.prompt, "text", ids.legacyText, "prompt"),
      edge("s55-prompt-image", ids.prompt, "text", ids.legacyImage, "prompt"),
      edge("s55-reference-1-edge", ids.reference1, "image", ids.legacyImage, "image"),
      edge("s55-reference-2-edge", ids.reference2, "image", ids.legacyImage, "image"),
      edge("s55-output-edge", ids.legacyText, "image", ids.output, "image")
    ],
    viewport: { x: 40, y: 20, zoom: 0.65 }
  };
  return {
    name: `${PREFIX} ${label} ${token}`,
    description: "本脚本专属；真实 CRUD，Run 和媒体受控；禁止真实模型调用。",
    definition, assetIds, token
  };
}

function edge(id, sourceNodeId, sourceHandle, targetNodeId, targetHandle) {
  return { id, sourceNodeId, sourceHandle, targetNodeId, targetHandle };
}

// Deliberately tiny test raster, with opaque, transparent and half-alpha pixels.
export function makePng(transparent = true) {
  const width = 64;
  const height = 32;
  const scanlines = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = y * (1 + width * 4) + 1 + x * 4;
      scanlines.set([230, 60 + y, 25 + x,
        transparent ? (x < 16 ? 0 : x < 32 ? 128 : 255) : 255], offset);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header), chunk("IDAT", deflateSync(scanlines)), chunk("IEND", Buffer.alloc(0))
  ]);
}

function chunk(type, data) {
  const name = Buffer.from(type);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(Buffer.concat([name, data])));
  return Buffer.concat([length, name, data, checksum]);
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function inspectFixturePng(bytes) {
  assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  const idat = [];
  let header;
  for (let offset = 8; offset < bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    const name = bytes.subarray(offset + 4, offset + 8).toString();
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    assert.equal(crc32(bytes.subarray(offset + 4, offset + 8 + length)),
      bytes.readUInt32BE(offset + 8 + length), "PNG CRC");
    if (name === "IHDR") header = data;
    if (name === "IDAT") idat.push(data);
    offset += length + 12;
  }
  assert(header);
  assert.equal(header[8], 8);
  assert.equal(header[9], 6);
  const width = header.readUInt32BE(0);
  const height = header.readUInt32BE(4);
  const raw = inflateSync(Buffer.concat(idat));
  assert.equal(raw.length, height * (1 + width * 4));
  const alpha = new Set();
  for (let y = 0; y < height; y += 1) {
    assert.equal(raw[y * (1 + width * 4)], 0, "受控 PNG 使用 filter=0");
    for (let x = 0; x < width; x += 1) {
      alpha.add(raw[y * (1 + width * 4) + 1 + x * 4 + 3]);
    }
  }
  return {
    width, height, alpha: [...alpha].sort((a, b) => a - b),
    sha256: createHash("sha256").update(bytes).digest("hex")
  };
}

export function mediaAsset(id, transparent = false) {
  const now = "2026-11-18T00:00:00Z";
  return {
    id, project_id: null, task_id: null, type: transparent ? "generated_image" : "uploaded_image",
    status: "succeeded", mime_type: "image/png", url: `/api/assets/${id}/content`,
    tool_asset_role: transparent ? "output" : "input", asset_role: null,
    created_at: now, updated_at: now,
    metadata: {
      origin: "aigc", name: transparent ? "受控透明结果.png" : "普通参考图.png",
      width: 64, height: 32, format: "png",
      has_alpha: true, has_transparency: transparent,
      ...(transparent ? {
        model: SEEDREAM55, operation: "text_to_image",
        generation_mode: "rgba", background: "transparent"
      } : {})
    }
  };
}

export function controlledRun(pipeline, nodeId, number, resultAssetId, snapshot = pipeline.definition) {
  const timestamp = new Date().toISOString();
  const source = snapshot.nodes.find((node) => node.id === nodeId);
  assert(source, "受控 Run 必须使用当前画布节点");
  const metadata = {
    model: source.config.model, operation: source.config.operation ?? "text_to_image",
    generation_mode: source.config.generation_mode ?? "basic",
    background: source.config.generation_mode === "rgba" ? "transparent" : "opaque",
    format: source.config.format, width: 64, height: 32,
    has_alpha: true, has_transparency: source.config.generation_mode === "rgba"
  };
  const assets = [{
    asset_id: resultAssetId, ordinal: 0, mime_type: "image/png",
    download_url: `/api/assets/${resultAssetId}/content`,
    available: true, metadata
  }];
  const result = { kind: "assets", metadata, naming: null, text: null, text_digest: null, assets };
  return {
    run: {
      id: `s55-controlled-${pipeline.id}-${number}`, pipeline_id: pipeline.id,
      run_number: number, pipeline_revision: pipeline.revision,
      mode: "from_node", start_node_id: nodeId,
      source_run_id: null, source_node_id: null, status: "succeeded",
      definition_snapshot: structuredClone(snapshot), input_snapshot: {},
      error: null, cancellation_requested: false, created_at: timestamp,
      updated_at: timestamp, started_at: timestamp, finished_at: timestamp
    },
    nodes: [nodeId, ...snapshot.edges
      .filter((item) => item.sourceNodeId === nodeId && item.sourceHandle === "image")
      .map((item) => item.targetNodeId)]
      .map((id) => ({
        node_id: id, included_in_plan: true, status: "succeeded",
        current_task_id: null, reused_from_task_id: null,
        input_hash: "controlled-browser-only", result: structuredClone(result),
        error: null, attempts: []
      }))
  };
}

export function assertLegacyReadback(definition, original) {
  assert.equal(definition.schemaVersion, 2);
  assert.deepEqual(definition.edges.filter((edge) =>
    original.edges.some((old) => old.id === edge.id)), original.edges, "旧节点连线保留");
  for (const [id, operation] of [
    [ids.legacyText, "text_to_image"], [ids.legacyImage, "image_to_image"]
  ]) {
    const node = definition.nodes.find((item) => item.id === id);
    const old = original.nodes.find((item) => item.id === id);
    assert.equal(node?.type, "image_to_image");
    assert.equal(node.config.operation, operation);
    assert.equal(node.config.generation_mode ?? "basic", "basic");
    for (const field of ["model", "size", "format", "aspect_ratio"]) {
      assert.equal(node.config[field], old.config[field]);
    }
    for (const field of ["position", "size"]) {
      assert.deepEqual(node[field], old[field]);
    }
    assert.equal(node.custom_name ?? null, old.custom_name ?? null);
  }
  assert.deepEqual(definition.nodes.find((n) => n.id === ids.prompt).config,
    original.nodes.find((n) => n.id === ids.prompt).config);
}

export function selfTestFixture() {
  const rgba = inspectFixturePng(makePng());
  const opaque = inspectFixturePng(makePng(false));
  assert.deepEqual(rgba.alpha, [0, 128, 255]);
  assert.deepEqual(opaque.alpha, [255]);
  const fixture = makeFixture("工具自检");
  assert.equal(fixture.definition.nodes.length, 6);
  assert.equal(fixture.definition.edges.length, 5);
  assert.equal(fixture.definition.nodes.find((n) => n.id === ids.legacyImage).config.operation, undefined);
  return { rgba, opaque, result: "工具自检通过，非产品验收" };
}
