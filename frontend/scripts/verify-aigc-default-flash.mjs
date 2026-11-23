import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium, expect } from "@playwright/test";
import {
  PRO, SEEDREAM55, ids, makeFixture, makePng, mediaAsset
} from "./seedream55-acceptance-fixture.mjs";

// Reuses the real-editor route and fixture/UI conventions of verify-aigc-image-generation-seedream55.
// No API write or generation request is ever forwarded, including in --run.
const STANDARD = "doubao-seedance-2-5-260628";
const VIDEO_FLASH = "doubao-seedance-2-5-flash-261115";
const VIDEO = "s55-default-flash-video";
const args = new Set(process.argv.slice(2));
const frontend = loopback(process.env.FRONTEND_BASE_URL ?? "https://localhost:3000");
const backend = loopback(process.env.BACKEND_BASE_URL ?? "http://127.0.0.1:8000");
const output = path.resolve(process.env.PLAYWRIGHT_ARTIFACTS_PATH ?? "/tmp/aigc-default-flash");
assert(output.startsWith("/tmp/") || output.startsWith("/private/tmp/"), "Artifacts must stay under /tmp");
const allViewports = [
  { width: 1440, height: 900 }, { width: 834, height: 1112 }, { width: 390, height: 844 }
];
const subset = [...args].find((arg) => arg.startsWith("--viewport="))?.slice("--viewport=".length);
const viewports = allViewports.filter((viewport) => !subset || label(viewport) === subset);
const command = "node scripts/verify-aigc-default-flash.mjs --run --implementation-ready --controlled-api";
const checks = [
  "legacy explicit and absent image models remain 5.0 Pro",
  "palette and canvas-picker image defaults are 5.5/text/basic/2K/png",
  "image edit and layers fall back to Pro/basic with notice and retained inputs",
  "new video default remains standard 2.5",
  "Flash exact ID, 480p/720p, -1 and every integer 4..30, 10/5/5 counters",
  "1080p switches to 720p with visible notice; legal resolution/duration retained",
  "controlled autosave and reload preserve model/config/ordered edges",
  "11 references retained with node/port-locatable limit error and no autosave",
  "critical controls reachable, no page horizontal overflow, no runtime errors or generation"
];
const excluded = [
  "Paid generation, account model availability and real output quality",
  "Provider/SDK serialization, frozen execution/retries/cache isolation and backend persistence",
  "Template instantiation and video/audio media duration/count boundaries (require separate contract tests)"
];

if (args.has("--help")) {
  console.log(`AIGC image-default / Seedance Flash real-editor acceptance
  node scripts/verify-aigc-default-flash.mjs --prepare
  ${command}

Default --prepare: offline fixture/guard/source-protocol checks; no browser or server requests.
--run requires --implementation-ready after the main agent explicitly confirms readiness.
Only controlled API is supported; no cookies, credentials, database writes or generation.
Uses existing HTTPS localhost:3000 and never starts/stops/restarts any service.
FRONTEND_BASE_URL / BACKEND_BASE_URL must be loopback origins.
PLAYWRIGHT_ARTIFACTS_PATH defaults to /tmp/aigc-default-flash and must stay under /tmp.
--viewport=390x844 is a partial rerun, not a full three-viewport acceptance PASS.
`);
} else {
  assert([...args].every((arg) =>
    ["--prepare", "--run", "--implementation-ready", "--controlled-api"].includes(arg) ||
    arg.startsWith("--viewport=")), "Unsupported option");
  assert(!(args.has("--prepare") && args.has("--run")), "Choose prepare or run");
  assert(viewports.length > 0, "Unsupported viewport");
  if (args.has("--run")) {
    assert(args.has("--implementation-ready"), "Final acceptance requires the main agent's explicit ready signal");
  }
  const preparation = await prepare();
  if (args.has("--run")) await run(preparation);
  else {
    await report("preparation.json", preparation);
    console.log(JSON.stringify(preparation, null, 2));
  }
}

function loopback(value) {
  const url = new URL(value);
  assert(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname), "Loopback only");
  assert(["http:", "https:"].includes(url.protocol) && !url.username && !url.password);
  assert(url.pathname === "/" && !url.search && !url.hash, "Expected an origin");
  return url.origin;
}
function label(viewport) { return `${viewport.width}x${viewport.height}`; }
function safeError(error) {
  // Assertion libraries can embed full configs; do not persist prompt/config/URL payloads.
  return String(error.message ?? error).split("\n")[0]
    .replace(/https?:\/\/[^\s"'<>]+/g, "[URL]").slice(0, 240);
}
async function report(name, data) {
  await mkdir(output, { recursive: true });
  await writeFile(path.join(output, name), JSON.stringify(data, null, 2));
}
function node(page, id) { return page.locator(`.react-flow__node[data-id="${id}"]`); }
function inspector(page) { return page.getByTestId("aigc-inspector"); }
function select(page, name) { return inspector(page).getByRole("combobox", { name: new RegExp(`^${name}`) }); }
function operation(page, name) { return inspector(page).getByRole("button", { name, exact: true }); }
function config(state, id) { return state.latest.definition.nodes.find((item) => item.id === id)?.config; }
function edge(id, sourceNodeId, sourceHandle, targetNodeId, targetHandle) {
  return { id, sourceNodeId, sourceHandle, targetNodeId, targetHandle };
}

function fixtureFor(count) {
  const fixture = makeFixture(`default-flash-${count}`);
  fixture.description = "Controlled API only; no backend writes or model calls.";
  delete fixture.definition.nodes.find((item) => item.id === ids.legacyText).config.model;
  fixture.definition.nodes.find((item) => item.id === ids.legacyImage).position =
    count > 2 ? { x: 1020, y: 40 } : { x: 360, y: 340 };
  // Keep one image connection to exercise preserved-but-incompatible edit/layers input.
  fixture.definition.edges = fixture.definition.edges.filter((item) => item.id !== "s55-reference-2-edge");
  for (let index = 3; index <= count; index += 1) {
    const assetId = `s55-${fixture.token}-reference-${index}`;
    fixture.assetIds.push(assetId);
    fixture.definition.nodes.push({
      id: `s55-reference-${index}`, type: "image",
      position: { x: 40 + Math.floor((index - 1) / 4) * 300, y: 340 + ((index - 1) % 4) * 280 },
      size: { width: 260, height: 220 },
      config: { asset_id: assetId, bbox: null, bbox_asset_id: null, title: `Reference ${index}` }
    });
  }
  fixture.definition.nodes.push({
    id: VIDEO, type: "video_generation", position: { x: count > 2 ? 1020 : 680, y: 340 },
    size: { width: 260, height: 220 }, custom_name: "Flash capacity acceptance",
    config: {
      model: STANDARD, generation_mode: "multimodal_reference", task_type: "generate",
      resolution: "1080p", aspect_ratio: "16:9", duration_seconds: 30,
      generate_audio: true
    }
  });
  fixture.definition.edges.push(edge("s55-video-prompt", ids.prompt, "text", VIDEO, "prompt"));
  for (let index = 1; index <= count; index += 1) {
    fixture.definition.edges.push(edge(
      `s55-video-reference-${index}`, `s55-reference-${index}`, "image", VIDEO, "reference_images"
    ));
  }
  return fixture;
}
function stateFor(fixture) {
  const now = new Date().toISOString();
  return {
    fixture, latest: {
      id: `s55-controlled-pipeline-${fixture.token}`, name: fixture.name,
      description: fixture.description, definition: structuredClone(fixture.definition),
      revision: 1, source_template_id: null, source_template_revision: null,
      latest_run_status: null, thumbnail_asset_id: null, thumbnail: null,
      created_at: now, updated_at: now
    },
    assets: new Map(fixture.assetIds.map((id) => [id, mediaAsset(id)])),
    bytes: makePng(false), saves: [], reads: 0, blocked: [], handlerErrors: [],
    generationAttempts: 0, forwardedApiRequests: 0
  };
}

async function installGuard(context, state) {
  await context.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const pathname = url.pathname;
    const json = (body, status = 200) => route.fulfill({
      status, contentType: "application/json", body: JSON.stringify(body)
    });
    try {
      // Existing development diagnostics are acknowledged locally, not forwarded.
      if (url.origin === "http://127.0.0.1:7777" && pathname === "/event") {
        return route.fulfill({ status: 204 });
      }
      if (![frontend, backend].includes(url.origin)) {
        state.blocked.push({ method, path: pathname, reason: "external origin" });
        return route.abort("blockedbyclient");
      }
      const pipelinePath = `/api/aigc/pipelines/${state.latest.id}`;
      if (method === "GET" && pathname === "/api/auth/setup-status") return json({ initialized: true });
      if (method === "GET" && pathname === "/api/auth/me") return json({
        id: `s55-user-${state.fixture.token}`, username: "acceptance", display_name: "Controlled acceptance",
        role: "admin", status: "active", must_change_password: false,
        created_at: "2026-11-19T00:00:00Z", updated_at: "2026-11-19T00:00:00Z", last_login_at: null
      });
      if (pathname === pipelinePath && method === "GET") {
        state.reads += 1;
        return json(state.latest);
      }
      if (pathname === pipelinePath && method === "PUT") {
        const body = request.postDataJSON();
        assert.equal(body.name, state.fixture.name, "Only the owned controlled pipeline can be saved");
        assert.equal(body.expected_revision, state.latest.revision, "Controlled save revision mismatch");
        assert(Array.isArray(body.definition?.nodes) && Array.isArray(body.definition?.edges));
        state.latest = {
          ...state.latest, description: body.description, definition: structuredClone(body.definition),
          revision: state.latest.revision + 1, updated_at: new Date().toISOString()
        };
        state.saves.push({ revision: state.latest.revision, definition: structuredClone(body.definition) });
        return json(state.latest);
      }
      if (method === "GET" && pathname === `${pipelinePath}/runs`) {
        return json({ items: [], page: 1, page_size: 100, total: 0 });
      }
      const assetId = pathname.match(/^\/api\/assets\/([^/]+)(?:\/content)?$/)?.[1];
      if (method === "GET" && assetId && state.assets.has(assetId)) {
        if (!pathname.endsWith("/content")) return json(state.assets.get(assetId));
        return route.fulfill({ status: 200, contentType: "image/png", body: state.bytes });
      }
      if (method === "GET" && ["/api/assets", "/api/tools/assets", "/api/aigc/assets/images"].includes(pathname)) {
        return json([...state.assets.values()]);
      }
      if (pathname.startsWith("/api/") || !["GET", "HEAD"].includes(method) || url.origin !== frontend) {
        if (/\/runs|generat|modelark|provider/i.test(pathname) && method !== "GET") {
          state.generationAttempts += 1;
        }
        state.blocked.push({ method, path: pathname, reason: "unowned API or write" });
        return json({ code: "acceptance_blocked" }, 409);
      }
      // Only the existing frontend's static/page reads can leave this browser.
      return route.continue();
    } catch (error) {
      state.handlerErrors.push(safeError(error));
      return json({ code: "acceptance_handler_error" }, 409);
    }
  });
}

async function prepare() {
  const source = await readFile(path.join(import.meta.dirname,
    "../app/workspace/aigc/acceptance/seedream55/controlled-editor.tsx"), "utf8");
  assert(source.includes("<AigcEditor") && source.includes('startsWith("s55-controlled-pipeline-")'),
    "Existing actual-editor fixture protocol changed");
  for (const count of [2, 11]) {
    const fixture = fixtureFor(count);
    const state = stateFor(fixture);
    assert.equal(fixture.definition.edges.filter((item) => item.targetHandle === "reference_images").length, count);
    assert.equal(new Set(fixture.definition.nodes.map((item) => item.id)).size, fixture.definition.nodes.length);
    assert.equal(config(state, ids.legacyText).model, undefined);
    assert.equal(config(state, ids.legacyImage).model, PRO);
    assert.equal(config(state, VIDEO).model, STANDARD);
    let handler;
    await installGuard({ route: async (_pattern, callback) => { handler = callback; } }, state);
    const exercise = async (url, method = "GET", body = {}) => {
      let outcome;
      await handler({
        request: () => ({ url: () => url, method: () => method, postDataJSON: () => body }),
        fulfill: async (response) => { outcome = { kind: "fulfilled", ...response }; },
        abort: async () => { outcome = { kind: "blocked" }; },
        continue: async () => { outcome = { kind: "static-read" }; }
      });
      return outcome;
    };
    assert.equal((await exercise("https://provider.invalid/api/generate", "POST")).kind, "blocked");
    assert.equal((await exercise(`${backend}/api/generate`, "POST")).status, 409);
    assert.equal((await exercise(`${frontend}/api/aigc/pipelines/user-canvas`, "PUT")).status, 409);
    assert.equal((await exercise(`${frontend}/api/aigc/pipelines/${state.latest.id}/runs`, "POST")).status, 409);
    assert.equal((await exercise(`${frontend}/api/aigc/pipelines/${state.latest.id}`, "DELETE")).status, 409);
    assert.equal((await exercise(`${backend}/api/auth/other-session`)).status, 409);
    const saveBody = {
      name: fixture.name, description: fixture.description, expected_revision: 1,
      definition: structuredClone(fixture.definition)
    };
    assert.equal((await exercise(`${frontend}/api/aigc/pipelines/${state.latest.id}`, "PUT", saveBody)).status, 200);
    const restored = JSON.parse((await exercise(`${frontend}/api/aigc/pipelines/${state.latest.id}`)).body);
    assert.equal(restored.revision, 2);
    assert.deepEqual(restored.definition.edges, fixture.definition.edges);
    assert.equal((await exercise(`${backend}/api/assets/${fixture.assetIds[0]}/content`)).contentType, "image/png");
    assert.equal((await exercise(`${frontend}/_next/static/test.js`)).kind, "static-read");
    assert.equal((await exercise(`${backend}/non-api-read`)).status, 409);
    assert.deepEqual(state.handlerErrors, []);
  }
  return {
    status: "PREPARED_NOT_RUN", offlineFixtureAndGuardSelfTest: "PASS", actualEditorRouteProtocol: "PASS",
    frontend, backend, viewports: allViewports, plannedChecks: checks, excluded, finalCommand: command,
    safety: "In-memory API only; no cookies, backend calls, paid generation or server lifecycle operations",
    executionGate: "Wait for main agent to explicitly confirm UI readiness"
  };
}

async function closeInspector(page) {
  const close = page.getByRole("button", { name: "关闭详情栏", exact: true });
  if (await close.isVisible()) await close.click();
}
async function selectNode(page, id) {
  await closeInspector(page);
  await page.locator(".react-flow__controls-fitview").click();
  // Fit-view can shrink a tall fixture substantially on mobile; use its non-interactive border.
  await node(page, id).click({ position: { x: 3, y: 3 } });
  await inspector(page).waitFor({ state: "visible" });
  await inspector(page).getByRole("tab", { name: "配置", exact: true }).click();
}
async function renderedEdges(page, sorted = true) {
  const ids = await page.locator(".react-flow__edge").evaluateAll((elements) =>
    elements.map((element) => element.getAttribute("data-id")));
  return sorted ? ids.sort() : ids;
}
async function saved(page, state, predicate) {
  await expect.poll(() => predicate(state.latest.definition), { timeout: 15_000 }).toBe(true);
  await expect(page.getByTestId("aigc-autosave-status")).toHaveAttribute("aria-label", /已保存/);
}
async function change(page, state, id, field, value, controlName) {
  await select(page, controlName).selectOption(String(value));
  await expect(select(page, controlName)).toHaveValue(String(value));
  await saved(page, state, () => config(state, id)?.[field] === value);
}
async function reachable(locator, viewport) {
  await expect(locator).toBeVisible();
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  assert(box && box.x >= -1 && box.y >= -1 &&
    box.x + box.width <= viewport.width + 1 && box.y + box.height <= viewport.height + 1,
  "Control must be inside the viewport");
  assert(await locator.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    return hit === element || element.contains(hit);
  }), "Control must not be obscured");
}
async function screenshot(page, viewport, suffix, result) {
  const filename = `${label(viewport)}-${suffix}.png`;
  await page.screenshot({ path: path.join(output, filename), fullPage: true });
  result.screenshots.push(filename);
}
async function connectPrompt(page, state, id) {
  await closeInspector(page);
  await page.locator(".react-flow__controls-fitview").click();
  const source = node(page, ids.prompt).locator('.react-flow__handle.source[data-handleid="text"]');
  const target = node(page, id).locator('.react-flow__handle.target[data-handleid="prompt"]');
  // Wait for real actionability after the mobile inspector closes and fit-view changes geometry.
  await source.hover();
  await target.hover();
  let from = await source.boundingBox();
  let to = await target.boundingBox();
  assert(from && to, "Real prompt connection handles must be visible");
  const width = page.viewportSize().width;
  if (Math.min(from.x, to.x) < 80 || Math.max(from.x, to.x) > width - 80) {
    const delta = width / 2 - (from.x + to.x) / 2;
    const point = await page.locator(".react-flow__pane").evaluate((element, delta) => {
      const box = element.getBoundingClientRect();
      for (let row = 1; row < 10; row += 1) {
        for (let col = 1; col < 10; col += 1) {
          const x = box.left + box.width * col / 10;
          const y = box.top + box.height * row / 10;
          if (x + delta > box.left + 5 && x + delta < box.right - 5 &&
              document.elementFromPoint(x, y) === element) return { x, y };
        }
      }
      throw new Error("No empty canvas point available for connection-centering pan");
    }, delta);
    await page.mouse.move(point.x, point.y);
    await page.mouse.down();
    await page.mouse.move(point.x + delta, point.y, { steps: 12 });
    await page.mouse.up();
    await source.hover();
    await target.hover();
    from = await source.boundingBox();
    to = await target.boundingBox();
    assert(from && to, "Centered connection handles must remain visible");
  }
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 12 });
  await page.mouse.up();
  await saved(page, state, (definition) => definition.edges.some((item) =>
    item.sourceNodeId === ids.prompt && item.targetNodeId === id && item.targetHandle === "prompt"));
}
async function openPicker(page) {
  await closeInspector(page);
  const pane = page.locator(".react-flow__pane");
  const point = await pane.evaluate((element) => {
    const box = element.getBoundingClientRect();
    for (let row = 1; row < 10; row += 1) {
      for (let col = 1; col < 10; col += 1) {
        const x = box.left + box.width * col / 10;
        const y = box.top + box.height * row / 10;
        if (document.elementFromPoint(x, y) === element) return { x: x - box.left, y: y - box.top };
      }
    }
    throw new Error("No empty canvas point available for the real node picker");
  });
  await pane.click({ button: "right", position: point });
  await page.getByTestId("aigc-canvas-node-picker").waitFor();
}
async function addNode(page, state, name, entry, viewport) {
  await closeInspector(page);
  const before = await page.locator(".react-flow__node").evaluateAll((elements) =>
    elements.map((element) => element.getAttribute("data-id")));
  if (entry === "palette") {
    const palette = page.getByTestId("aigc-node-palette");
    if (!(await palette.isVisible())) {
      await page.getByRole("button", { name: /^(打开节点库|打开节点面板)$/ }).click();
    }
    const button = palette.getByRole("button", { name, exact: true });
    await reachable(button, viewport);
    await button.click();
    for (const label of ["隐藏节点库", "关闭节点面板"]) {
      const close = page.getByRole("button", { name: label, exact: true });
      if (await close.isVisible()) await close.click();
    }
  } else {
    await openPicker(page);
    const picker = page.getByTestId("aigc-canvas-node-picker");
    const button = picker.getByText(name, { exact: true });
    await reachable(button, viewport);
    await button.click();
  }
  const after = await page.locator(".react-flow__node").evaluateAll((elements) =>
    elements.map((element) => element.getAttribute("data-id")));
  const added = after.filter((id) => !before.includes(id));
  assert.equal(added.length, 1, "UI entry must add exactly one node");
  const id = added[0];
  await selectNode(page, id);
  // Verify the unsaved default in the real inspector before making the node valid.
  await expect(select(page, "模型")).toHaveValue(name === "图片生成" ? SEEDREAM55 : STANDARD);
  if (name === "图片生成") {
    await expect(operation(page, "文生图")).toHaveAttribute("aria-pressed", "true");
    await expect(operation(page, "基础生图")).toHaveAttribute("aria-pressed", "true");
  }
  await connectPrompt(page, state, id);
  return id;
}

async function verify(page, state, viewport, capacity, result, check) {
  await page.goto(`${frontend}/workspace/aigc/acceptance/seedream55?pipelineId=${state.latest.id}`,
    { waitUntil: "networkidle" });
  await page.getByTestId("aigc-editor-header").waitFor({ timeout: 30_000 });
  await expect(page.getByTestId("aigc-autosave-status")).toHaveAttribute("aria-label", /已保存/);
  const baselineEdges = structuredClone(state.latest.definition.edges);
  const originalPrompt = structuredClone(config(state, ids.prompt));
  if (capacity) {
    await check(checks[7], async () => {
      await selectNode(page, VIDEO);
      await expect(select(page, "模型")).toHaveValue(STANDARD);
      await expect(select(page, "分辨率")).toHaveValue("1080p");
      const savesBefore = state.saves.length;
      await select(page, "模型").selectOption(VIDEO_FLASH);
      await expect(select(page, "模型")).toHaveValue(VIDEO_FLASH);
      await expect(select(page, "分辨率")).toHaveValue("720p");
      await expect(select(page, "时长")).toHaveValue("30");
      await expect(inspector(page).getByText(/1080p.*720p|720p.*1080p/).first()).toBeVisible();
      const alert = inspector(page).getByRole("alert").filter({ hasText: /参考图片.*10.*11/ });
      await expect(alert).toBeVisible();
      await reachable(alert, viewport);
      await expect(node(page, VIDEO).getByText("图片 11/10", { exact: true })).toBeAttached();
      await expect(node(page, VIDEO).locator('[data-handleid="reference_images"]'))
        .toHaveAttribute("title", /参考图片.*10/);
      await expect(page.getByTestId("aigc-autosave-status"))
        .toHaveAttribute("aria-label", new RegExp(`草稿无效.*${VIDEO}.*参考图片.*10.*11`));
      assert.deepEqual(await renderedEdges(page), baselineEdges.map((item) => item.id).sort(),
        "Model switch must retain all eleven ordered reference connections");
      const referenceIds = baselineEdges.filter((item) =>
        item.targetNodeId === VIDEO && item.targetHandle === "reference_images").map((item) => item.id);
      assert.deepEqual((await renderedEdges(page, false)).filter((id) => referenceIds.includes(id)),
        referenceIds, "Reference connection order must remain unchanged in the rendered canvas");
      // An invalid draft must not become a fabricated save/restore PASS.
      assert.equal(state.saves.length, savesBefore, "Over-limit draft must not be saved");
      assert.equal(config(state, VIDEO).model, STANDARD, "Last valid saved model must remain unchanged");
      await screenshot(page, viewport, "11-reference-locatable-error", result);
      return { retainedReferenceEdges: 11, locator: `${VIDEO}/reference_images`, invalidDraftNotSaved: true };
    });
    return;
  }
  await check(checks[0], async () => {
    for (const id of [ids.legacyText, ids.legacyImage]) {
      await selectNode(page, id);
      await expect(select(page, "模型")).toHaveValue(PRO);
    }
    return { explicitModel: PRO, absentModelCompatibility: PRO };
  });
  await check(checks[1], async () => {
    for (const entry of ["palette", "picker"]) {
      const id = await addNode(page, state, "图片生成", entry, viewport);
      const added = state.latest.definition.nodes.find((item) => item.id === id);
      assert.equal(added.type, "image_to_image");
      for (const [field, value] of Object.entries({
        model: SEEDREAM55, operation: "text_to_image", generation_mode: "basic",
        size: "2K", format: "png", aspect_ratio: "1:1"
      })) assert.equal(added.config[field], value, `New image default ${field}`);
      await selectNode(page, id);
      await reachable(select(page, "模型"), viewport);
      await screenshot(page, viewport, `new-image-${entry}`, result);
    }
    assert.equal(config(state, ids.legacyText).model, PRO, "New defaults must not rewrite legacy absent model");
    assert.equal(config(state, ids.legacyImage).model, PRO, "New defaults must not rewrite stored model");
  });
  await check(checks[2], async () => {
    await selectNode(page, ids.legacyImage);
    const edges = structuredClone(state.latest.definition.edges);
    for (const name of ["图片编辑", "图层拆分"]) {
      await change(page, state, ids.legacyImage, "model", SEEDREAM55, "模型");
      await operation(page, "RGBA 生图").click();
      await saved(page, state, () => config(state, ids.legacyImage).generation_mode === "rgba");
      await operation(page, name).click();
      await expect(operation(page, name)).toHaveAttribute("aria-pressed", "true");
      await expect(select(page, "模型")).toHaveValue(PRO);
      await expect(inspector(page).getByRole("status").filter({ hasText: /生图模式已恢复基础生图/ })).toBeVisible();
      await expect(operation(page, "RGBA 生图")).toHaveCount(0);
      await expect(inspector(page).getByText(/(已|切|恢复|调整).*5.0|5.0.*(已|切|调整)/).first()).toBeVisible();
      await reachable(operation(page, name), viewport);
      assert.deepEqual(await renderedEdges(page), edges.map((item) => item.id).sort());
      await screenshot(page, viewport, name === "图片编辑" ? "image-edit-fallback" : "image-layers-fallback", result);
      await operation(page, "图生图").click();
      await saved(page, state, () => config(state, ids.legacyImage).operation === "image_to_image" &&
        config(state, ids.legacyImage).model === PRO && config(state, ids.legacyImage).generation_mode === "basic");
      assert.deepEqual(state.latest.definition.edges, edges);
      assert.deepEqual(config(state, ids.prompt), originalPrompt);
    }
  });
  await check(checks[3], async () => {
    const id = await addNode(page, state, "生视频", "palette", viewport);
    assert.equal(config(state, id).model, STANDARD);
    assert.equal(config(state, VIDEO).model, STANDARD);
    return { newVideoDefault: STANDARD, existingVideoModel: STANDARD };
  });
  await selectNode(page, VIDEO);
  await check(checks[4], async () => {
    await expect(select(page, "模型").locator(`option[value="${VIDEO_FLASH}"]`)).toHaveText("Seedance 2.5 Flash");
    await change(page, state, VIDEO, "model", VIDEO_FLASH, "模型");
    assert.deepEqual(await select(page, "分辨率").locator("option").evaluateAll((items) =>
      items.map((item) => item.value)), ["480p", "720p"]);
    const durations = await select(page, "时长").locator("option").evaluateAll((items) => items.map((item) => item.value));
    assert.deepEqual(durations, ["-1", ...Array.from({ length: 27 }, (_, index) => String(index + 4))]);
    await expect(select(page, "时长").locator('option[value="-1"]')).toHaveText("智能时长");
    await expect(inspector(page).getByText(/全模态上限：图片\s*10、视频\s*5、音频\s*5/)).toBeVisible();
    await expect(node(page, VIDEO).getByText("图片 2/10", { exact: true })).toBeAttached();
    await expect(node(page, VIDEO).getByText("视频 0/5", { exact: true })).toBeAttached();
    await expect(node(page, VIDEO).getByText("音频 0/5", { exact: true })).toBeAttached();
    await screenshot(page, viewport, "flash-options-and-notice", result);
    return { exactModel: VIDEO_FLASH, resolutions: ["480p", "720p"], durations, references: [10, 5, 5] };
  });
  await check(checks[5], async () => {
    await expect(select(page, "分辨率")).toHaveValue("720p");
    await expect(select(page, "时长")).toHaveValue("30");
    await expect(inspector(page).getByText(/1080p.*720p|720p.*1080p/).first()).toBeVisible();
    for (const [resolution, duration] of [["480p", 4], ["720p", 30], ["720p", -1]]) {
      await change(page, state, VIDEO, "resolution", resolution, "分辨率");
      await change(page, state, VIDEO, "duration_seconds", duration, "时长");
      await change(page, state, VIDEO, "model", STANDARD, "模型");
      await change(page, state, VIDEO, "model", VIDEO_FLASH, "模型");
      assert.equal(config(state, VIDEO).resolution, resolution);
      assert.equal(config(state, VIDEO).duration_seconds, duration);
      assert.deepEqual(config(state, ids.prompt), originalPrompt);
    }
    assert.deepEqual(state.latest.definition.edges.filter((item) =>
      baselineEdges.some((original) => original.id === item.id)), baselineEdges);
  });
  await check(checks[6], async () => {
    const before = structuredClone(state.latest.definition);
    const reads = state.reads;
    const revision = state.latest.revision;
    await page.reload({ waitUntil: "networkidle" });
    await selectNode(page, VIDEO);
    await expect(select(page, "模型")).toHaveValue(VIDEO_FLASH);
    await expect(select(page, "分辨率")).toHaveValue("720p");
    await expect(select(page, "时长")).toHaveValue("-1");
    assert(state.reads > reads, "Reload must GET the controlled saved pipeline");
    assert.deepEqual(state.latest.definition.edges, before.edges, "Reload must preserve ordered edges");
    for (const item of before.nodes) {
      assert.deepEqual(config(state, item.id), item.config, "Reload must preserve every saved node configuration");
    }
    assert.deepEqual(await renderedEdges(page), before.edges.map((item) => item.id).sort());
    await screenshot(page, viewport, "flash-restored", result);
    return { savedRevision: revision, readback: "Controlled browser autosave/reload, not backend persistence" };
  });
  await check(checks[8], async () => {
    for (const name of ["模型", "生成模式", "任务类型", "分辨率", "宽高比", "时长"]) {
      await reachable(select(page, name), viewport);
    }
    await reachable(page.getByRole("button", { name: "关闭详情栏", exact: true }), viewport);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <=
      document.documentElement.clientWidth + 1), "Page must not overflow horizontally");
    assert.equal(state.generationAttempts, 0);
    assert.deepEqual(state.blocked, []);
    assert.deepEqual(state.handlerErrors, []);
    return { hitTesting: true, pageOverflow: false, generationRequests: 0 };
  });
}

async function run(preparation) {
  const results = {
    status: "RUNNING", preparation, scope: "Actual AigcEditor with in-memory controlled API",
    startedAt: new Date().toISOString(), viewports: [], excluded, realGeneration: "NOT_RUN"
  };
  let browser;
  try {
    await mkdir(output, { recursive: true });
    browser = await chromium.launch({ headless: true });
    for (const viewport of viewports) {
      for (const capacity of [false, true]) {
        const fixture = fixtureFor(capacity ? 11 : 2);
        const state = stateFor(fixture);
        const result = {
          viewport: label(viewport), scenario: capacity ? "eleven-reference-switch" : "valid-defaults-and-restore",
          status: "RUNNING", checks: [], screenshots: []
        };
        results.viewports.push(result);
        const context = await browser.newContext({ viewport, ignoreHTTPSErrors: true, serviceWorkers: "block" });
        await installGuard(context, state);
        const page = await context.newPage();
        page.setDefaultTimeout(10_000);
        const pageErrors = [];
        const consoleErrors = [];
        page.on("pageerror", (error) => pageErrors.push(safeError(error)));
        page.on("console", (message) => {
          if (message.type() === "error") consoleErrors.push(safeError(new Error(message.text())));
        });
        const expectedChecks = capacity ? [checks[7]] : checks.filter((name) => name !== checks[7]);
        result.checks = expectedChecks.map((name) => ({ name, status: "NOT_RUN" }));
        const check = async (name, action) => {
          const item = result.checks.find((candidate) => candidate.name === name);
          assert(item);
          try {
            item.evidence = await action();
            item.status = "PASS";
          } catch (error) {
            item.status = "FAIL";
            item.error = safeError(error);
            throw error;
          }
        };
        try {
          await verify(page, state, viewport, capacity, result, check);
          assert.deepEqual(pageErrors, [], "Unexpected page runtime error");
          assert.deepEqual(consoleErrors, [], "Unexpected console error");
          assert.deepEqual(state.blocked, [], "Unexpected request blocked");
          assert.deepEqual(state.handlerErrors, [], "Controlled API handler failed");
          assert.equal(state.generationAttempts, 0, "No generation should be requested");
          result.status = "PASS";
        } catch (error) {
          result.status = "FAIL";
          result.error = safeError(error);
          await screenshot(page, viewport, capacity ? "capacity-failure" : "defaults-failure", result).catch(() => {});
        } finally {
          result.safety = {
            generationAttempts: state.generationAttempts, forwardedApiRequests: state.forwardedApiRequests,
            blocked: state.blocked, handlerErrors: state.handlerErrors, pageErrors, consoleErrors
          };
          result.autosave = { controlledSaves: state.saves.length, pipelineReads: state.reads };
          result.notRunChecks = result.checks.filter((item) => item.status === "NOT_RUN").map((item) => item.name);
          await context.close();
          await report("report.json", results);
        }
        console.log(`${result.viewport} ${result.scenario}: ${result.status}`);
      }
    }
    results.status = results.viewports.every((result) => result.status === "PASS")
      ? (subset ? "PARTIAL_PASS" : "PASS") : "FAIL";
  } catch (error) {
    results.status = "FAIL";
    results.error = safeError(error);
  } finally {
    if (browser) await browser.close();
    results.finishedAt = new Date().toISOString();
    await report("report.json", results);
    console.log(`Acceptance: ${results.status}; artifacts: ${output}`);
    if (results.status === "FAIL") process.exitCode = 1;
  }
}
