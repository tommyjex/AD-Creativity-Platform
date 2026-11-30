import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { chromium, expect } from "@playwright/test";
import {
  MODEL_ID, IMAGE_IDS, VIDEO_ID, SRT, families, makeFixture, mockSuccess, mediaAsset, makePng
} from "./model-configuration-acceptance-fixture.mjs";

const args = new Set(process.argv.slice(2));
const routePath = "/workspace/aigc/acceptance/model-configuration";
const frontend = localOrigin(process.env.FRONTEND_BASE_URL ?? "https://localhost:3000");
const backend = localOrigin(process.env.BACKEND_BASE_URL ?? "http://127.0.0.1:8000");
const output = path.resolve(process.env.PLAYWRIGHT_ARTIFACTS_PATH ?? "/tmp/model-node-browser");
const viewports = [{ width: 1440, height: 900 }, { width: 834, height: 1112 }, { width: 390, height: 844 }];
const subset = [...args].find((arg) => arg.startsWith("--viewport="))?.split("=")[1];
const videoBytes = await readFile(path.join(import.meta.dirname, "../public/acceptance/aigc-video-fullscreen.mp4"));
const scope = "Real editor UI; mock auth/save/run/assets only. No provider, backend or database traffic.";
const exclusions = [
  "Provider quality, SDK serialization, actual execution/cache semantics and backend atomicity",
  "MySQL: not contacted; repository acceptance belongs to SQLite-backed backend tests",
  "Production 404 requires --production-origin=<running local production server>",
  "Mock output creation is a fixture, not proof of backend materialization"
];
const flowChecks = [
  "Click opens one floating config, no automatic inspector",
  "Applicable prompt/material/parameter controls and portals",
  "Latest draft flushed before scoped Run POST",
  "Success rendered as managed output node and correct edge",
  "Rerun keeps managed ID/layout/name and existing downstream",
  "Reload restores saved input/output graph",
  "Media contain/native controls or subtitle preview/download",
  "No overflow, unexpected traffic or console errors"
];
const interactionChecks = [
  "Prompt portal Escape precedence and keyboard protection",
  "Native selects, form scroll and asset Dialog stay owned",
  "Asset ordering, removal and controlled upload",
  "Outside click, self click and model switch retain drafts",
  "Add-only and drag threshold do not open config",
  "Zoom/pan, edge avoidance, offscreen close and mobile footer",
  "Details routes to same config; non-model and edge outside actions",
  "No overflow, unexpected traffic or console errors"
];

if (args.has("--help")) {
  console.log(`Task6.1/6.2 controlled browser acceptance
  node scripts/verify-aigc-model-configuration.mjs --prepare
  node scripts/verify-aigc-model-configuration.mjs --run --implementation-ready
  Optional: --viewport=390x844, --production-origin=https://localhost:3001
  --independent runs isolated interaction groups, permissions and preloaded mock media only.
  --pending-from=<report.json> retries only independent objectives not previously observed PASS.
  --retry-from=<report.json> carries passing scenarios and reruns only failed full-chain scenarios.
  FRONTEND_BASE_URL defaults to https://localhost:3000.
  Artifacts: ${output}; detailed reports and traces contain controlled fixture data only.
  Preparation performs no browser acceptance. Final execution must follow integration notice.
  No real-api mode, cookies, credentials, migrations or live providers are supported.`);
} else if (args.has("--run")) {
  assert(args.has("--implementation-ready"), "WAIT: integration notice required before browser acceptance");
  await run();
} else {
  await prepare();
}

function localOrigin(value) {
  const url = new URL(value);
  assert(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname), "Only loopback origins allowed");
  assert(["http:", "https:"].includes(url.protocol));
  assert(!url.username && !url.password);
  return url.origin;
}
function label(viewport) { return `${viewport.width}x${viewport.height}`; }
function safeError(error) { return String(error.message ?? error).slice(0, 5000); }
async function reportFile(name, report) {
  await mkdir(output, { recursive: true });
  await writeFile(path.join(output, name), JSON.stringify(report, null, 2));
}
function stateFor(fixture, role = "admin") {
  return {
    ...fixture, latest: structuredClone(fixture.entity), role, browserOrigin: frontend,
    assets: new Map([...IMAGE_IDS.map((id) => [id, mediaAsset(id)]), [VIDEO_ID, mediaAsset(VIDEO_ID, "video")]]),
    bytes: new Map([...IMAGE_IDS.map((id) => [id, makePng(false)]), [VIDEO_ID, videoBytes]]),
    runs: new Map(), submissions: [], saves: [], events: [], blocked: [], handlerErrors: [],
    reads: 0, armed: null, uploadArmed: false, downloads: [], proxyErrors: []
  };
}
function allowedPage(pathname) {
  return pathname === routePath || pathname.startsWith("/_next/") ||
    pathname.startsWith("/images/navigation-") || pathname === "/favicon.ico";
}
async function installGuard(context, state) {
  const origins = new Set([frontend, backend, state.browserOrigin]);
  await context.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const pathname = url.pathname;
    const json = (body, status = 200) => route.fulfill({
      status, contentType: "application/json", body: JSON.stringify(body)
    });
    const block = (reason) => {
      state.blocked.push({ method, origin: url.origin, path: pathname, reason });
      return json({ code: "controlled_acceptance_blocked" }, 409);
    };
    try {
      if (!origins.has(url.origin)) return block("External/provider origin");
      if (method === "GET" && pathname === "/api/auth/setup-status") return json({ initialized: true });
      if (method === "GET" && pathname === "/api/auth/me") return json({
        id: "controlled-user", username: "acceptance", display_name: "Controlled acceptance",
        role: state.role, status: "active", must_change_password: false,
        created_at: "2026-11-23T00:00:00Z", updated_at: "2026-11-23T00:00:00Z", last_login_at: null
      });
      const entityPath = `/api/aigc/${state.mode === "template" ? "templates" : "pipelines"}/${state.latest.id}`;
      if (pathname === entityPath && method === "GET") {
        state.reads += 1;
        return json(state.latest);
      }
      if (pathname === entityPath && method === "PUT" && state.role !== "viewer") {
        const body = request.postDataJSON();
        if (body.expected_revision !== state.latest.revision) {
          return json({ detail: { code: "invalid_state",
            message: `AIGC ${state.mode === "template" ? "template" : "pipeline"} revision conflict` } }, 409);
        }
        assert(body.name.startsWith("[Model configuration acceptance]"));
        state.latest = {
          ...state.latest, name: body.name, description: body.description,
          definition: structuredClone(body.definition), revision: state.latest.revision + 1
        };
        state.saves.push({ revision: state.latest.revision, definition: structuredClone(body.definition) });
        state.events.push({ kind: "save", revision: state.latest.revision });
        return json(state.latest);
      }
      if (state.mode === "pipeline" && pathname === `${entityPath}/runs`) {
        if (method === "GET") return json({
          items: [...state.runs.values()].map((item) => item.run).reverse(),
          page: 1, page_size: 100, total: state.runs.size
        });
        if (method === "POST" && state.armed && state.role !== "viewer") {
          const body = request.postDataJSON();
          assert.equal(body.mode, "from_node");
          assert.equal(body.start_node_id, MODEL_ID);
          if (body.expected_revision !== state.latest.revision) {
            return json({ detail: { code: "invalid_state", message: "AIGC pipeline revision conflict" } }, 409);
          }
          const submitted = structuredClone(state.latest.definition);
          const source = submitted.nodes.find((item) => item.id === MODEL_ID);
          if (state.armed.prompt !== undefined) assert.equal(source.config.local_prompt, state.armed.prompt,
            "Submission must include latest prompt, including edits inside 800ms debounce");
          if (state.armed.assets) assert.deepEqual(source.config.local_asset_ids, state.armed.assets);
          const success = mockSuccess(state.latest, state.family, state.runs.size + 1);
          state.assets.set(success.asset.id, success.asset);
          state.bytes.set(success.asset.id, state.family.output === "image" ? makePng(false) :
            state.family.output === "subtitle" ? Buffer.from(SRT) : videoBytes);
          state.runs.set(success.detail.run.id, success.detail);
          state.submissions.push({ request: body, definition: submitted,
            runId: success.detail.run.id, output: success.output, transport: "in-memory, never forwarded" });
          state.events.push({ kind: "run", revision: body.expected_revision });
          state.armed = null;
          return json(success.detail, 201);
        }
      }
      const detail = [...state.runs.values()].find((item) => pathname === `/api/aigc/runs/${item.run.id}`);
      if (detail && method === "GET") return json(detail);
      const assetId = pathname.match(/^\/api\/assets\/([^/]+)(?:\/content)?$/)?.[1];
      if (method === "GET" && assetId && state.assets.has(assetId)) {
        if (!pathname.endsWith("/content")) return json(state.assets.get(assetId));
        return fulfillMedia(route, state, assetId, request.headers().range);
      }
      if (method === "GET" && ["/api/assets", "/api/tools/assets"].includes(pathname)) {
        return json([...state.assets.values()]);
      }
      if (method === "POST" && pathname === "/api/aigc/assets/images" && state.uploadArmed && state.role !== "viewer") {
        const id = "controlled-upload-image";
        const bytes = request.postDataBuffer();
        assert.deepEqual(bytes, makePng(false));
        const asset = mediaAsset(id);
        asset.metadata.name = "controlled-upload.png";
        state.assets.set(id, asset); state.bytes.set(id, bytes); state.uploadArmed = false;
        state.events.push({ kind: "upload", assetId: id });
        return json(asset, 201);
      }
      if (pathname.startsWith("/api/")) return block("Unknown business/auth/write API");
      if (url.origin === state.browserOrigin && ["GET", "HEAD"].includes(method) && allowedPage(pathname)) {
        return route.continue();
      }
      return block("Non-allowlisted document/resource");
    } catch (error) {
      state.handlerErrors.push(safeError(error));
      return json({ code: "controlled_handler_error" }, 409);
    }
  });
}
function mediaResponse(state, id, range) {
  const bytes = state.bytes.get(id);
  const headers = { "content-type": state.assets.get(id).mime_type, "accept-ranges": "bytes" };
  if (range) {
    const match = /^bytes=(\d+)-(\d*)$/.exec(range);
    assert(match, "Only simple media byte ranges supported");
    const start = Number(match[1]);
    const end = Math.min(match[2] ? Number(match[2]) : bytes.length - 1, bytes.length - 1);
    headers["content-range"] = `bytes ${start}-${end}/${bytes.length}`;
    return { status: 206, headers, body: bytes.subarray(start, end + 1) };
  }
  return { status: 200, headers, body: bytes };
}
function fulfillMedia(route, state, id, range) {
  return route.fulfill(mediaResponse(state, id, range));
}

// Native downloads can bypass Playwright routing. The proxy blocks business
// requests again and only forwards this entry page and Next static/HMR resources.
async function startProxy(state) {
  const sockets = new Set();
  const recordSocketError = (error) => state.proxyErrors.push(safeError(error));
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    const id = url.pathname.match(/^\/api\/assets\/([^/]+)\/content$/)?.[1];
    if (request.method === "GET" && id && state.bytes.has(id)) {
      const media = mediaResponse(state, id, request.headers.range);
      if (url.searchParams.get("download") === "1") {
        media.headers["content-disposition"] = `attachment; filename="${state.assets.get(id).metadata.name}"`;
        state.downloads.push(id);
      }
      response.writeHead(media.status, media.headers); response.end(media.body); return;
    }
    if (!["GET", "HEAD"].includes(request.method) || !allowedPage(url.pathname)) {
      state.blocked.push({ method: request.method, path: url.pathname, reason: "Proxy fail-closed" });
      response.writeHead(409); response.end(); return;
    }
    const target = new URL(url.pathname + url.search, frontend);
    const transport = target.protocol === "https:" ? https : http;
    const headers = { ...request.headers, host: target.host };
    delete headers.cookie; delete headers.authorization;
    const upstream = transport.request(target, { method: request.method, headers, rejectUnauthorized: false }, (source) => {
      response.writeHead(source.statusCode, source.headers); source.pipe(response);
    });
    upstream.on("error", () => { response.writeHead(502); response.end(); });
    upstream.end();
  });
  server.on("upgrade", (request, socket, head) => {
    const target = new URL(request.url, frontend);
    if (!target.pathname.startsWith("/_next/")) { socket.destroy(); return; }
    const transport = target.protocol === "https:" ? https : http;
    const upstream = transport.request(target, {
      headers: { ...request.headers, host: target.host }, rejectUnauthorized: false
    });
    upstream.on("upgrade", (source, remote, remoteHead) => {
      sockets.add(remote);
      remote.on("error", recordSocketError);
      remote.on("close", () => sockets.delete(remote));
      socket.write(`HTTP/1.1 ${source.statusCode} ${source.statusMessage}\r\n` +
        source.rawHeaders.reduce((text, value, index, values) =>
          index % 2 === 0 ? `${text}${value}: ${values[index + 1]}\r\n` : text, "") + "\r\n");
      if (head.length) remote.write(head);
      if (remoteHead.length) socket.write(remoteHead);
      socket.pipe(remote).pipe(socket);
    });
    upstream.on("error", () => socket.destroy()); upstream.end();
  });
  server.on("connection", (socket) => {
    socket.on("error", recordSocketError);
    sockets.add(socket); socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject); server.listen(0, "127.0.0.1", resolve);
  });
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => { server.close(resolve); for (const socket of sockets) socket.destroy(); })
  };
}

async function prepare() {
  const fixture = makeFixture("llm", "downstream");
  const state = stateFor(fixture);
  let handler;
  await installGuard({ route: async (_pattern, callback) => { handler = callback; } }, state);
  const exercise = async (pathname, method = "GET", body = {}, origin = frontend) => {
    let outcome;
    await handler({
      request: () => ({ url: () => origin + pathname, method: () => method,
        postDataJSON: () => body, headers: () => ({}) }),
      fulfill: async (value) => { outcome = value; },
      continue: async () => { throw new Error("Self-test must never forward requests"); }
    });
    return outcome;
  };
  for (const [pathname, method, origin] of [
    ["/api/generate", "POST", frontend], ["/api/auth/login", "POST", backend],
    ["/api/aigc/pipelines/user-canvas", "GET", backend],
    ["/api/v3/videos/generations", "POST", "https://provider.invalid"],
    [`/api/aigc/pipelines/${state.latest.id}/runs`, "POST", frontend]
  ]) assert.equal((await exercise(pathname, method, {}, origin)).status, 409);
  const entityPath = `/api/aigc/pipelines/${state.latest.id}`;
  const definition = structuredClone(state.latest.definition);
  definition.nodes[0].config.local_prompt = "Latest guarded prompt";
  assert.equal((await exercise(entityPath, "PUT", {
    name: state.latest.name, description: state.latest.description, expected_revision: 1, definition
  })).status, 200);
  state.armed = { prompt: "Latest guarded prompt" };
  assert.equal((await exercise(`${entityPath}/runs`, "POST", {
    mode: "from_node", start_node_id: MODEL_ID, expected_revision: 2
  })).status, 201);
  const materialized = structuredClone(state.latest);
  const saveCount = state.saves.length;
  const staleSave = await exercise(entityPath, "PUT", {
    name: state.latest.name, description: state.latest.description, expected_revision: 2, definition
  });
  assert.equal(staleSave.status, 409);
  assert.equal(JSON.parse(staleSave.body).detail.code, "invalid_state");
  assert.deepEqual(state.latest, materialized, "Rejected stale PUT must not delete materialized output");
  assert.equal(state.saves.length, saveCount);
  assert.equal(state.handlerErrors.length, 0, "Expected revision conflicts are not harness errors");
  const first = state.submissions[0].output;
  const success = mockSuccess(state.latest, state.family, 2);
  assert.equal(success.output.id, first.id);
  assert.deepEqual(success.output.position, first.position);
  assert(state.latest.definition.edges.some((item) => item.id === "existing-manual-edge"));
  assert.equal(state.handlerErrors.length, 0);
  for (const family of families) {
    const item = makeFixture(family.type);
    const result = mockSuccess(item.entity, family, 1);
    assert.equal(result.output.type, family.output);
    assert.equal(result.detail.run.definition_snapshot.nodes.length, 2, "Do not mutate Run snapshot");
  }
  const source = await readFile(path.join(import.meta.dirname,
    "../app/workspace/aigc/acceptance/model-configuration/page.tsx"), "utf8");
  assert(source.includes('process.env.NODE_ENV === "production") notFound()'));
  const report = {
    status: "PREPARED_NOT_RUN", scope, toolSelfTests: "Observed fixture/guard self-tests only, not product acceptance",
    failClosedCases: state.blocked, handlerErrors: state.handlerErrors,
    fixtureFamilies: families.map((item) => item.type), viewports,
    plannedChecks: { flow: flowChecks, interactions: interactionChecks,
      permissions: ["Viewer read-only", "Template editable but non-executable", "Historical wired input"] },
    productionGuard: "Source checked only; runtime 404 NOT_RUN", exclusions,
    finalCommand: "PATH=/opt/homebrew/opt/node@22/bin:$PATH node scripts/verify-aigc-model-configuration.mjs --run --implementation-ready",
    acceptance: "NOT_RUN; waiting for explicit integration notice"
  };
  await reportFile("preparation.json", report);
  console.log(JSON.stringify(report, null, 2));
}

function floating(page) { return page.getByTestId("aigc-model-config-floating"); }
function canvasNode(page, id = MODEL_ID) { return page.locator(`.react-flow__node[data-id="${id}"]`); }
async function fitCanvas(page) {
  await page.locator(".react-flow__controls-fitview").click();
  await page.waitForFunction(() => {
    const value = document.querySelector(".react-flow__viewport")?.getAttribute("style");
    window.__modelConfigFit = window.__modelConfigFit?.value === value
      ? { value, count: window.__modelConfigFit.count + 1 } : { value, count: 0 };
    return window.__modelConfigFit.count >= 12;
  }, undefined, { polling: "raf", timeout: 5000 });
}
async function closeInspector(page) {
  const button = page.getByRole("button", { name: "关闭详情栏", exact: true });
  if (await button.isVisible()) await button.click();
}
async function openModel(page, id = MODEL_ID) {
  await closeInspector(page);
  if (await floating(page).count() &&
      await floating(page).getAttribute("data-model-config-owner") === id) {
    await expect(floating(page)).toBeVisible();
    return;
  }
  const title = canvasNode(page, id).getByTestId("aigc-node-title");
  // A mobile bottom panel can cover another node. Dismiss through the actual
  // keyboard action before clicking that node, rather than forcing a click.
  if (await floating(page).count() && await title.evaluate((element) => {
    const box = element.getBoundingClientRect();
    return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
      ?.closest("[data-testid='aigc-model-config-floating']") !== null;
  })) await page.keyboard.press("Escape");
  await title.click();
  await expect(floating(page)).toBeVisible();
  await expect(floating(page)).toHaveCount(1);
  await expect(floating(page)).toHaveAttribute("data-model-config-owner", id);
}
async function reachable(locator, viewport) {
  await expect(locator).toBeVisible();
  await locator.scrollIntoViewIfNeeded();
  const bounds = await locator.boundingBox();
  assert(bounds && bounds.x >= -1 && bounds.y >= -1 &&
    bounds.x + bounds.width <= viewport.width + 1 && bounds.y + bounds.height <= viewport.height + 1,
  "Control must be inside viewport");
  assert(await locator.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    return hit === element || element.contains(hit);
  }), "Control must not be covered");
}
async function outsidePoint(page) {
  return page.locator(".react-flow__pane").evaluate((pane) => {
    const box = pane.getBoundingClientRect();
    for (let row = 1; row < 20; row += 1) for (let col = 1; col < 20; col += 1) {
      const x = box.left + box.width * col / 20, y = box.top + box.height * row / 20;
      if (document.elementFromPoint(x, y) === pane) return { x, y };
    }
    throw new Error("No reachable canvas blank point");
  });
}
async function clickOutside(page) {
  const point = await outsidePoint(page);
  await page.mouse.click(point.x, point.y);
  await expect(floating(page)).toHaveCount(0);
}
async function chooseAsset(page, viewport, port, id) {
  const button = floating(page).getByRole("button", {
    name: port === "first_frame" ? /^从资产库选择.*首帧/ :
      port === "video" ? /^从资产库选择.*视频/ : /^从资产库选择(?:图片|参考图)/
  }).first();
  await reachable(button, viewport);
  await button.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(floating(page)).toHaveCount(1);
  const search = dialog.getByRole("textbox", { name: /^搜索资产库/ });
  await search.fill(id);
  const choice = dialog.getByRole("button", { name: new RegExp(`^选择.*${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`) }).first();
  await reachable(choice, viewport); await choice.click();
  await expect(floating(page)).toHaveCount(1);
  await reachable(dialog.getByRole("button", { name: "确认选择", exact: true }), viewport);
  await dialog.getByRole("button", { name: "确认选择", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(floating(page)).toBeVisible();
}
async function submit(page, state, expected) {
  state.armed = expected;
  const count = state.submissions.length;
  const response = page.waitForResponse((item) =>
    item.request().method() === "POST" && new URL(item.url()).pathname.endsWith(`/${state.latest.id}/runs`));
  response.catch(() => {});
  await floating(page).getByRole("button", { name: "生成", exact: true }).click();
  assert((await response).ok(), "Controlled Run POST must succeed");
  await expect.poll(() => state.submissions.length).toBe(count + 1);
  assert(state.events.slice(0, -1).some((event) => event.kind === "save"),
    "Saved definition must exist before Run");
  const captured = state.submissions.at(-1);
  assert(!state.runs.get(captured.runId).nodes.some((item) => item.node_id === "unrelated-model"));
  return captured;
}
async function geometry(page, viewport) {
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1),
    "No horizontal document overflow");
  const panel = floating(page);
  if (await panel.count()) {
    const evidence = await panel.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    });
    assert(evidence.x >= 0 && evidence.y >= 0 &&
      evidence.x + evidence.width <= viewport.width + 1 &&
      evidence.y + evidence.height <= viewport.height + 1, "Floating config stays visible");
    await reachable(panel.getByRole("button", { name: "生成", exact: true }), viewport);
    return evidence;
  }
}
async function mediaCheck(page, state, viewport) {
  await closeInspector(page);
  if (await floating(page).count()) await page.keyboard.press("Escape");
  const captured = state.submissions.at(-1);
  const node = canvasNode(page, captured.output.id);
  if (state.family.output === "image") {
    const image = node.locator("img").first();
    await expect(image).toBeVisible();
    await expect.poll(() => image.evaluate((element) => element.complete && element.naturalWidth > 0)).toBe(true);
    const observed = await image.evaluate((element) => ({
      objectFit: getComputedStyle(element).objectFit,
      width: element.naturalWidth, height: element.naturalHeight
    }));
    assert.equal(observed.objectFit, "contain");
    assert.equal(observed.width, 64); assert.equal(observed.height, 32);
    const bounds = await image.boundingBox();
    await page.mouse.dblclick(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.keyboard.press("Escape");
    return { ...observed, enlargedThroughDoubleClick: true };
  }
  if (state.family.output === "video") {
    const video = node.locator("video").first();
    await expect(video).toBeVisible();
    await expect.poll(() => video.evaluate((element) => element.readyState)).toBeGreaterThanOrEqual(2);
    assert.equal(await video.evaluate((element) => getComputedStyle(element).objectFit), "contain");
    assert(await video.evaluate((element) => element.controls), "Native controls retained");
    const bounds = await video.boundingBox();
    assert(bounds && bounds.x >= 0 && bounds.y >= 0 &&
      bounds.x + bounds.width <= viewport.width + 1 &&
      bounds.y + bounds.height <= viewport.height + 1, "Video must be inside viewport");
    const scale = await page.locator(".react-flow__viewport").evaluate(
      (element) => new DOMMatrix(getComputedStyle(element).transform).a
    );
    const controlPoint = { x: bounds.x + 25 * scale, y: bounds.y + bounds.height - 48 * scale };
    assert(await video.evaluate((element, point) => {
      return document.elementFromPoint(point.x, point.y) === element;
    }, controlPoint), "Drag overlay must not cover bottom native controls");
    await page.mouse.move(controlPoint.x, controlPoint.y);
    await page.mouse.click(controlPoint.x, controlPoint.y);
    await expect.poll(() => video.evaluate((element) => element.paused)).toBe(false);
    await expect.poll(() => video.evaluate((element) => element.currentTime)).toBeGreaterThan(0.1);
    await page.mouse.click(controlPoint.x, controlPoint.y);
    await expect.poll(() => video.evaluate((element) => element.paused)).toBe(true);
    return { objectFit: "contain", nativeControls: true, observedPlayPause: true };
  }
  if (state.family.output === "subtitle") {
    await expect(node).toContainText("Controlled subtitle");
    const download = node.getByRole("link", { name: /下载.*(字幕|SRT)/ }).first();
    await reachable(download, viewport);
    const pending = page.waitForEvent("download");
    pending.catch(() => {});
    await download.click();
    const file = await pending;
    assert.equal(await file.failure(), null);
    const filename = path.join(output, `${label(viewport)}-${state.family.type}.srt`);
    await file.saveAs(filename);
    assert.equal(await readFile(filename, "utf8"), SRT);
    return { preview: true, originalSrtBytes: true };
  }
  await expect(node).toContainText("Controlled text result 2");
  return { currentRunText: true };
}

async function flow(page, state, viewport, check) {
  await check(flowChecks[0], async () => {
    await expect(floating(page)).toHaveCount(0);
    await openModel(page);
    await expect(page.getByTestId("aigc-inspector")).not.toBeVisible();
    await geometry(page, viewport);
  });
  let prompt;
  await check(flowChecks[1], async () => {
    if (state.family.prompt && state.scenario !== "wired") {
      prompt = `Controlled ${state.family.type} prompt`;
      await floating(page).getByRole("textbox", { name: "提示词", exact: true }).fill(prompt);
    } else if (state.scenario === "wired") {
      await expect(floating(page).getByTestId("model-wired-prompt")).toContainText("Historical wired prompt");
      await expect(floating(page).getByRole("textbox", { name: "提示词", exact: true })).toHaveCount(0);
      prompt = "Retained local fallback";
    } else {
      await expect(floating(page).getByRole("textbox", { name: "提示词", exact: true })).toHaveCount(0);
    }
    if (state.family.assetPort && state.scenario === "wired") {
      await expect(floating(page).getByTestId(`model-wired-${state.family.assetPort}`))
        .toContainText(IMAGE_IDS[0]);
      assert.deepEqual(state.latest.definition.nodes[0].config.local_asset_ids?.image, [IMAGE_IDS[1]]);
    } else if (state.family.assetPort) {
      await chooseAsset(page, viewport, state.family.assetPort,
        state.family.assetPort === "video" ? VIDEO_ID : IMAGE_IDS[0]);
    }
    // Exercise an applicable parameter, never invent options for tool nodes.
    const select = floating(page).locator("select").first();
    if (await select.count()) {
      const values = await select.locator("option:not([disabled])").evaluateAll((items) => items.map((item) => item.value));
      assert(values.length);
      await select.selectOption(values[0]);
      await expect(floating(page)).toBeVisible();
    }
    if (state.family.type === "llm") {
      await floating(page).getByRole("textbox", { name: "System Prompt", exact: true }).fill("Controlled system prompt");
      await floating(page).getByRole("spinbutton", { name: "温度", exact: true }).fill("0.8");
    }
    if (["video_face_blur", "video_subtitle_extraction"].includes(state.family.type)) {
      await expect(floating(page).getByRole("combobox", { name: /^(模型|版本|分辨率)/ })).toHaveCount(0);
    }
  });
  let first;
  await check(flowChecks[2], async () => {
    if (state.family.prompt && state.scenario !== "wired") {
      prompt = `${prompt} immediate-flush`;
      await floating(page).getByRole("textbox", { name: "提示词", exact: true }).fill(prompt);
    } else {
      // A real applicable edit immediately before submit tests the tool flush.
      const select = floating(page).locator("select:enabled").last();
      if (await select.count()) {
        const options = await select.locator("option:not([disabled])").evaluateAll((items) => items.map((item) => item.value));
        const current = await select.inputValue();
        const next = options.find((value) => value !== current);
        if (next) await select.selectOption(next);
      }
    }
    const expectedAssets = state.family.assetPort ? {
      [state.family.assetPort]: [state.scenario === "wired" ? IMAGE_IDS[1] :
        state.family.assetPort === "video" ? VIDEO_ID : IMAGE_IDS[0]]
    } : undefined;
    first = await submit(page, state, { ...(prompt === undefined ? {} : { prompt }),
      ...(expectedAssets ? { assets: expectedAssets } : {}) });
    return { runId: first.runId, savedRevision: first.request.expected_revision, mode: first.request.mode };
  });
  await check(flowChecks[3], async () => {
    await expect(canvasNode(page, first.output.id)).toHaveCount(1);
    await expect(page.locator(`.react-flow__edge[data-id="${state.latest.id}-managed-edge"]`)).toHaveCount(1);
    assert.equal(first.output.type, state.family.output);
    assert.equal(first.output.config.generated_output_handle, state.family.output);
    assert(state.latest.definition.edges.some((item) =>
      item.sourceNodeId === MODEL_ID && item.targetNodeId === first.output.id && item.targetHandle === state.family.output));
    if (state.family.output === "text") {
      await expect(canvasNode(page, first.output.id)).toContainText("Controlled text result 1");
    } else if (state.family.output === "subtitle") {
      await expect(canvasNode(page, first.output.id)).toContainText("Controlled subtitle");
    } else {
      await expect(canvasNode(page, first.output.id).locator(state.family.output === "image" ? "img" : "video").first())
        .toBeVisible();
    }
    if (state.scenario === "downstream") await expect(page.locator('.react-flow__edge[data-id="existing-manual-edge"]')).toHaveCount(1);
    return { outputId: first.output.id, mockedServerMaterialization: true };
  });
  await check(flowChecks[4], async () => {
    await openModel(page);
    if (state.family.prompt && state.scenario !== "wired") {
      prompt += " rerun";
      await floating(page).getByRole("textbox", { name: "提示词", exact: true }).fill(prompt);
    }
    const second = await submit(page, state, { ...(prompt === undefined ? {} : { prompt }) });
    assert.equal(second.output.id, first.output.id);
    for (const key of ["position", "size"]) assert.deepEqual(second.output[key] ?? null, first.output[key] ?? null);
    // Migration serializes an absent optional name as null; both mean unnamed.
    assert.equal(second.output.custom_name ?? null, first.output.custom_name ?? null);
    assert.equal(state.latest.definition.nodes.filter((item) =>
      item.config.generated_by_model_node_id === MODEL_ID).length, 1);
    if (state.scenario === "downstream") {
      assert(state.latest.definition.edges.some((item) => item.id === "existing-manual-edge"));
      assert.equal(state.latest.definition.nodes.find((item) => item.id === "manual-output").config.generated_by_model_node_id, undefined);
    }
    return { outputId: second.output.id, runId: second.runId };
  });
  await check(flowChecks[5], async () => {
    const before = structuredClone(state.latest.definition);
    const reads = state.reads;
    await page.reload({ waitUntil: "networkidle" });
    await page.getByTestId("aigc-editor-header").waitFor();
    await expect(canvasNode(page, first.output.id)).toHaveCount(1);
    assert(state.reads > reads);
    await openModel(page);
    if (state.family.prompt && state.scenario !== "wired") {
      const field = floating(page).getByRole("textbox", { name: "提示词", exact: true });
      if (state.family.type === "image_to_image") await expect(field).toHaveText(prompt);
      else await expect(field).toHaveValue(prompt);
    }
    assert.deepEqual(state.latest.definition.edges, before.edges);
  });
  await check(flowChecks[6], () => mediaCheck(page, state, viewport));
}

async function interactions(page, state, viewport, check) {
  await openModel(page);
  const prompt = () => floating(page).getByRole("textbox", { name: "提示词", exact: true });
  await check(interactionChecks[0], async () => {
    await prompt().fill("Keyboard retained");
    await prompt().press("Backspace"); await prompt().press("Delete");
    await expect(canvasNode(page)).toHaveCount(1);
    await floating(page).getByRole("button", { name: "放大模型提示词" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await dialog.getByRole("textbox", { name: "模型提示词放大编辑器" }).fill("Portal draft");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(floating(page)).toBeVisible();
    await expect(prompt()).toHaveValue("Portal draft");
    await page.keyboard.press("Escape"); await expect(floating(page)).toHaveCount(0);
    await openModel(page); await expect(prompt()).toHaveValue("Portal draft");
  });
  await check(interactionChecks[1], async () => {
    const select = floating(page).locator("select").first();
    if (await select.count()) { await select.focus(); await select.press("ArrowDown"); await select.press("Enter"); }
    const transform = await page.locator(".react-flow__viewport").getAttribute("style");
    await prompt().hover(); await page.mouse.wheel(0, 180);
    assert.equal(await page.locator(".react-flow__viewport").getAttribute("style"), transform, "Form scroll cannot zoom canvas");
    const picker = floating(page).getByRole("button", { name: /^从资产库选择图片/ });
    await reachable(picker, viewport); await picker.click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.getByRole("dialog").getByRole("textbox", { name: /^搜索资产库/ }).fill("controlled");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(floating(page)).toBeVisible();
  });
  await check(interactionChecks[2], async () => {
    await chooseAsset(page, viewport, "image", IMAGE_IDS[0]);
    await chooseAsset(page, viewport, "image", IMAGE_IDS[1]);
    await floating(page).getByRole("button", { name: "上移图片2", exact: true }).click();
    await expect.poll(() => state.latest.definition.nodes[0].config.local_asset_ids?.image).toEqual([IMAGE_IDS[1], IMAGE_IDS[0]]);
    await floating(page).getByRole("button", { name: "移除图片1", exact: true }).click();
    assert(state.assets.has(IMAGE_IDS[1]), "Removing reference must not delete asset");
    state.uploadArmed = true;
    await floating(page).getByLabel("本地上传图片", { exact: true }).setInputFiles({
      name: "controlled-upload.png", mimeType: "image/png", buffer: makePng(false)
    });
    await expect.poll(() => state.uploadArmed).toBe(false);
    await expect.poll(() => state.latest.definition.nodes[0].config.local_asset_ids?.image)
      .toEqual([IMAGE_IDS[0], "controlled-upload-image"]);
  });
  await check(interactionChecks[3], async () => {
    await openModel(page);
    await expect(floating(page)).toBeVisible();
    await clickOutside(page); await openModel(page); await expect(prompt()).toHaveValue("Portal draft");
    // Fit both models through UI, then switch ownership without store injection.
    await page.keyboard.press("Escape");
    await fitCanvas(page);
    await openModel(page, "unrelated-model");
    await expect(floating(page).getByRole("textbox", { name: "提示词", exact: true }))
      .toHaveValue("Unrelated branch must not execute");
    await openModel(page);
    await expect(prompt()).toHaveValue("Portal draft");
  });
  await check(interactionChecks[4], async () => {
    await clickOutside(page);
    const point = await outsidePoint(page);
    await page.mouse.click(point.x, point.y, { button: "right" });
    const picker = page.getByTestId("aigc-canvas-node-picker");
    await expect(picker).toBeVisible();
    const beforeIds = await page.locator(".react-flow__node").evaluateAll(
      (elements) => elements.map((element) => element.getAttribute("data-id"))
    );
    const before = beforeIds.length;
    await picker.getByText("LLM", { exact: true }).click();
    await expect(page.locator(".react-flow__node")).toHaveCount(before + 1);
    await expect(floating(page)).toHaveCount(0);
    const addedId = await page.locator(".react-flow__node").evaluateAll(
      (elements, before) => elements.map((element) => element.getAttribute("data-id")).find((id) => !before.includes(id)),
      beforeIds
    );
    const added = canvasNode(page, addedId);
    await fitCanvas(page);
    await added.getByTestId("aigc-node-title").click();
    await page.keyboard.press("Escape");
    await added.focus();
    await added.press("Delete", { delay: 100 });
    await expect(page.locator(".react-flow__node")).toHaveCount(before);
    await fitCanvas(page);
    const target = canvasNode(page);
    const bounds = await target.getByTestId("aigc-node-title").boundingBox();
    const x = bounds.x + bounds.width / 2, y = bounds.y + bounds.height / 2;
    await page.evaluate(() => {
      window.__modelGestureEvents = [];
      for (const type of ["pointerdown", "pointerup", "click"]) document.addEventListener(type, (event) => {
        window.__modelGestureEvents.push({ type, x: event.clientX, y: event.clientY,
          node: event.target?.closest?.(".react-flow__node")?.getAttribute("data-id"),
          target: event.target?.getAttribute?.("data-testid") });
      }, { capture: true, once: true });
    });
    await page.mouse.move(x, y); await page.mouse.down();
    await page.mouse.move(x + 3, y); await page.mouse.up();
    try { await expect(floating(page)).toBeVisible(); }
    catch (error) {
      throw new Error(`${safeError(error)} Gesture evidence: ${JSON.stringify(await page.evaluate(() => window.__modelGestureEvents))}`);
    }
    await page.keyboard.press("Escape");
    await page.mouse.move(x, y); await page.mouse.down();
    await page.mouse.move(x + 20, y + 20, { steps: 5 }); await page.mouse.up();
    await expect(floating(page)).toHaveCount(0);
    return { threePixelGesture: await page.evaluate(() => window.__modelGestureEvents),
      dragDistance: 20, addAndDeleteVerified: true };
  });
  await check(interactionChecks[5], async () => {
    await page.keyboard.press("Escape");
    await fitCanvas(page);
    await openModel(page);
    const width = (await floating(page).boundingBox()).width;
    const anchorBefore = await canvasNode(page).boundingBox();
    const zoomPoint = await outsidePoint(page);
    await page.mouse.move(zoomPoint.x, zoomPoint.y);
    await page.mouse.wheel(0, -120);
    await expect(floating(page)).toBeVisible();
    await expect.poll(async () => (await canvasNode(page).boundingBox()).width).toBeGreaterThan(anchorBefore.width);
    assert(Math.abs((await floating(page).boundingBox()).width - width) <= 1,
      "Open floating config uses screen pixels while the anchor zooms");
    await geometry(page, viewport);
    check.observe(interactionChecks[5], "Wheel zoom changes anchor size while floating width remains stable", { width });
    await page.keyboard.press("Escape");
    const zoom = page.locator(".react-flow__controls-zoomin");
    await zoom.click();
    // Toolbar is outside; reopen and compare actual screen-pixel width.
    await fitCanvas(page);
    await openModel(page);
    assert(Math.abs((await floating(page).boundingBox()).width - width) <= 1);
    await geometry(page, viewport);
    check.observe(interactionChecks[5], "Toolbar zoom preserves floating width and reachable footer", { width });
    if (viewport.width < 640) {
      const panel = await floating(page).boundingBox();
      assert(panel.height <= (viewport.height - 64) * 0.7 + 1);
      assert(panel.x >= 12);
    }
    // Pan via blank canvas; outside pointerdown may close, then reopen.
    await clickOutside(page);
    const point = await outsidePoint(page);
    await page.mouse.move(point.x, point.y); await page.mouse.down();
    await page.mouse.move(point.x - 100, point.y - 80, { steps: 10 }); await page.mouse.up();
    const titleAfterPan = await canvasNode(page).getByTestId("aigc-node-title").boundingBox();
    if (titleAfterPan && titleAfterPan.x >= 0 && titleAfterPan.y >= 120 &&
        titleAfterPan.x + titleAfterPan.width <= viewport.width &&
        titleAfterPan.y + titleAfterPan.height <= viewport.height) {
      await openModel(page); await geometry(page, viewport);
    }
    await page.keyboard.press("Escape");
    await fitCanvas(page);
    // Move the node to the lower/right edge using canvas pan, not store injection.
    const paneBounds = await page.locator(".react-flow__pane").boundingBox();
    const anchor = await canvasNode(page).boundingBox();
    const panStart = await outsidePoint(page);
    await page.mouse.move(panStart.x, panStart.y); await page.mouse.down();
    await page.mouse.move(
      panStart.x + paneBounds.x + paneBounds.width - anchor.x - anchor.width - 16,
      panStart.y + paneBounds.y + paneBounds.height - anchor.y - anchor.height - 16,
      { steps: 12 });
    await page.mouse.up();
    await openModel(page);
    const edgeGeometry = await geometry(page, viewport);
    check.observe(interactionChecks[5], "Lower/right edge keeps floating and footer reachable", edgeGeometry);
    await page.keyboard.press("Escape");
    await openModel(page);
    // Zoom around the blank canvas while panel open, until anchor exits viewport.
    const blank = await outsidePoint(page);
    await page.mouse.move(blank.x, blank.y); await page.mouse.wheel(0, -1800);
    await expect(floating(page)).toHaveCount(0);
    const offscreen = await canvasNode(page).boundingBox();
    assert(offscreen && (offscreen.x + offscreen.width <= paneBounds.x || offscreen.x >= paneBounds.x + paneBounds.width ||
      offscreen.y + offscreen.height <= paneBounds.y || offscreen.y >= paneBounds.y + paneBounds.height),
    "Anchor actually leaves canvas; disappearance alone is not offscreen evidence");
    check.observe(interactionChecks[5], "Offscreen anchor closes floating config", offscreen);
    await fitCanvas(page);
    await openModel(page); await expect(prompt()).toHaveValue("Portal draft");
    return { pixelWidthStable: true, mobileFooterReachable: true, edgeGeometry, offscreen };
  });
  await check(interactionChecks[6], async () => {
    await closeInspector(page);
    await page.keyboard.press("Escape");
    await fitCanvas(page);
    await openModel(page);
    await page.getByTestId("aigc-command-inspector").click();
    await expect(floating(page)).toHaveCount(1);
    await expect(page.getByTestId("aigc-inspector")).not.toBeVisible();
    await page.keyboard.press("Escape");
    // Edge selection keeps the native action and closes the floating config.
    if (viewport.width < 640) {
      const point = await outsidePoint(page);
      const title = await canvasNode(page).getByTestId("aigc-node-title").boundingBox();
      await page.mouse.move(point.x, point.y); await page.mouse.down();
      await page.mouse.move(point.x, point.y + 200 - title.y, { steps: 10 }); await page.mouse.up();
    }
    await openModel(page);
    const edge = page.locator(".react-flow__edge-interaction").first();
    if (await edge.count()) {
      const point = await edge.evaluate((element) => {
        const matrix = element.getScreenCTM();
        for (let part = 1; part < 10; part += 1) {
          const local = element.getPointAtLength(element.getTotalLength() * part / 10);
          const point = new DOMPoint(local.x, local.y).matrixTransform(matrix);
          if (document.elementFromPoint(point.x, point.y) === element) return { x: point.x, y: point.y };
        }
        throw new Error("No uncovered edge interaction point");
      });
      await page.mouse.click(point.x, point.y);
      await expect(floating(page)).toHaveCount(0);
    }
    else throw new Error("Interaction fixture must include an edge for outside-edge acceptance");
  });
}

async function permissions(page, state, viewport, check) {
  await check("Permission-specific config and commands", async () => {
    await openModel(page);
    const prompt = floating(page).getByRole("textbox", { name: "提示词", exact: true });
    if (state.role === "viewer") {
      await expect(prompt).toHaveAttribute("readonly", "");
      await expect(floating(page).getByRole("button", { name: "生成", exact: true })).toHaveCount(0);
      await expect(floating(page).locator('input[type="file"]')).toHaveCount(0);
      await expect(floating(page).getByRole("button", { name: /^从资产库选择/ })).toHaveCount(0);
      for (const select of await floating(page).locator("select").all()) await expect(select).toBeDisabled();
      assert.equal(state.saves.length, 0); assert.equal(state.submissions.length, 0);
    } else {
      await prompt.fill("Template editable prompt");
      await expect.poll(() => state.latest.definition.nodes[0].config.local_prompt).toBe("Template editable prompt");
      await expect(floating(page).getByRole("button", { name: "生成", exact: true })).toHaveCount(0);
      await expect(floating(page)).toContainText("模板不可执行");
      assert.equal(state.submissions.length, 0);
    }
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1));
    await reachable(floating(page).getByRole("button", { name: "关闭模型配置" }), viewport);
  });
}

async function scenario(browser, viewport, fixture, kind = "flow", role = "admin", interactionIndex) {
  const name = `${label(viewport)}-${fixture.family.type}-${fixture.scenario}-${kind}-${role}` +
    (interactionIndex === undefined ? "" : `-${interactionIndex + 1}`);
  const names = kind === "flow" ? flowChecks : kind === "interactions" ? interactionChecks :
    kind === "media" ? [flowChecks[6], flowChecks.at(-1)] :
    ["Permission-specific config and commands", flowChecks.at(-1)];
  const result = { name, status: "RUNNING", checks: names.map((name) => ({ name, status: "NOT_RUN" })) };
  const state = stateFor(fixture, role);
  if (kind === "media") {
    for (let number = 1; number <= 2; number += 1) {
      const success = mockSuccess(state.latest, state.family, number);
      state.assets.set(success.asset.id, success.asset);
      state.bytes.set(success.asset.id, state.family.output === "image" ? makePng(false) :
        state.family.output === "subtitle" ? Buffer.from(SRT) : videoBytes);
      state.runs.set(success.detail.run.id, success.detail);
      state.submissions.push({ output: success.output, transport: "Preloaded mock output; no UI submission" });
    }
    result.scope = "Preloaded controlled output tests media UI only, not submission/materialization/rerun";
  }
  const proxy = await startProxy(state);
  state.browserOrigin = proxy.origin;
  const context = await browser.newContext({
    viewport, acceptDownloads: true, ignoreHTTPSErrors: true, serviceWorkers: "block"
  });
  const consoleErrors = [], pageErrors = [], requests = [];
  let page;
  const check = async (name, action) => {
    const entry = result.checks.find((item) => item.name === name);
    assert(entry);
    if (kind === "interactions" && interactionIndex !== undefined &&
        name !== interactionChecks[interactionIndex] && name !== names.at(-1)) return;
    try {
      const evidence = await action();
      if (evidence !== undefined) entry.evidence = evidence;
      entry.status = "PASS";
    }
    catch (error) {
      entry.status = "FAIL"; entry.error = safeError(error);
      result.error ??= entry.error;
      if (page) {
        entry.screenshot = `${result.name}-check-${result.checks.indexOf(entry) + 1}.png`;
        await page.screenshot({ path: path.join(output, entry.screenshot), fullPage: true }).catch(() => {});
      }
      if (kind !== "interactions") throw error;
    }
  };
  check.observe = (name, milestone, evidence) => {
    const entry = result.checks.find((item) => item.name === name);
    entry.evidence ??= { milestones: [] };
    entry.evidence.milestones.push({ name: milestone, status: "PASS", evidence });
  };
  try {
    await installGuard(context, state);
    await context.routeWebSocket(/.*/, (socket) => {
      const url = new URL(socket.url());
      if (url.origin === state.browserOrigin.replace(/^http/, "ws") && url.pathname.startsWith("/_next/")) {
        socket.connectToServer();
      } else {
        state.blocked.push({ method: "WEBSOCKET", path: url.pathname, reason: "Unknown websocket" });
        socket.close();
      }
    });
    await context.addInitScript(() => localStorage.setItem("aigc.node-palette.visible.v1", "false"));
    await context.tracing.start({ screenshots: true, snapshots: true, sources: true });
    page = await context.newPage(); page.setDefaultTimeout(15_000);
    page.on("pageerror", (error) => pageErrors.push(safeError(error)));
    page.on("console", (message) => { if (message.type() === "error") consoleErrors.push(message.text()); });
    page.on("request", (request) => requests.push({
      method: request.method(), url: request.url(), resourceType: request.resourceType()
    }));
    await page.goto(`${proxy.origin}${routePath}?entityId=${state.latest.id}&mode=${fixture.mode}`,
      { waitUntil: "networkidle", timeout: 60_000 });
    await page.getByTestId("aigc-editor-header").waitFor({ timeout: 30_000 });
    if (kind === "flow") await flow(page, state, viewport, check);
    else if (kind === "interactions") await interactions(page, state, viewport, check);
    else if (kind === "media") await check(flowChecks[6], () => mediaCheck(page, state, viewport));
    else await permissions(page, state, viewport, check);
    await check(names.at(-1), async () => {
      assert.deepEqual(state.blocked, []); assert.deepEqual(state.handlerErrors, []);
      assert.deepEqual(state.proxyErrors, []);
      assert.deepEqual(consoleErrors, []); assert.deepEqual(pageErrors, []);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1));
      return { providerRequestsForwarded: 0, backendRequestsForwarded: 0, databaseWrites: 0 };
    });
    result.status = result.checks.some((item) => item.status === "FAIL") ? "FAIL" : "PASS_SCOPED";
  } catch (error) {
    result.status = "FAIL"; result.error = safeError(error);
  } finally {
    if (page) await page.screenshot({ path: path.join(output, `${name}.png`), fullPage: true }).catch(() => {});
    await context.tracing.stop({ path: path.join(output, `${name}.zip`) }).catch(() => {});
    Object.assign(result, {
      blocked: state.blocked, handlerErrors: state.handlerErrors, consoleErrors, pageErrors,
      events: state.events, submissions: state.submissions, saves: state.saves, downloads: state.downloads,
      requests, notRunChecks: result.checks.filter((item) => item.status === "NOT_RUN").map((item) => item.name)
    });
    await context.close(); await proxy.close();
    result.proxyErrors = state.proxyErrors;
    if (state.proxyErrors.length) {
      result.status = "FAIL";
      result.error ??= `Proxy socket errors: ${state.proxyErrors.join("; ")}`;
      const cleanliness = result.checks.find((item) => item.name === names.at(-1));
      if (cleanliness.status === "PASS") {
        cleanliness.status = "FAIL";
        cleanliness.error = `Proxy socket errors: ${state.proxyErrors.join("; ")}`;
      }
    }
    await reportFile(`${name}.json`, result);
  }
  console.log(JSON.stringify({ name, status: result.status, error: result.error, notRunChecks: result.notRunChecks }));
  return result;
}

async function run() {
  await mkdir(output, { recursive: true });
  const report = { status: "RUNNING", scope, exclusions, startedAt: new Date().toISOString(), scenarios: [] };
  const selected = viewports.filter((viewport) => !subset || label(viewport) === subset);
  assert(selected.length, "Unsupported viewport");
  const previousPath = [...args].find((arg) => arg.startsWith("--pending-from="))?.slice("--pending-from=".length);
  const previous = previousPath ? JSON.parse(await readFile(previousPath, "utf8")) : null;
  function pending(viewport, type, kind, role, checkName, index) {
    if (!previous) return true;
    const name = `${label(viewport)}-${type}-${kind === "interactions" ? "downstream" : "direct"}-${kind}-${role}` +
      (index === undefined ? "" : `-${index + 1}`);
    return previous.scenarios.find((item) => item.name === name)?.checks
      .find((item) => item.name === checkName)?.status !== "PASS";
  }
  const browser = await chromium.launch({ headless: true });
  const retryPath = [...args].find((arg) => arg.startsWith("--retry-from="))?.slice("--retry-from=".length);
  const retryReport = retryPath ? JSON.parse(await readFile(retryPath, "utf8")) : null;
  async function verifiedScenario(viewport, fixture, kind = "flow", role = "admin") {
    const name = `${label(viewport)}-${fixture.family.type}-${fixture.scenario}-${kind}-${role}`;
    const prior = retryReport?.scenarios.find((item) => item.name === name);
    return prior?.status === "PASS_SCOPED"
      ? { ...prior, carriedFrom: retryPath }
      : scenario(browser, viewport, fixture, kind, role);
  }
  try {
    for (const viewport of selected) {
      if (args.has("--independent")) {
        for (let index = 0; index < interactionChecks.length - 1; index += 1) {
          const type = index === 5 ? "llm" : "image_to_image";
          if (!pending(viewport, type, "interactions", "admin", interactionChecks[index], index)) continue;
          const fixture = makeFixture(type, "downstream");
          fixture.entity.definition.nodes[0].config.local_prompt = "Portal draft";
          report.scenarios.push(await scenario(browser, viewport, fixture, "interactions", "admin", index));
        }
        for (const type of ["image_to_image", "video_generation", "video_subtitle_extraction"]) {
          if (!pending(viewport, type, "media", "admin", flowChecks[6])) continue;
          report.scenarios.push(await scenario(browser, viewport, makeFixture(type), "media"));
        }
        if (pending(viewport, "llm", "permissions", "viewer", "Permission-specific config and commands")) {
          report.scenarios.push(await scenario(browser, viewport, makeFixture("llm"), "permissions", "viewer"));
        }
        if (pending(viewport, "llm", "permissions", "admin", "Permission-specific config and commands")) {
          report.scenarios.push(await scenario(browser, viewport, makeFixture("llm", "direct", "template"), "permissions"));
        }
        await reportFile("report.json", report);
        continue;
      }
      for (const family of families) report.scenarios.push(await verifiedScenario(viewport, makeFixture(family.type)));
      report.scenarios.push(await verifiedScenario(viewport, makeFixture("llm", "downstream")));
      report.scenarios.push(await verifiedScenario(viewport, makeFixture("llm", "wired")));
      report.scenarios.push(await verifiedScenario(viewport, makeFixture("image_to_image", "wired")));
      const interactive = makeFixture("image_to_image", "downstream");
      report.scenarios.push(await verifiedScenario(viewport, interactive, "interactions"));
      report.scenarios.push(await verifiedScenario(viewport, makeFixture("llm"), "permissions", "viewer"));
      report.scenarios.push(await verifiedScenario(viewport, makeFixture("llm", "direct", "template"), "permissions"));
      await reportFile("report.json", report);
    }
    const production = [...args].find((arg) => arg.startsWith("--production-origin="))?.split("=")[1];
    report.production404 = { status: "NOT_RUN", reason: "No running production server supplied" };
    if (production) {
      const origin = localOrigin(production);
      const page = await browser.newPage({ ignoreHTTPSErrors: true });
      await page.route("**/*", (route) => new URL(route.request().url()).origin === origin &&
        ["GET", "HEAD"].includes(route.request().method()) &&
        (new URL(route.request().url()).pathname === routePath ||
          new URL(route.request().url()).pathname.startsWith("/_next/"))
        ? route.continue() : route.abort());
      const response = await page.goto(origin + routePath, { waitUntil: "domcontentloaded" });
      assert.equal(response.status(), 404);
      report.production404 = { status: "PASS", observedStatus: 404 };
      await page.close();
    }
    report.status = report.scenarios.every((item) => item.status === "PASS_SCOPED")
      ? args.has("--independent") ? "PARTIAL_INDEPENDENT" :
        selected.length === 3 ? "PASS_SCOPED" : "PARTIAL_VIEWPORT" : "FAIL";
  } catch (error) { report.status = "FAIL"; report.error = safeError(error); }
  finally {
    await browser.close();
    report.finishedAt = new Date().toISOString();
    await reportFile("report.json", report);
    console.log(JSON.stringify({ status: report.status, artifactDirectory: output,
      passed: report.scenarios.filter((item) => item.status === "PASS_SCOPED").length,
      failed: report.scenarios.filter((item) => item.status === "FAIL").length,
      production404: report.production404 }));
    if (report.status === "FAIL") process.exitCode = 1;
  }
}
