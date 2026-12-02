import assert from "node:assert/strict";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { chromium, expect } from "@playwright/test";
import {
  MODEL, FORMATS, QUALITIES, ROLES, GENERATOR, OUTPUT, timestamp,
  buildGlb, inspectGlb, fixtureSelfTest, makeFixture, modelAsset, sha256
} from "./seed3d-acceptance-fixture.mjs";
import { makePng } from "./seedream55-acceptance-fixture.mjs";
import { observeWebGL } from "./seed3d-webgl-observer.mjs";
import { selfTestWebGL } from "./seed3d-webgl-self-test.mjs";

const args = new Set(process.argv.slice(2));
const frontend = localOrigin(process.env.FRONTEND_BASE_URL ?? "https://localhost:3000");
const output = path.resolve(process.env.PLAYWRIGHT_ARTIFACTS_PATH ??
  `/tmp/seed3d-qa-${new Date().toISOString().replace(/[:.]/g, "-")}`);
assert(output.startsWith("/tmp/") || output.startsWith("/private/tmp/"), "Evidence must stay under /tmp");
const allViewports = [
  { width: 1440, height: 900 }, { width: 834, height: 1112 }, { width: 390, height: 844 }
];
const subset = [...args].find((arg) => arg.startsWith("--viewport="))?.split("=")[1];
const viewports = allViewports.filter((viewport) => !subset || label(viewport) === subset);
const only = [...args].find((arg) => arg.startsWith("--scenario="))?.split("=")[1];
const liveGlbPath = process.env.SEED3D_LIVE_GLB;
assert(!liveGlbPath || only === "live", "Supply --scenario=live with SEED3D_LIVE_GLB");
assert(only !== "live" || liveGlbPath, "Set SEED3D_LIVE_GLB to an already generated local GLB");
const excludedScenarios = new Set(([...args].find((arg) => arg.startsWith("--exclude="))?.split("=")[1] ?? "").split(","));
const scenarios = ["workflow", "task-modes", "covered20", "offscreen", "auto", "viewer", "canvas-actions", "readonly",
  "stl", "corrupt", "external", "unsupported", "no-webgl", "http403", "context-lost"];
if (liveGlbPath) scenarios.push("live");
const report = {
  status: "PREPARED_NOT_RUN", startedAt: new Date().toISOString(), frontend, output,
  scope: liveGlbPath
    ? "Real AigcEditor and WebGL with an existing provider GLB; controlled API responses; no provider calls from browser"
    : "Real AigcEditor, native WebGL; memory-only API mocks; no backend/provider execution",
  exclusions: [
    "Paid generation, provider quality and wire serialization, TOS and database persistence",
    "Backend auth enforcement, cache/materialization correctness require backend tests",
    "Tiny fixture timing does not establish ultra/8K performance"
  ],
  platform: { os: os.platform(), release: os.release(), arch: os.arch(), node: process.version },
  fixture: liveGlbPath ? null : fixtureSelfTest(), results: []
};

if (args.has("--help")) {
  console.log(`Seed3D independent mock-only acceptance
  node scripts/verify-aigc-seed3d.mjs --prepare
  node scripts/verify-aigc-seed3d.mjs --prepare --self-test-webgl
  node scripts/verify-aigc-seed3d.mjs --run --implementation-ready
  Optional: --viewport=390x844 --scenario=viewer
  An existing provider artifact: SEED3D_LIVE_GLB=/path/to/model.glb with --scenario=live
  FRONTEND_BASE_URL=https://localhost:3000
  PLAYWRIGHT_ARTIFACTS_PATH=/tmp/seed3d-qa-<run>
No server startup, user cookies, real API calls, or persistent writes.
Full run requires explicit implementation-ready confirmation.
Uses the existing seedream55 controlled development route (real AigcEditor).
--prepare checks fixtures, the fail-closed API guard, and writes GLBs under /tmp.
Results distinguish scoped pass, partial coverage, failure, and not-run.
`);
} else {
  await mkdir(output, { recursive: true });
  report.guard = await guardSelfTest();
  for (const variant of ["valid", "corrupt", "external", "unsupported", "compressed"]) {
    await writeFile(path.join(output, `fixture-${variant}.glb`), buildGlb(variant));
  }
  if (args.has("--self-test-webgl")) report.gpuObserverSelfTest = await selfTestWebGL(output);
  if (args.has("--run")) {
    assert(args.has("--implementation-ready"), "Await parent implementation-ready before acceptance");
    assert(viewports.length && (!only || scenarios.includes(only)), "Unknown viewport/scenario");
    await run();
  } else {
    report.plannedScenarios = scenarios;
    report.requiredHooks = {
      existingRoute: "/workspace/aigc/acceptance/seedream55?pipelineId=s55-controlled-pipeline-*",
      config: 'select[aria-label="几何质量"], select[aria-label="纹理分辨率"], select[aria-label="3D 输出格式"]',
      references: "[data-model3d-reference-key]",
      output: "[data-model3d-preview]",
      viewer: '[role="dialog"]:has(canvas[aria-label="3D 模型交互预览"])',
      errors: '[role="alert"], button "重试预览"',
      note: "Uses native labels from current implementation; no synthetic test DOM."
    };
  }
  report.finishedAt = new Date().toISOString();
  await persist();
  console.log(JSON.stringify({
    status: report.status, report: path.join(output, "report.json"), fixture: report.fixture,
    results: report.results.map(({ viewport, scenario, status, error }) => ({ viewport, scenario, status, error }))
  }, null, 2));
}

function localOrigin(value) {
  const url = new URL(value);
  assert(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
  assert(["http:", "https:"].includes(url.protocol) && !url.username && !url.password);
  return url.origin;
}
function label(viewport) { return `${viewport.width}x${viewport.height}`; }
async function persist() { await writeFile(path.join(output, "report.json"), JSON.stringify(report, null, 2)); }
function safe(error) { return String(error?.message ?? error).slice(0, 4000); }
function json(body, status = 200) {
  return { status, contentType: "application/json", body: JSON.stringify(body) };
}
function savedConfig(state) { return state.pipeline.definition.nodes.find((node) => node.id === GENERATOR).config; }
function countRequests(state, predicate) { return state.requests.filter(predicate).length; }
function glbReads(state) { return state.requests.filter((request) => request.kind === "glb"); }
function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

// API decisions are shared by Playwright and a loopback proxy. The proxy also
// intercepts native downloads, which can bypass browser request routing.
function handleApi(state, pathname, search, method, body, headers = {}) {
  const pipelinePath = `/api/aigc/pipelines/${state.pipeline.id}`;
  const request = { path: pathname, method, at: Date.now() };
  state.requests.push(request);
  const deny = (reason, status = 409) => {
    state.blocked.push({ ...request, reason });
    return json({ code: "qa_request_blocked", message: reason }, status);
  };
  if (pathname === "/api/auth/me" && method === "GET") return json({
    id: "seed3d-qa-user", username: "seed3d-qa", display_name: "Independent QA",
    role: state.role === "viewer" ? "viewer" : "creator", status: "active", must_change_password: false,
    created_at: timestamp, updated_at: timestamp, last_login_at: null
  });
  if (pathname === "/api/auth/setup-status" && method === "GET") return json({ initialized: true });
  if (pathname === pipelinePath && method === "GET") {
    state.reads += 1;
    return json(state.pipeline);
  }
  if (pathname === pipelinePath && method === "PUT") {
    if (state.role === "viewer") return deny("Viewer attempted pipeline mutation", 403);
    assert.equal(body.expected_revision, state.pipeline.revision, "Pipeline save revision");
    assert.equal(body.name, state.pipeline.name, "Only isolated fixture may be saved");
    state.pipeline = { ...state.pipeline, definition: structuredClone(body.definition),
      revision: state.pipeline.revision + 1 };
    state.saves.push(structuredClone(state.pipeline.definition));
    return json(state.pipeline);
  }
  if (pathname === `${pipelinePath}/model3d-previews` && method === "POST") {
    request.kind = "manifest";
    assert(Array.isArray(body.asset_ids) && body.asset_ids.length <= 200);
    assert.equal(new Set(body.asset_ids).size, body.asset_ids.length);
    request.assetIds = body.asset_ids;
    return json({ items: body.asset_ids.map((id) => {
      assert(state.assets.get(id)?.preview, `Unknown fixture preview ${id}`);
      return state.assets.get(id).preview;
    }) });
  }
  const coverId = pathname.match(new RegExp(`^${pipelinePath}/assets/([^/]+)/model3d-cover$`))?.[1];
  if (coverId && method === "PUT") {
    if (state.role === "viewer") return deny("Viewer attempted cover upload", 403);
    const asset = state.assets.get(coverId);
    assert(asset && Buffer.isBuffer(body));
    assert.equal(search.get("content_version"), asset.metadata.content_version);
    assert.equal(search.get("render_version"), "neutral-room-v1", "Cover renderer contract must agree with backend");
    assert.equal(headers["content-type"]?.split(";")[0], "image/webp");
    assert(body.length > 0 && body.length <= 1024 * 1024);
    assert.equal(body.subarray(0, 4).toString(), "RIFF");
    assert.equal(body.subarray(8, 12).toString(), "WEBP");
    state.coverWrites.push({ id: coverId, bytes: body.length, sha256: sha256(body),
      renderVersion: search.get("render_version") });
    state.bytes.set(`${coverId}:cover`, body);
    asset.preview.cover_url = `/api/assets/${coverId}/model3d-cover`;
    return json({ asset_id: coverId, content_version: asset.metadata.content_version,
      cover_url: asset.preview.cover_url });
  }
  if (pathname === `${pipelinePath}/runs` && method === "GET") return json({
    items: [...state.runs.values()].map((detail) => detail.run).reverse(),
    total: state.runs.size, page: 1, page_size: 100
  });
  if (pathname === `${pipelinePath}/runs` && method === "POST") {
    if (state.role === "viewer" || !state.expectedRun) return deny("Unarmed Run, never forwarded");
    assert.equal(body.mode, "from_node");
    assert.equal(body.start_node_id, GENERATOR);
    state.expectedRun = false;
    const config = structuredClone(savedConfig(state));
    assert.equal(config.model, MODEL);
    assert(!("subdivision_level" in config));
    const id = `seed3d-generated-${state.runs.size + 1}`;
    const white = config.task_mode === "image_to_mesh";
    const content = config.file_format === "glb" ? buildGlb(white ? "white" : "valid") : nonGlbBytes(config.file_format);
    const asset = modelAsset(id, config.file_format, !white, white ? {
      texture: false, task_mode: "image_to_mesh", texture_resolution: null,
      content_version: sha256(content), size_bytes: content.length
    } : {});
    state.assets.set(id, asset);
    state.bytes.set(id, content);
    const snapshot = structuredClone(state.pipeline.definition);
    const result = { kind: "assets", text: null, text_digest: null, naming: null,
      metadata: asset.metadata, assets: [{
        asset_id: id, ordinal: 0, mime_type: asset.mime_type, available: true,
        download_url: asset.url, metadata: asset.metadata
      }] };
    const number = state.runs.size + 1;
    const runId = `seed3d-run-${number}`;
    const detail = {
      run: {
        id: runId, pipeline_id: state.pipeline.id, run_number: number,
        pipeline_revision: state.pipeline.revision, mode: "from_node", start_node_id: GENERATOR,
        source_run_id: null, source_node_id: null, status: "succeeded",
        definition_snapshot: snapshot, input_snapshot: {}, error: null,
        cancellation_requested: false, created_at: timestamp, updated_at: timestamp,
        started_at: timestamp, finished_at: timestamp
      },
      nodes: [GENERATOR, OUTPUT].map((node_id) => ({
        node_id, included_in_plan: true, status: "succeeded", current_task_id: null,
        reused_from_task_id: null, input_hash: `qa-${number}`, result,
        error: null, attempts: []
      }))
    };
    // Mock the documented server materialization response, not the DOM. This
    // proves UI projection only; backend materialization is independently tested.
    const outputNode = state.pipeline.definition.nodes.find((node) => node.id === OUTPUT);
    outputNode.config = { ...outputNode.config, asset_id: id,
      generated_by_model_node_id: GENERATOR, generated_output_handle: "model3d",
      generated_from_run_id: runId };
    if (!state.pipeline.definition.edges.length) state.pipeline.definition.edges.push({
      id: "seed3d-output-edge", sourceNodeId: GENERATOR, sourceHandle: "model3d",
      targetNodeId: OUTPUT, targetHandle: "model3d"
    });
    state.pipeline.revision += 1;
    state.pipeline.latest_run_status = "succeeded";
    state.runs.set(runId, detail);
    state.submissions.push({ request: body, config, runId, assetId: id });
    return json(detail, 201);
  }
  const detail = [...state.runs.values()].find((entry) => pathname === `/api/aigc/runs/${entry.run.id}`);
  if (detail && method === "GET") return json(detail);
  if (["/api/assets", "/api/tools/assets", "/api/aigc/assets/images"].includes(pathname) && method === "GET") {
    return json([...state.assets.values()].map((entry) => {
      const asset = { ...entry };
      delete asset.preview;
      return asset;
    }));
  }
  if (pathname === "/api/aigc/pipelines" && method === "GET") {
    return json({ items: [state.pipeline], page: 1, page_size: 100, total: 1 });
  }
  const match = pathname.match(/^\/api\/assets\/([^/]+)(?:\/(content|model3d-cover))?$/);
  if (match && method === "GET") {
    const [, id, resource] = match;
    const asset = state.assets.get(id);
    if (!asset) return deny("Unknown fixture asset");
    if (!resource) { request.kind = "asset-detail"; return json(asset); }
    if (resource === "model3d-cover") {
      request.kind = "cover";
      const bytes = state.bytes.get(`${id}:cover`);
      return { status: 200, contentType: bytes ? "image/webp" : "image/png", body: bytes ?? makePng(false) };
    }
    const download = search.get("download") === "1";
    request.kind = download ? "download" : asset.type === "generated_model3d" ? "glb" : "reference";
    request.assetId = id;
    if (!download && state.fault === "http403" && asset.type === "generated_model3d") {
      return json({ message: "Controlled permission error" }, 403);
    }
    return {
      status: 200, contentType: asset.mime_type, body: state.bytes.get(id),
      headers: download ? { "content-disposition": `attachment; filename="${asset.metadata.name}"` } : {}
    };
  }
  return deny("Unknown API: fail closed");
}

function nonGlbBytes(format) {
  if (format === "stl") return Buffer.from("solid QA\nendsolid QA\n");
  if (format === "obj") return Buffer.from("# controlled OBJ\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n");
  return Buffer.from(`Controlled ${format.toUpperCase()} download bytes; not format interoperability evidence\n`);
}

async function startProxy(state) {
  const sockets = new Set();
  const server = http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://127.0.0.1");
      if (url.pathname.startsWith("/api/")) {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const buffer = Buffer.concat(chunks);
        const body = request.headers["content-type"]?.includes("application/json")
          ? JSON.parse(buffer.toString() || "{}") : buffer;
        const result = handleApi(state, url.pathname, url.searchParams, request.method, body, request.headers);
        response.writeHead(result.status, { "content-type": result.contentType, ...result.headers });
        response.end(result.body);
        return;
      }
      // No arbitrary app routes, server actions, cookies, authorization or redirects.
      if (!["GET", "HEAD"].includes(request.method) ||
          !(url.pathname.startsWith("/_next/") || url.pathname === "/__nextjs_font/geist-latin.woff2" ||
            url.pathname === "/workspace/aigc/acceptance/seedream55" ||
            url.pathname === "/favicon.ico")) {
        state.blocked.push({ method: request.method, path: url.pathname, reason: "Proxy allowlist" });
        response.writeHead(409); response.end(); return;
      }
      const target = new URL(url.pathname + url.search, frontend);
      const transport = target.protocol === "https:" ? https : http;
      const upstream = transport.request(target, {
        method: request.method, rejectUnauthorized: false,
        headers: { accept: request.headers.accept ?? "*/*", host: target.host }
      }, (source) => {
        const headers = { ...source.headers };
        delete headers["set-cookie"];
        response.writeHead(source.statusCode, headers);
        source.pipe(response);
      });
      upstream.on("error", () => { response.writeHead(502); response.end(); });
      request.on("aborted", () => upstream.destroy());
      upstream.end();
    } catch (error) {
      state.errors.push(safe(error));
      response.writeHead(500); response.end("QA proxy failure");
    }
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.on("close", () => sockets.delete(socket));
  });
  server.on("upgrade", (request, socket, head) => {
    const target = new URL(request.url, frontend);
    if (!target.pathname.startsWith("/_next/")) { socket.destroy(); return; }
    const transport = target.protocol === "https:" ? https : http;
    const upstream = transport.request(target, {
      headers: { ...request.headers, host: target.host, cookie: "", authorization: "" },
      rejectUnauthorized: false
    });
    upstream.on("upgrade", (source, remote, remoteHead) => {
      sockets.add(remote);
      remote.on("error", () => remote.destroy());
      remote.on("close", () => sockets.delete(remote));
      socket.write(`HTTP/1.1 ${source.statusCode} ${source.statusMessage}\r\n` +
        source.rawHeaders.reduce((text, value, index, headers) =>
          index % 2 === 0 ? `${text}${value}: ${headers[index + 1]}\r\n` : text, "") + "\r\n");
      if (head.length) remote.write(head);
      if (remoteHead.length) socket.write(remoteHead);
      socket.pipe(remote).pipe(socket);
    });
    upstream.on("error", () => socket.destroy());
    upstream.end();
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject); server.listen(0, "127.0.0.1", resolve);
  });
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => {
      server.close(resolve); for (const socket of sockets) socket.destroy();
    })
  };
}

async function installGuard(context, state, origin) {
  await context.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin && url.origin !== frontend) {
      state.blocked.push({ path: url.pathname, method: request.method(), reason: "External request" });
      await route.abort("blockedbyclient");
      return;
    }
    if (url.pathname.startsWith("/api/")) {
      try {
        const headers = request.headers();
        const body = headers["content-type"]?.includes("application/json")
          ? request.postDataJSON() : request.postDataBuffer();
        const result = handleApi(state, url.pathname, url.searchParams, request.method(), body, headers);
        const observed = state.requests.at(-1);
        const isGlb = observed?.kind === "glb";
        if (isGlb) {
          state.activeGlb = (state.activeGlb ?? 0) + 1;
          state.maxActiveGlb = Math.max(state.maxActiveGlb ?? 0, state.activeGlb);
        }
        try {
          if (state.scenario === "auto" && isGlb) await delay(100);
          await route.fulfill(result);
        } finally {
          if (isGlb) {
            state.activeGlb -= 1;
            observed.finishedAt = Date.now();
          }
        }
      } catch (error) {
        state.errors.push(safe(error));
        await route.fulfill(json({ message: "QA mock contract error" }, 500));
      }
      return;
    }
    if (origin === url.origin && url.pathname === "/__nextjs_original-stack-frames" && request.method() === "POST") {
      // Next dev symbolication for the deliberately failed WebGL probe; never forward it.
      await route.fulfill(json([]));
      return;
    }
    if (url.origin !== origin || !["GET", "HEAD"].includes(request.method())) {
      state.blocked.push({ path: url.pathname, method: request.method(), reason: "Non-proxy request" });
      await route.abort("blockedbyclient");
      return;
    }
    await route.continue();
  });
  await context.routeWebSocket("**/*", (socket) => {
    const url = new URL(socket.url());
    if (url.host === new URL(origin).host && url.pathname.startsWith("/_next/")) {
      const server = socket.connectToServer();
      server.onMessage((message) => {
        let action;
        try { action = JSON.parse(String(message)).action; } catch { /* Non-JSON handshake. */ }
        if (["building", "built", "reloadPage", "serverComponentChanges", "addedPage", "removedPage"].includes(action)) {
          (state.hmrSuppressed ??= []).push(action);
          return;
        }
        socket.send(message);
      });
    } else socket.close();
  });
}

async function guardSelfTest() {
  const state = makeFixture();
  const base = `/api/aigc/pipelines/${state.pipeline.id}`;
  assert.equal(handleApi(state, "/api/generate", new URLSearchParams(), "POST", {}).status, 409);
  assert.equal(handleApi(state, `${base}/runs`, new URLSearchParams(), "POST", {}).status, 409);
  assert.equal(handleApi(state, "/api/aigc/pipelines/user-data", new URLSearchParams(), "PUT", {}).status, 409);
  state.expectedRun = true;
  assert.equal(handleApi(state, `${base}/runs`, new URLSearchParams(), "POST", {
    mode: "from_node", start_node_id: GENERATOR
  }).status, 201);
  assert.equal(state.submissions.length, 1);
  const viewer = makeFixture("viewer", "viewer");
  assert.equal(handleApi(viewer, `/api/aigc/pipelines/${viewer.pipeline.id}`,
    new URLSearchParams(), "PUT", {}).status, 403);
  assert.equal(handleApi(viewer, `/api/aigc/pipelines/${viewer.pipeline.id}/assets/seed3d-asset-0/model3d-cover`,
    new URLSearchParams(), "PUT", Buffer.alloc(1)).status, 403);
  return { status: "SELF_TEST_ONLY", unarmedGenerationBlocked: true,
    unknownWriteBlocked: true, viewerWritesBlocked: true, forwardedApiRequests: 0 };
}

async function run() {
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader",
        "--disable-breakpad", "--disable-crash-reporter"]
    });
    report.platform.browser = browser.version();
    report.platform.gpuMode = "Chromium ANGLE SwiftShader (software WebGL, real rasterization)";
    for (const viewport of viewports) {
      for (const scenario of scenarios.filter((name) => (!only || name === only) && !excludedScenarios.has(name))) {
        const result = await verifyScenario(browser, viewport, scenario);
        report.results.push(result);
        await persist();
        console.log(`${result.viewport} ${scenario}: ${result.status}${result.error ? ` ${result.error.split("\n")[0]}` : ""}`);
      }
    }
    const firstOpens = report.results.filter((item) => item.scenario === "viewer")
      .flatMap((item) => item.firstOpenSamples ?? []).sort((a, b) => a - b);
    report.firstOpenP75 = {
      samples: firstOpens, ms: firstOpens[Math.ceil(firstOpens.length * 0.75) - 1] ?? null,
      method: "UI click to first nonuniform default-framebuffer pixels, fresh page per sample",
      caveat: "ReadPixels observer adds overhead; fixed tiny fixture; not provider performance"
    };
    report.status = report.results.some((item) => item.status !== "PASS") ? "FAIL" :
      only || subset || excludedScenarios.size > 1 || !excludedScenarios.has("") ? "PARTIAL" : "PASS_SCOPED";
  } catch (error) {
    report.status = "BLOCKED"; report.error = safe(error);
  } finally { await browser?.close(); }
  if (report.status === "FAIL" || report.status === "BLOCKED") process.exitCode = 1;
}

async function verifyScenario(browser, viewport, scenario) {
  const result = { viewport: label(viewport), scenario, status: "NOT_RUN", checks: [] };
  const errors = ["corrupt", "external", "unsupported", "no-webgl", "http403", "context-lost"];
  const fixtureScenario = ["readonly", "task-modes"].includes(scenario) ? "workflow" :
    errors.includes(scenario) || ["canvas-actions", "live"].includes(scenario) ? "viewer" : scenario;
  const state = makeFixture(fixtureScenario, scenario === "readonly" ? "viewer" : "editor");
  state.fault = scenario;
  if (scenario === "live") {
    const id = "seed3d-asset-0";
    const bytes = await readFile(liveGlbPath);
    assert.equal(bytes.subarray(0, 4).toString(), "glTF");
    const hash = sha256(bytes);
    const texture = /8k/i.test(path.basename(liveGlbPath)) ? "8K" : "4K";
    const asset = modelAsset(id, "glb", false, {
      name: path.basename(liveGlbPath), size_bytes: bytes.length, content_version: hash, texture_resolution: texture,
    });
    // Limit this scenario to the viewer; auto-cover is already exercised separately.
    asset.preview.texture_resolution = "8K";
    state.assets.set(id, asset);
    state.bytes.set(id, bytes);
    result.glb = { name: path.basename(liveGlbPath), bytes: bytes.length, sha256: hash, texture };
  }
  if (["corrupt", "external", "unsupported"].includes(scenario)) {
    state.bytes.set("seed3d-asset-0", buildGlb(scenario));
  }
  if (scenario === "stl") state.bytes.set("seed3d-asset-0", nonGlbBytes("stl"));
  const proxy = await startProxy(state);
  const context = await browser.newContext({
    viewport, acceptDownloads: true, ignoreHTTPSErrors: true,
    serviceWorkers: "block", deviceScaleFactor: 1
  });
  await installGuard(context, state, proxy.origin);
  await context.addInitScript(observeWebGL, {
    unavailable: scenario === "no-webgl", minSceneColors: scenario === "task-modes" ? 5 : 17
  });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  const resourceFailures = [];
  page.on("requestfailed", (request) => resourceFailures.push({
    path: new URL(request.url()).pathname, error: request.failure()?.errorText
  }));
  page.on("response", (response) => {
    if (response.status() >= 400) resourceFailures.push({ path: new URL(response.url()).pathname, status: response.status() });
  });
  page.on("pageerror", (error) => pageErrors.push(safe(error)));
  page.on("console", (message) => { if (message.type() === "error") consoleErrors.push(message.text()); });
  page.setDefaultTimeout(12000);
  const check = async (name, action) => {
    const item = { name, status: "RUNNING" }; result.checks.push(item);
    try { item.evidence = await action(); item.status = "PASS"; }
    catch (error) { item.status = "FAIL"; item.error = safe(error); throw error; }
  };
  const load = async () => {
    await page.goto(`${proxy.origin}/workspace/aigc/acceptance/seedream55?pipelineId=${state.pipeline.id}`,
      { waitUntil: "networkidle", timeout: 60000 });
    await page.getByTestId("aigc-editor-header").waitFor({ timeout: 30000 });
  };
  try {
    await load();
    if (scenario === "workflow") await workflow(page, state, viewport, check, result);
    if (scenario === "task-modes") await taskModes(page, state, viewport, check, result);
    if (scenario === "covered20") await check("20 covered nodes: one batch, zero GLB and contexts", async () => {
      await expect.poll(() => countRequests(state, (r) => r.kind === "manifest")).toBeGreaterThan(0);
      await observationWindow(page);
      const manifests = state.requests.filter((r) => r.kind === "manifest");
      assert(manifests.length <= 1, `Expected <=1 metadata batch, got ${manifests.length}`);
      assert.equal(manifests[0].assetIds.length, 20, "All 20 nodes must be represented, not hidden from test");
      assert.equal(countRequests(state, (r) => r.kind === "asset-detail" && r.path.includes("seed3d-asset")), 0);
      assert.equal(glbReads(state).length, 0);
      const gpu = await snapshot(page);
      assert.equal(gpu.createdContexts, 0);
      return { manifests, gpu, glbRequests: 0 };
    });
    if (scenario === "offscreen") await check("Offscreen missing-cover model does not load GLB", async () => {
      await expect.poll(() => countRequests(state, (r) => r.kind === "manifest")).toBeGreaterThan(0);
      const preview = page.locator('[data-model3d-preview="seed3d-asset-0"]');
      if (await preview.count()) {
        const box = await preview.boundingBox();
        assert(!box || box.x > viewport.width || box.y > viewport.height ||
          box.x + box.width < 0 || box.y + box.height < 0, "Fixture must genuinely be offscreen");
      }
      await observationWindow(page);
      assert.equal(glbReads(state).length, 0);
      assert.equal((await snapshot(page)).createdContexts, 0);
      return { glbRequests: 0, gpu: await snapshot(page) };
    });
    if (scenario === "auto") await check("Automatic thumbnails serialize and release contexts", async () => {
      await expect.poll(() => state.coverWrites.length, { timeout: 30000 }).toBeGreaterThan(0);
      await expect.poll(async () => (await snapshot(page)).activeContexts, { timeout: 30000 }).toBe(0);
      await observationWindow(page);
      const gpu = await snapshot(page);
      assert(gpu.maxActive <= 1);
      assert((state.maxActiveGlb ?? 0) <= 1, "Automatic GLB downloads must serialize");
      assert(gpu.contexts.some((entry) => entry.firstPixelsAt !== null), "Thumbnail must really render");
      for (const upload of state.coverWrites) assert(upload.bytes <= 1024 * 1024);
      return { uploads: state.coverWrites, gpu, glbRequests: glbReads(state).length,
        maxConcurrentGlb: state.maxActiveGlb };
    });
    if (scenario === "viewer") await viewer(page, state, viewport, check, result, load);
    if (scenario === "live") await check("Provider GLB renders, orbits, downloads and releases WebGL", async () => {
      await assertWidth(page);
      const startedAt = await page.evaluate(() => performance.now());
      await openViewer(page, false);
      const dialog = page.getByRole("dialog");
      await expect.poll(async () => {
        const alert = dialog.getByRole("alert");
        if (await alert.isVisible()) return `error: ${await alert.textContent()}`;
        return (await lastPixels(page)).uniqueColors > 16 ? "rendered" : "waiting";
      }, { timeout: 90000 }).toBe("rendered");
      const initial = await rendered(page);
      await screenshot(page, result, "provider-render");
      const bounds = await dialog.locator("canvas").boundingBox();
      assert(bounds);
      await page.mouse.move(bounds.x + bounds.width * 0.4, bounds.y + bounds.height * 0.5);
      await page.mouse.down();
      await page.mouse.move(bounds.x + bounds.width * 0.62, bounds.y + bounds.height * 0.6, { steps: 8 });
      await page.mouse.up();
      await expect.poll(async () => (await lastPixels(page)).lastHash, { timeout: 20000 }).not.toBe(initial.lastHash);
      const file = await download(page, dialog.getByRole("link", { name: "下载模型", exact: true }),
        state.bytes.get("seed3d-asset-0"), `${label(viewport)}-provider.glb`);
      await closeViewer(page);
      assert.equal(state.submissions.length, 0);
      return { firstModelPixelsMs: initial.firstPixelsAt - startedAt, initial, download: file };
    });
    if (scenario === "canvas-actions") await check("4px node drag threshold and context-menu entries", async () => {
      const node = page.locator(`.react-flow__node[data-id="${OUTPUT}"]`);
      const surface = node.getByRole("group", { name: "3D 模型预览" });
      const position = () => state.pipeline.definition.nodes.find(({ id }) => id === OUTPUT).position;
      const start = structuredClone(position());
      const drag = async (distance) => {
        await closePanels(page);
        await expect(surface).toBeVisible();
        const box = await surface.boundingBox();
        assert(box);
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.down();
        await page.mouse.move(box.x + box.width / 2 + distance, box.y + box.height / 2, { steps: 4 });
        await page.mouse.up();
      };
      await drag(2);
      await observationWindow(page, 850);
      assert.deepEqual(position(), start);
      await drag(24);
      await expect.poll(() => position().x).toBeGreaterThan(start.x);
      await surface.dispatchEvent("dblclick");
      await expect(page.getByRole("button", { name: "关闭预览" })).toHaveCount(0);
      await closePanels(page);
      const pane = page.locator(".react-flow__pane");
      const bounds = await pane.boundingBox();
      assert(bounds);
      await pane.click({ button: "right", position: { x: bounds.width - 40, y: 90 } });
      const menu = page.getByRole("dialog", { name: "添加节点" });
      await expect(menu.getByRole("option", { name: /3D 模型生成/ })).toBeVisible();
      await expect(menu.getByRole("option", { name: /^3D 模型(?:\s|$)(?!生成)/ })).toBeVisible();
      await menu.getByRole("option", { name: /3D 模型生成/ }).click();
      await expect.poll(() => state.pipeline.definition.nodes.some(({ type }) => type === "model3d_generation")).toBe(true);
    });
    if (scenario === "readonly") await check("Viewer is read-only but may preview and download", async () => {
      await selectGenerator(page);
      const controls = page.getByRole("combobox");
      for (const control of await controls.all()) await expect(control).toBeDisabled();
      for (const name of [/^生成$/, /^从此节点运行$/, /^本地上传$/]) {
        for (const button of await page.getByRole("button", { name }).all()) await expect(button).toBeDisabled();
      }
      await closePanels(page);
      await openViewer(page);
      await rendered(page);
      await download(page, page.getByRole("dialog").getByRole("link", { name: "下载模型", exact: true }),
        state.bytes.get("seed3d-asset-0"), `${label(viewport)}-readonly.glb`);
      await closeViewer(page);
      assert.equal(state.coverWrites.length, 0);
      assert.equal(state.saves.length, 0);
      assert.equal(state.submissions.length, 0);
    });
    if (scenario === "stl") await check("Existing STL downloads without WebGL", async () => {
      const preview = page.locator('[data-model3d-preview="seed3d-asset-0"]');
      await expect(preview).toContainText("此格式暂不支持预览");
      await download(page, preview.getByRole("link", { name: "下载模型" }),
        state.bytes.get("seed3d-asset-0"), `${label(viewport)}-stl.stl`);
      assert.equal((await snapshot(page)).createdContexts, 0);
    });
    if (errors.includes(scenario)) await check(`${scenario}: preview error preserves download; retry is not generation`, async () => {
      await openViewer(page, false);
      const dialog = page.getByRole("dialog");
      if (scenario === "context-lost") {
        await rendered(page);
        await page.evaluate(() => {
          const live = window.__seed3dQA.entries.find((entry) => !entry.gl.isContextLost());
          if (!live) throw new Error("No native WebGL context to lose");
          live.gl.getExtension("WEBGL_lose_context").loseContext();
        });
      }
      await expect(dialog.getByRole("alert")).toBeVisible();
      const message = await dialog.getByRole("alert").innerText();
      const before = state.submissions.length;
      await dialog.getByRole("button", { name: "重试预览" }).click();
      if (scenario === "context-lost") await rendered(page);
      else await expect(dialog.getByRole("alert")).toBeVisible();
      await download(page, dialog.getByRole("link", { name: "下载模型", exact: true }),
        state.bytes.get("seed3d-asset-0"), `${label(viewport)}-${scenario}.glb`);
      assert.equal(state.submissions.length, before);
      await closeViewer(page);
      return { message, submissions: state.submissions.length, gpu: await snapshot(page) };
    });
    await check("No horizontal overflow or unhandled errors; no forwarded API", async () => {
      await assertWidth(page);
      assert.deepEqual(state.errors, []);
      assert.deepEqual(state.blocked, []);
      assert.deepEqual(pageErrors, []);
      return { apiRequests: state.requests.length, forwarded: 0, consoleErrors };
    });
    await screenshot(page, result, "final");
    result.status = "PASS";
  } catch (error) {
    result.status = "FAIL"; result.error = safe(error);
    result.bootstrap = await page.evaluate(() => ({
      url: location.href, readyState: document.readyState,
      scripts: [...document.scripts].map((script) => script.src).filter(Boolean),
      resources: performance.getEntriesByType("resource").map((entry) => ({
        name: entry.name, duration: entry.duration, transferSize: entry.transferSize
      })),
      text: document.body.innerText.slice(0, 5000)
    })).catch(() => null);
    await screenshot(page, result, "failure").catch(() => {});
  } finally {
    result.network = state.requests;
    result.blocked = state.blocked;
    result.handlerErrors = state.errors;
    result.pageErrors = pageErrors;
    result.consoleErrors = consoleErrors;
    result.resourceFailures = resourceFailures;
    result.gpu = await snapshot(page).catch(() => null);
    result.submissions = state.submissions;
    result.coverWrites = state.coverWrites;
    result.hmrSuppressed = state.hmrSuppressed ?? [];
    await context.close();
    await proxy.close();
  }
  return result;
}

async function taskModes(page, state, viewport, check, result) {
  const mode = page.getByLabel("任务模式", { exact: true });
  const format = page.getByLabel("3D 输出格式", { exact: true });
  const quality = page.getByLabel("几何质量", { exact: true });
  const resolution = page.getByLabel("纹理分辨率", { exact: true });
  await selectGenerator(page);
  await check("Mode dropdown, conditional controls, and white GLB submission", async () => {
    await expect(mode).toHaveValue("image_to_textured");
    await resolution.selectOption("8K");
    await mode.selectOption("image_to_mesh");
    await expect(resolution).toHaveCount(0);
    await expect(format.locator('option[value="stl"]')).toHaveCount(1);
    await format.selectOption("stl");
    await quality.selectOption("high");
    await page.getByText("高级设置", { exact: true }).click();
    await page.getByLabel("目标面数").fill("30000");
    await page.getByLabel("表面细节").selectOption("smooth");
    await mode.selectOption("image_to_textured");
    await expect(resolution).toHaveValue("8K");
    await expect(format).toHaveValue("glb");
    await mode.selectOption("image_to_mesh");
    await expect(format).toHaveValue("stl");
    await expect(quality).toHaveValue("high");
    await format.selectOption("glb");
    await expect.poll(() => savedConfig(state).face).toBe(30000);
    await submit(page, state);
    assert.equal(state.submissions.at(-1).config.task_mode, "image_to_mesh");
    assert.equal(state.submissions.at(-1).config.geometry_detail, "smooth");
    await closePanels(page);
  });
  await check("Untextured GLB auto cover, interactive pixels, rotate, zoom, pan, and download", async () => {
    const id = state.submissions.at(-1).assetId;
    const preview = page.locator(`[data-model3d-asset-id="${id}"]`).first();
    await expect.poll(() => state.coverWrites.some((upload) => upload.id === id), { timeout: 30000 }).toBe(true);
    await preview.getByRole("button", { name: "查看 3D 模型", exact: true }).click();
    const initial = await rendered(page, 5);
    const dialog = page.getByRole("dialog");
    const box = await dialog.locator("canvas").boundingBox();
    assert(box);
    await page.mouse.move(box.x + box.width * 0.45, box.y + box.height * 0.48);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.62, box.y + box.height * 0.61, { steps: 8 });
    await page.mouse.up();
    await expect.poll(async () => (await lastPixels(page)).lastHash).not.toBe(initial.lastHash);
    const rotated = await lastPixels(page);
    await page.mouse.wheel(0, -160);
    await expect.poll(async () => (await lastPixels(page)).lastHash).not.toBe(rotated.lastHash);
    const zoomed = await lastPixels(page);
    await page.mouse.down({ button: "right" });
    await page.mouse.move(box.x + box.width * 0.68, box.y + box.height * 0.66, { steps: 8 });
    await page.mouse.up({ button: "right" });
    await expect.poll(async () => (await lastPixels(page)).lastHash).not.toBe(zoomed.lastHash);
    await screenshot(page, result, "white-mesh");
    const file = await download(page, dialog.getByRole("link", { name: "下载模型", exact: true }),
      state.bytes.get(id), `${label(viewport)}-white.glb`);
    await closeViewer(page);
    return { initial, download: file, cover: state.coverWrites.find((upload) => upload.id === id) };
  });
  await check("GLB single selection, UV option, and mode drafts survive reload", async () => {
    await selectGenerator(page);
    await mode.selectOption("mesh_to_texture");
    await expect(quality).toHaveCount(0);
    await expect(format.locator('option[value="stl"]')).toHaveCount(0);
    const uv = page.getByLabel("复用已有 UV");
    await expect(uv).not.toBeChecked();
    await uv.check();
    await page.getByRole("button", { name: "从资产库选择白模 GLB" }).click();
    const picker = page.getByRole("dialog");
    const chosenId = state.submissions[0].assetId;
    await picker.getByPlaceholder("搜索名称、文件名或资产 ID").fill(chosenId);
    await picker.getByRole("button", { name: /^选择白模 GLB：/ }).click();
    await picker.getByRole("button", { name: "确认选择", exact: true }).click();
    await expect.poll(() => savedConfig(state).local_asset_ids.mesh_to_texture).toEqual([chosenId]);
    await resolution.selectOption("8K");
    await expect.poll(() => savedConfig(state).texture_resolution).toBe("8K");
    await page.reload({ waitUntil: "networkidle" });
    await selectGenerator(page);
    await expect(mode).toHaveValue("mesh_to_texture");
    await expect(uv).toBeChecked();
    await expect(resolution).toHaveValue("8K");
    await expect(page.getByText("QA-model.glb", { exact: true }).first()).toBeVisible();
    await assertWidth(page);
    await screenshot(page, result, "transfer-config");
    await submit(page, state);
    assert.equal(state.submissions.at(-1).config.task_mode, "mesh_to_texture");
    assert.deepEqual(state.submissions.at(-1).config.local_asset_ids.mesh_to_texture, [chosenId]);
    return { submissions: state.submissions };
  });
}

async function workflow(page, state, viewport, check, result) {
  await selectGenerator(page);
  await check("Six roles, five qualities, two textures, six formats; no irrelevant controls", async () => {
    assert.deepEqual(await values(page.getByLabel("几何质量", { exact: true })), QUALITIES);
    assert.deepEqual(await values(page.getByLabel("纹理分辨率", { exact: true })), ["4K", "8K"]);
    assert.deepEqual(await values(page.getByLabel("3D 输出格式", { exact: true })), FORMATS);
    const references = page.locator("[data-model3d-reference-key]");
    await expect(references).toHaveCount(6);
    for (let i = 0; i < 6; i += 1) {
      await expect(references.nth(i).getByRole("combobox")).toHaveValue(ROLES[i]);
      assert.deepEqual((await values(references.nth(i).getByRole("combobox"))).filter(Boolean), ROLES);
    }
    assert.equal(await page.getByRole("textbox", { name: /提示词/ }).count(), 0);
    await assertWidth(page);
    await reachable(page.getByLabel("3D 输出格式", { exact: true }), viewport);
    await screenshot(page, result, "configuration");
  });
  await check("Role validation and ordering preserve stable image bindings", async () => {
    const refs = page.locator("[data-model3d-reference-key]");
    await refs.nth(1).getByRole("combobox").selectOption("front_view");
    await expect(page.getByText("每种视角最多使用一张图片。", { exact: false }).first()).toBeVisible();
    assert.equal(state.submissions.length, 0);
    await refs.nth(1).getByRole("combobox").selectOption("back_view");
    await refs.nth(0).getByRole("combobox").selectOption("");
    await expect(page.getByText("多图生成需要为每张图片明确选择视角。", { exact: false }).first()).toBeVisible();
    await refs.nth(0).getByRole("combobox").selectOption("front_view");
    const beforeRoles = structuredClone(savedConfig(state).reference_image_roles);
    await page.getByRole("button", { name: "后移参考图片1", exact: true }).click();
    await expect.poll(() => savedConfig(state).local_asset_ids.reference_images[0]).toBe(state.referenceIds[1]);
    assert.deepEqual(savedConfig(state).reference_image_roles, beforeRoles);
    await refs.nth(0).getByRole("combobox").selectOption("left_view");
    await expect(page.getByText("每种视角最多使用一张图片。", { exact: false }).first()).toBeVisible();
    await refs.nth(0).getByRole("combobox").selectOption("back_view");
    await expect.poll(() => savedConfig(state).reference_image_roles[`local:${state.referenceIds[1]}`]).toBe("back_view");
  });
  await check("All generation formats submit saved configuration to mock only", async () => {
    for (let i = 0; i < FORMATS.length; i += 1) {
      await selectGenerator(page);
      await page.getByLabel("几何质量", { exact: true }).selectOption(QUALITIES[i % QUALITIES.length]);
      await page.getByLabel("纹理分辨率", { exact: true }).selectOption(i % 2 ? "8K" : "4K");
      await page.getByLabel("3D 输出格式", { exact: true }).selectOption(FORMATS[i]);
      await expect.poll(() => savedConfig(state).file_format).toBe(FORMATS[i]);
      await expect.poll(() => savedConfig(state).geometry_quality).toBe(QUALITIES[i % QUALITIES.length]);
      await submit(page, state);
      assert.equal(state.submissions.at(-1).config.file_format, FORMATS[i]);
      await closePanels(page);
      await expect(page.locator(`[data-model3d-preview="${state.submissions.at(-1).assetId}"]`)).toBeVisible();
      if (FORMATS[i] !== "glb") {
        const last = state.submissions.at(-1);
        const preview = page.locator(`[data-model3d-preview="${last.assetId}"]`);
        await expect(preview).toContainText("此格式暂不支持预览");
        await download(page, preview.getByRole("link", { name: "下载模型" }), state.bytes.get(last.assetId),
          `${label(viewport)}-${FORMATS[i]}.${FORMATS[i]}`);
      }
    }
    assert.equal(state.submissions.length, 6, "No extra GLB generation for other formats");
    return { submissions: state.submissions };
  });
  await check("Autosave and reload restore configuration without running", async () => {
    const config = structuredClone(savedConfig(state));
    const before = state.reads;
    await page.reload({ waitUntil: "networkidle" });
    await selectGenerator(page);
    assert(state.reads > before);
    await expect(page.getByLabel("3D 输出格式", { exact: true })).toHaveValue(config.file_format);
    await expect(page.getByLabel("几何质量", { exact: true })).toHaveValue(config.geometry_quality);
    assert.deepEqual(savedConfig(state), config);
    assert.equal(state.submissions.length, 6);
  });
  await check("History switches between GLB and the latest result without mutating either run", async () => {
    const panel = page.getByTestId("aigc-inspector");
    await page.getByRole("button", { name: "查看运行", exact: true }).click();
    const initial = state.submissions[0];
    const latest = state.submissions.at(-1);
    const select = panel.getByLabel("运行历史");
    await select.selectOption(initial.runId);
    await expect(panel.getByText("Run #1", { exact: true })).toBeVisible();
    await panel.getByRole("tab", { name: "结果" }).click();
    await expect(panel.locator(`[data-model3d-preview="${initial.assetId}"]`)).toBeVisible();
    await panel.getByRole("tab", { name: "运行" }).click();
    await select.selectOption(latest.runId);
    await panel.getByRole("tab", { name: "结果" }).click();
    await expect(panel.locator(`[data-model3d-preview="${latest.assetId}"]`)).toBeVisible();
    assert.equal(state.submissions.length, 6);
  });
  await check("Asset picker keeps selections across pages and saves an over-limit draft", async () => {
    await selectGenerator(page);
    await page.getByRole("button", { name: "从资产库选择参考图片" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: /seed3d-library-0/ }).click();
    await dialog.getByRole("button", { name: "下一页" }).click();
    await dialog.getByRole("button", { name: /seed3d-library-24/ }).click();
    await expect(dialog.getByText("已选择 2 张图片")).toBeVisible();
    await dialog.getByRole("button", { name: "确认选择" }).click();
    await expect.poll(() => savedConfig(state).local_asset_ids.reference_images.slice(-2)).toEqual(
      ["seed3d-library-0", "seed3d-library-24"]
    );
    await expect(page.getByText(/参考图片最多 6 张/).first()).toBeVisible();
    assert.equal(state.submissions.length, 6);
  });
}

async function viewer(page, state, viewport, check, result, load) {
  await check("Actual WebGL pixels, orbit, zoom, pan, reset; canvas camera isolated", async () => {
    await openViewer(page);
    const initial = await rendered(page);
    const beforeCanvas = await page.locator(".react-flow__viewport").getAttribute("style");
    assert(initial.uniqueColors > 16 && initial.draws > 0);
    const canvas = page.getByRole("dialog").locator("canvas");
    const box = await canvas.boundingBox();
    assert(box);
    await page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.5);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.65, box.y + box.height * 0.62, { steps: 12 });
    await page.mouse.up();
    await expect.poll(async () => (await lastPixels(page)).lastHash).not.toBe(initial.lastHash);
    const rotated = await lastPixels(page);
    await screenshot(page, result, "rotated");
    await page.mouse.wheel(0, -160);
    await expect.poll(async () => (await lastPixels(page)).lastHash).not.toBe(rotated.lastHash);
    const zoomed = await lastPixels(page);
    await page.mouse.down({ button: "right" });
    await page.mouse.move(box.x + box.width * 0.7, box.y + box.height * 0.65, { steps: 8 });
    await page.mouse.up({ button: "right" });
    await expect.poll(async () => (await lastPixels(page)).lastHash).not.toBe(zoomed.lastHash);
    const reset = page.getByRole("button", { name: "重置视角", exact: true });
    await reachable(reset, viewport);
    await reset.click();
    await expect.poll(async () => (await lastPixels(page)).lastHash).toBe(initial.lastHash);
    assert.equal(await page.locator(".react-flow__viewport").getAttribute("style"), beforeCanvas);
    const draws = (await lastPixels(page)).draws;
    await observationWindow(page, 400);
    assert.equal((await lastPixels(page)).draws, draws, "Idle viewer must stop drawing");
    await download(page, page.getByRole("dialog").getByRole("link", { name: "下载模型", exact: true }),
      buildGlb(), `${label(viewport)}-viewer.glb`);
    await closeViewer(page);
    return { initial, rotated, zoomed };
  });
  await check("Ten open/close cycles leave zero active native WebGL contexts", async () => {
    const cycles = [];
    for (let i = 0; i < 10; i += 1) {
      await openViewer(page);
      await rendered(page);
      await closeViewer(page, i % 2 === 0);
      const gpu = await snapshot(page);
      assert.equal(gpu.activeContexts, 0);
      assert(gpu.maxActive <= 1);
      cycles.push({ cycle: i + 1, activeContexts: gpu.activeContexts, created: gpu.createdContexts });
    }
    return cycles;
  });
  await check("Fresh-page first-open latency samples and fixture/platform recorded", async () => {
    result.firstOpenSamples = [];
    for (let i = 0; i < 4; i += 1) {
      await load();
      const start = await page.evaluate(() => performance.now());
      await openViewer(page);
      const pixels = await rendered(page);
      result.firstOpenSamples.push(pixels.firstPixelsAt - start);
      await closeViewer(page);
    }
    return { samplesMs: result.firstOpenSamples, fixture: inspectGlb(buildGlb()), platform: report.platform };
  });
  await check("Preview surface opens with double-click and keyboard Enter", async () => {
    const group = page.locator(`.react-flow__node[data-id="${OUTPUT}"]`)
      .getByRole("group", { name: "3D 模型预览", exact: true });
    if (viewport.width > 500) {
      await group.dblclick();
      await expect(page.getByRole("dialog")).toBeVisible();
      await rendered(page);
      await closeViewer(page);
    }
    await closePanels(page);
    await group.focus();
    await page.keyboard.press("Enter");
    await rendered(page);
    await closeViewer(page);
  });
  assert.equal(state.submissions.length, 0);
}

async function values(select) { return select.locator("option").evaluateAll((options) => options.map((option) => option.value)); }
async function snapshot(page) { return page.evaluate(() => window.__seed3dQA.snapshot()); }
async function lastPixels(page) {
  const gpu = await snapshot(page);
  return gpu.contexts.filter((entry) => !entry.lost && entry.firstPixelsAt !== null).at(-1) ?? {};
}
async function rendered(page, minSceneColors = 17) {
  await expect.poll(async () => (await lastPixels(page)).uniqueColors ?? 0, { timeout: 30000 }).toBeGreaterThanOrEqual(minSceneColors);
  await expect(page.getByRole("button", { name: "重置视角", exact: true })).toBeEnabled();
  // Wait for cover capture's restore render and subsequent frame to complete.
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  return lastPixels(page);
}
async function closePanels(page) {
  for (const name of ["关闭详情栏", "关闭配置窗口", "关闭模型配置", "隐藏节点库", "关闭节点面板"]) {
    const button = page.getByRole("button", { name, exact: true });
    if (await button.isVisible()) await button.click();
  }
}
async function selectGenerator(page) {
  await closePanels(page);
  const node = page.locator(`.react-flow__node[data-id="${GENERATOR}"]`);
  await node.click({ position: { x: 20, y: 20 } });
  const mode = page.getByLabel("任务模式", { exact: true });
  if (!(await mode.isVisible())) await node.dblclick({ position: { x: 40, y: 35 } });
  await expect(mode).toBeVisible();
}
async function openViewer(page, wait = true) {
  await closePanels(page);
  await page.getByRole("button", { name: "查看 3D 模型", exact: true }).first().click();
  await expect(page.getByRole("dialog")).toBeVisible();
  if (wait) await rendered(page);
}
async function closeViewer(page, escape = false) {
  if (escape) await page.keyboard.press("Escape");
  else await page.getByRole("button", { name: "关闭预览", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect.poll(async () => (await snapshot(page)).activeContexts, { timeout: 15000 }).toBe(0);
}
async function submit(page, state) {
  const before = state.submissions.length;
  state.expectedRun = true;
  const generate = page.getByRole("button", { name: /^生成$/ });
  const run = page.getByRole("button", { name: "从此节点运行", exact: true });
  await (await generate.isVisible() ? generate : run).click();
  await expect.poll(() => state.submissions.length).toBe(before + 1);
  assert.equal(state.expectedRun, false);
}
async function download(page, link, expected, filename) {
  const event = page.waitForEvent("download");
  event.catch(() => {});
  await link.click();
  const file = await event;
  assert.equal(await file.failure(), null);
  const destination = path.join(output, filename);
  await file.saveAs(destination);
  assert.deepEqual(await readFile(destination), expected, "Download byte fidelity");
  assert.equal(path.extname(file.suggestedFilename()), path.extname(filename), "Actual extension preserved");
  return { path: destination, sha256: sha256(expected), name: file.suggestedFilename() };
}
async function assertWidth(page) {
  const geometry = await page.evaluate(() => ({
    width: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth
  }));
  assert(geometry.scrollWidth <= geometry.width + 1, JSON.stringify(geometry));
}
async function reachable(locator, viewport) {
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  assert(box && box.x >= -1 && box.y >= -1 &&
    box.x + box.width <= viewport.width + 1 && box.y + box.height <= viewport.height + 1);
  assert(await locator.evaluate((element) => {
    const box = element.getBoundingClientRect();
    return element.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  }), "Control occluded");
}
async function observationWindow(page, milliseconds = 800) {
  // A bounded observation window is needed to prove absence of lazy requests/RAF.
  await page.evaluate((ms) => new Promise((resolve) => setTimeout(resolve, ms)), milliseconds);
}
async function screenshot(page, result, suffix) {
  const filename = path.join(output, `${result.viewport}-${result.scenario}-${suffix}.png`);
  await page.screenshot({ path: filename, fullPage: true });
  (result.screenshots ??= []).push(filename);
}
