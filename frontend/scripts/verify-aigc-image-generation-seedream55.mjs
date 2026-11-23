import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { chromium, expect } from "@playwright/test";
import {
  PRO, FLASH, SEEDREAM55, PREFIX, ids, makeFixture, makePng,
  inspectFixturePng, mediaAsset, controlledRun, assertLegacyReadback, selfTestFixture
} from "./seedream55-acceptance-fixture.mjs";

// Task 5 only. Never send a Run to the backend or read another browser's session.
const help = `
Seedream 5.5 多视口受控验收（不启动/重启服务，不调用真实模型）
  node scripts/verify-aigc-image-generation-seedream55.mjs --prepare
  node scripts/verify-aigc-image-generation-seedream55.mjs --probe
  node scripts/verify-aigc-image-generation-seedream55.mjs --run --implementation-ready --controlled-api

--prepare（默认）：fixture/PNG/隔离自检与入口协议检查，不启动浏览器或创建画布。
--probe：现有真实验收页只读检查，写请求受控，不能作为完整验收 PASS。
--run：需要界面已就绪；默认 --controlled-api，无 Cookie/模型 API key。
  开发验收子路由直接挂载真实 AigcEditor，Pipeline CRUD/Run/assets 均受控。
  Pipeline 在脚本内存中跨页面 reload 保留；不创建数据库画布。
--real-api：可选真实隔离 Pipeline CRUD；Run/媒体仍受控，未认证时回退 controlled-api。
  若已有专用测试会话，可显式提供 AIGC_ACCEPTANCE_COOKIE 或
  AIGC_ACCEPTANCE_STORAGE_STATE（Playwright JSON 路径），不读取其他会话。
  FRONTEND_BASE_URL 未设置时检测 localhost:3000 的 HTTP/HTTPS
  BACKEND_BASE_URL 默认 http://127.0.0.1:8000
  PLAYWRIGHT_ARTIFACTS_PATH 默认 frontend/test-results/seedream55
  --viewport=390x844 可单独重跑一个视口；完整 PASS 必须三个视口均覆盖。

未覆盖：真实模型质量、Provider/SDK 序列化、TOS/后端 Alpha 转存、
真实执行缓存/冻结/重试、模板实例化、BBox 编辑及实际图层编辑/拆分执行。
`;
const args = new Set(process.argv.slice(2));
const frontend = localOrigin(process.env.FRONTEND_BASE_URL ??
  (args.has("--help") ? "https://localhost:3000" : await detectFrontend()));
const backend = localOrigin(process.env.BACKEND_BASE_URL ?? "http://127.0.0.1:8000");
const output = path.resolve(process.env.PLAYWRIGHT_ARTIFACTS_PATH ??
  path.join(import.meta.dirname, "../test-results/seedream55"));
const allViewports = [
  { width: 1440, height: 900 }, { width: 834, height: 1112 }, { width: 390, height: 844 }
];
const subset = [...args].find((arg) => arg.startsWith("--viewport="))?.split("=")[1];
const viewports = allViewports.filter((v) => !subset || label(v) === subset);
const excluded = [
  "真实模型质量及账号 Seedream 5.5 可用性",
  "后端 Provider/SDK background/output_format 序列化与 TOS 转存",
  "真实执行冻结、缓存、失败重试",
  "模板实例化、BBox 编辑、真实图层编辑及拆分执行"
];
const checkNames = [
  "旧节点兼容及字段/连线保留",
  "旧节点在真实界面按原操作加载",
  "节点面板及右键菜单只提供单一图片生成入口",
  "新建默认文生图/basic/5.0 Pro/2K/PNG及四操作",
  "5.5 基础模式和 RGBA 模式，PNG 固定且恢复基础保留 PNG",
  "切换 5.0 显示说明且不自动执行",
  "切换四操作保留提示词和参考图连线，显示不兼容",
  "编辑/拆分恢复基础及不支持操作时的模型变更说明",
  "自动保存与刷新恢复模式/模型/格式/连线",
  "受控文生图/图生图提交，basic/rgba 草稿契约",
  "透明预览 object-contain、原始尺寸和实际下载字节/Alpha",
  "三类面板无页面横向溢出且关键控件可达",
  "无意外执行/外部请求及页面运行时错误"
];

if (args.has("--help")) {
  console.log(help);
} else if (args.has("--run")) {
  assert(args.has("--implementation-ready"), "实现尚未确认就绪：最终运行必须显式指定 --implementation-ready");
  assert(viewports.length > 0, "不支持的视口");
  await finalRun();
} else if (args.has("--probe")) {
  await probe();
} else {
  await mkdir(output, { recursive: true });
  const preparation = {
    status: "PREPARED_NOT_RUN", fixtureSelfTest: selfTestFixture(),
    networkGuardSelfTest: await selfTestGuard(), frontend, backend,
    viewports: allViewports, plannedChecks: checkNames, required: [
      "实现 agent 确认界面及后端 definition 契约就绪",
      "现有 frontend:3000 服务可访问，不重启服务",
      "默认 controlled-api 无需登录凭证，不读取其他会话",
      "本机已有 Playwright Chromium；模型 API key 不需要"
    ],
    safety: [
      "独立浏览器上下文，无用户画布 ID 输入",
      "所有 Run 创建均在浏览器中返回受控结果，未知写请求 fail-closed",
      "默认所有 Pipeline CRUD 均在内存隔离；可选真实 CRUD 只清理本次新建画布",
      "受控图片含 Alpha=0/128/255，下载检查真实字节"
    ],
    saveEvidence: "默认浏览器保存受控；后端保存及模板契约另由 pytest 验证，本脚本不替代",
    excluded, finalCommand: "node scripts/verify-aigc-image-generation-seedream55.mjs --run --implementation-ready --controlled-api"
  };
  await writeReport("preparation.json", preparation);
  console.log(JSON.stringify(preparation, null, 2));
}

function localOrigin(value) {
  const url = new URL(value);
  assert(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname), "验收仅允许回环地址");
  assert(["http:", "https:"].includes(url.protocol));
  assert(!url.username && !url.password);
  return url.origin;
}

async function detectFrontend() {
  const check = (origin) => new Promise((resolve) => {
    const transport = origin.startsWith("https:") ? https : http;
    const request = transport.get(`${origin}/workspace/aigc/acceptance`, {
      ...(transport === https ? { rejectUnauthorized: false } : {})
    }, (response) => {
      const ok = response.statusCode >= 200 && response.statusCode < 400;
      response.resume();
      resolve(ok);
    });
    request.setTimeout(5000, () => request.destroy());
    request.on("error", () => resolve(false));
  });
  if (await check("http://localhost:3000")) return "http://localhost:3000";
  if (await check("https://localhost:3000")) return "https://localhost:3000";
  throw new Error("现有 frontend:3000 无可用 HTTP/HTTPS 响应；不会启动或重启服务");
}

function label(viewport) { return `${viewport.width}x${viewport.height}`; }
async function writeReport(name, report) {
  await mkdir(output, { recursive: true });
  await writeFile(path.join(output, name), JSON.stringify(report, null, 2));
}

async function loadTestCookies() {
  const cookieHeader = process.env.AIGC_ACCEPTANCE_COOKIE;
  const statePath = process.env.AIGC_ACCEPTANCE_STORAGE_STATE;
  assert(!(cookieHeader && statePath), "Cookie 与 storage state 仅选一种");
  if (cookieHeader) {
    return cookieHeader.split(";").map((entry) => {
      const index = entry.indexOf("=");
      assert(index > 0, "无效 Cookie");
      return { name: entry.slice(0, index).trim(), value: entry.slice(index + 1).trim() };
    });
  }
  if (!statePath) return [];
  const state = JSON.parse(await readFile(statePath, "utf8"));
  const cookies = (state.cookies ?? []).filter((cookie) =>
    ["localhost", "127.0.0.1", "::1"].includes(cookie.domain.replace(/^\./, "")) &&
    (cookie.expires === -1 || cookie.expires * 1000 > Date.now()));
  assert(cookies.length, "storage state 不含有效的回环地址测试 Cookie");
  return cookies.map(({ name, value }) => ({ name, value }));
}

async function backendApi(cookies, pathname, method = "GET", body) {
  assert(pathname.startsWith("/api/aigc/pipelines"), "仅允许 Pipeline CRUD");
  assert(!pathname.includes("/runs"), "Node 侧禁止真实 Run 请求");
  const response = await fetch(`${backend}${pathname}`, {
    method, redirect: "error",
    headers: {
      cookie: cookies.map(({ name, value }) => `${name}=${value}`).join("; "),
      "content-type": "application/json"
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(15_000)
  });
  assert(response.ok, `本地 Pipeline API ${method} 返回 ${response.status}（响应内容不输出）`);
  return response.status === 204 ? null : response.json();
}

async function finalRun() {
  const report = {
    status: "NOT_RUN", scope: "真实 AigcEditor + 默认全受控 Pipeline CRUD/Run/assets",
    startedAt: new Date().toISOString(), fixtureSelfTest: selfTestFixture(),
    networkGuardSelfTest: await selfTestGuard(), frontend, backend,
    viewports: [], cleanup: [], excluded,
    backendSaveVerification: "后端保存/模板契约另由 pytest 覆盖；本脚本未运行 pytest",
    providerCalls: "浏览器受控 Run 不转发后端；非后端 Provider 运行证据"
  };
  let browser;
  let cookies = [];
  let apiMode = "controlled";
  const owned = new Map();
  try {
    assert(!(args.has("--real-api") && args.has("--controlled-api")), "API 模式仅选一种");
    if (args.has("--real-api")) {
      cookies = await loadTestCookies();
      try {
        await backendApi(cookies, "/api/aigc/pipelines?page=1&page_size=1");
        apiMode = "real";
      } catch (error) {
        report.realApiFallback = safeError(error);
        cookies = [];
      }
    }
    report.apiMode = apiMode;
    report.browserSaveEvidence = apiMode === "controlled"
      ? "受控 Pipeline PUT/GET；内存跨 reload 保留，不代表后端保存"
      : "真实本地隔离 Pipeline PUT/GET";
    await mkdir(output, { recursive: true });
    browser = await chromium.launch({
      headless: true, downloadsPath: path.join(output, "downloads"),
      args: ["--disable-breakpad", "--disable-crash-reporter", "--ignore-certificate-errors"]
    });
    for (const viewport of viewports) {
      const fixture = makeFixture(label(viewport));
      const pipeline = apiMode === "controlled"
        ? makeControlledPipeline(fixture)
        : await backendApi(cookies, "/api/aigc/pipelines", "POST", {
          name: fixture.name, description: fixture.description, definition: fixture.definition
        });
      assert(pipeline.id && pipeline.name === fixture.name);
      owned.set(pipeline.id, fixture.name);
      const result = await verifyViewport(browser, viewport, cookies, pipeline, fixture, apiMode);
      report.viewports.push(result);
      await writeReport("report.json", report);
    }
    report.status = report.viewports.every((v) => v.status === "PASS")
      ? (viewports.length === 3 ? "PASS_SCOPED" : "PARTIAL")
      : "FAIL";
  } catch (error) {
    report.status = "BLOCKED";
    report.blocker = safeError(error);
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close();
    if (cookies) {
      for (const [id, name] of owned) {
        try {
          if (apiMode === "controlled") {
            report.cleanup.push({ id, status: "受控内存已随隔离浏览器上下文释放，无数据库写入" });
            continue;
          }
          const current = await backendApi(cookies, `/api/aigc/pipelines/${id}`);
          assert(current.name === name && name.startsWith(PREFIX), "清理所有权校验失败");
          await backendApi(cookies, `/api/aigc/pipelines/${id}`, "DELETE");
          report.cleanup.push({ id, status: "已删除本次隔离 Pipeline" });
        } catch (error) {
          report.cleanup.push({ id, status: "清理失败", error: safeError(error) });
          report.status = "FAIL";
          process.exitCode = 1;
        }
      }
    }
    report.finishedAt = new Date().toISOString();
    await writeReport("report.json", report);
    console.log(JSON.stringify({
      status: report.status, frontend, apiMode: report.apiMode,
      report: path.join(output, "report.json"), blocker: report.blocker,
      viewports: report.viewports.map((item) => ({
        viewport: item.viewport, status: item.status,
        passed: item.checks.filter((check) => check.status === "PASS").length,
        failures: item.checks.filter((check) => check.status === "FAIL"),
        notRunChecks: item.notRunChecks, blocked: item.blocked,
        handlerErrors: item.handlerErrors, pageErrors: item.pageErrors,
        consoleErrors: item.consoleErrors, downloadAttempt: item.downloadAttempt
      })),
      cleanup: report.cleanup, excluded
    }, null, 2));
  }
  if (!["PASS_SCOPED", "PARTIAL"].includes(report.status)) process.exitCode = 1;
}

function safeError(error) {
  // Assertions contain only labels/controlled fixture data, never Cookie values.
  return String(error.message ?? error).split("\n").slice(0, 8).join("\n")
    .replace(/https?:\/\/[^\s"'<>]+/g, "[URL]");
}

async function installGuard(context, state) {
  const allowedOrigins = new Set([frontend, backend, state.browserOrigin].filter(Boolean));
  await context.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const pathname = url.pathname;
    const json = (body, status = 200) => route.fulfill({
      status, contentType: "application/json", body: JSON.stringify(body)
    });
    try {
    if (url.origin === "http://127.0.0.1:7777" && pathname === "/event") {
      state.debugRequests += 1;
      return route.fulfill({ status: 204 });
    }
    if (!allowedOrigins.has(url.origin)) {
      state.blocked.push({ method, path: pathname, reason: "外部地址" });
      return route.abort("blockedbyclient");
    }
    const pipelinePath = `/api/aigc/pipelines/${state.pipeline.id}`;
    if (state.apiMode === "controlled") {
      if (pathname === "/api/auth/setup-status" && method === "GET") return json({ initialized: true });
      if (pathname === "/api/auth/me" && method === "GET") return json({
        id: `s55-user-${state.fixture.token}`, username: "acceptance",
        display_name: "受控验收", role: "admin", status: "active",
        must_change_password: false, created_at: "2026-11-18T00:00:00Z",
        updated_at: "2026-11-18T00:00:00Z", last_login_at: null
      });
      if (pathname === pipelinePath && method === "GET") {
        state.pipelineReads += 1;
        return state.deleted ? json({ code: "not_found" }, 404) : json(state.latest);
      }
      if (pathname === "/api/aigc/pipelines" && method === "POST") {
        const body = request.postDataJSON();
        assert.equal(body.name, state.fixture.name, "只能创建受控 fixture");
        state.latest = {
          ...makeControlledPipeline(state.fixture),
          description: body.description, definition: structuredClone(body.definition)
        };
        state.deleted = false;
        return json(state.latest, 201);
      }
      if (pathname === "/api/aigc/pipelines" && method === "GET") return json({
        items: [state.latest], page: 1, page_size: 100, total: 1
      });
      if (pathname === pipelinePath && method === "DELETE") {
        state.deleted = true;
        return route.fulfill({ status: 204 });
      }
    }
    if (pathname === `${pipelinePath}/runs`) {
      if (method === "GET") return json({
        items: [...state.runs.values()].map((detail) => detail.run).reverse(),
        page: 1, page_size: 100, total: state.runs.size
      });
      if (method === "POST" && state.expectedRunNode) {
        const body = request.postDataJSON();
        assert.equal(body.mode, "from_node", "只能受控运行指定节点");
        assert.equal(body.start_node_id, state.expectedRunNode);
        assert(state.latest.definition.nodes.some((n) => n.id === state.expectedRunNode));
        const assetId = `s55-${state.fixture.token}-result-${state.runs.size + 1}`;
        const source = state.latest.definition.nodes.find((n) => n.id === state.expectedRunNode);
        const rgba = source.config.generation_mode === "rgba";
        state.assets.set(assetId, mediaAsset(assetId, rgba));
        state.bytes.set(assetId, makePng(rgba));
        const detail = controlledRun(state.latest, state.expectedRunNode, state.runs.size + 1, assetId);
        state.runs.set(detail.run.id, detail);
        state.submissions.push({
          request: body, definition: structuredClone(state.latest.definition),
          runId: detail.run.id, assetId, interception: "未转发后端"
        });
        state.expectedRunNode = null;
        return json(detail, 201);
      }
    }
    const detail = [...state.runs.values()].find((item) =>
      pathname === `/api/aigc/runs/${item.run.id}`);
    if (detail && method === "GET") return json(detail);
    const assetId = pathname.match(/^\/api\/assets\/([^/]+)(?:\/content)?$/)?.[1];
    if (assetId && state.assets.has(assetId) && method === "GET") {
      if (!pathname.endsWith("/content")) return json(state.assets.get(assetId));
      const download = url.searchParams.get("download") === "1";
      state.assetReads.push({ assetId, download });
      return route.fulfill({
        status: 200, contentType: "image/png", body: state.bytes.get(assetId),
        headers: download ? { "content-disposition": `attachment; filename="${assetId}.png"` } : {}
      });
    }
    if (method === "GET" &&
        ["/api/assets", "/api/tools/assets", "/api/aigc/assets/images"].includes(pathname)) {
      return json([...state.assets.values()]);
    }
    if (pathname === pipelinePath && method === "PUT" && state.allowSave) {
      const body = request.postDataJSON();
      assert.equal(body.name, state.fixture.name, "不得保存到用户画布");
      if (state.apiMode === "controlled") {
        assert(!state.deleted, "已删除的受控画布不能保存");
        assert.equal(body.expected_revision, state.latest.revision, "受控保存 revision 必须匹配");
        state.latest = {
          ...state.latest, name: body.name, description: body.description,
          definition: structuredClone(body.definition), revision: state.latest.revision + 1,
          updated_at: new Date().toISOString()
        };
        state.saves.push({ revision: state.latest.revision, definition: structuredClone(body.definition) });
        return json(state.latest);
      }
      const response = await route.fetch({ maxRedirects: 0 });
      assert(response.ok(), `真实自动保存返回 ${response.status()}`);
      state.latest = await response.json();
      state.saves.push({
        revision: state.latest.revision, definition: structuredClone(body.definition)
      });
      return route.fulfill({ response });
    }
    if (pathname.startsWith("/api/") && !["GET", "HEAD", "OPTIONS"].includes(method)) {
      state.blocked.push({ method, path: pathname, reason: "未授权写入或执行" });
      return json({ code: "acceptance_blocked", message: "验收拦截了非预期写入" }, 409);
    }
    if (pathname.startsWith("/api/aigc/runs/")) {
      state.blocked.push({ method, path: pathname, reason: "非本次受控 Run" });
      return json({ code: "acceptance_blocked" }, 409);
    }
    if (state.apiMode === "controlled" && pathname.startsWith("/api/")) {
      state.blocked.push({ method, path: pathname, reason: "非受控 API，不访问其他会话数据" });
      return json({ code: "acceptance_blocked" }, 409);
    }
    return route.continue();
    } catch (error) {
      state.handlerErrors.push(safeError(error));
      return json({ code: "acceptance_handler_error" }, 409);
    }
  });
}

function makeControlledPipeline(fixture) {
  const now = new Date().toISOString();
  return {
    id: `s55-controlled-pipeline-${fixture.token}`, name: fixture.name,
    description: fixture.description, definition: structuredClone(fixture.definition),
    revision: 1, source_template_id: null, source_template_revision: null,
    latest_run_status: null, thumbnail_asset_id: null, thumbnail: null,
    created_at: now, updated_at: now
  };
}

function makeState(pipeline, fixture, allowSave, apiMode = "controlled") {
  const assets = new Map(fixture.assetIds.map((id) => [id, mediaAsset(id)]));
  return {
    pipeline, fixture, latest: pipeline, allowSave, assets, apiMode, pipelineReads: 0,
    bytes: new Map(fixture.assetIds.map((id) => [id, makePng(false)])),
    runs: new Map(), submissions: [], saves: [], assetReads: [],
    blocked: [], handlerErrors: [], debugRequests: 0, expectedRunNode: null
  };
}

async function startControlledProxy(state) {
  const sockets = new Set();
  const listener = (request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    if (url.pathname.startsWith("/api/")) {
      const id = url.pathname.match(/^\/api\/assets\/([^/]+)\/content$/)?.[1];
      if (request.method === "GET" && id && state.bytes.has(id)) {
        const bytes = state.bytes.get(id);
        state.assetReads.push({ assetId: id, download: true, transport: "原生下载回环代理" });
        response.writeHead(200, {
          "content-type": "image/png", "content-length": bytes.length,
          "content-disposition": `attachment; filename="${id}.png"`
        });
        response.end(bytes);
      } else {
        state.blocked.push({ method: request.method, path: url.pathname, reason: "代理阻断非受控 API" });
        response.writeHead(409, { "content-type": "application/json" });
        response.end('{"code":"acceptance_blocked"}');
      }
      return;
    }
    if (!["GET", "HEAD"].includes(request.method)) {
      response.writeHead(405);
      response.end();
      return;
    }
    const target = new URL(url.pathname + url.search, frontend);
    const transport = target.protocol === "https:" ? https : http;
    const headers = { ...request.headers, host: target.host };
    delete headers.cookie;
    delete headers.authorization;
    const upstream = transport.request(target, {
      method: request.method, headers,
      ...(transport === https ? { rejectUnauthorized: false } : {})
    }, (source) => {
      response.writeHead(source.statusCode, source.headers);
      source.pipe(response);
    });
    upstream.on("error", () => { response.writeHead(502); response.end(); });
    request.on("aborted", () => upstream.destroy());
    upstream.end();
  };
  const secure = frontend.startsWith("https:");
  const server = secure
    ? https.createServer({
      key: await readFile(path.join(import.meta.dirname, "../.certificates/localhost-key.pem")),
      cert: await readFile(path.join(import.meta.dirname, "../.certificates/localhost.pem"))
    }, listener)
    : http.createServer(listener);
  server.on("upgrade", (request, socket, head) => {
    const target = new URL(request.url, frontend);
    if (!target.pathname.startsWith("/_next/")) { socket.destroy(); return; }
    const transport = secure ? https : http;
    const upstream = transport.request(target, {
      headers: { ...request.headers, host: target.host },
      ...(secure ? { rejectUnauthorized: false } : {})
    });
    upstream.on("upgrade", (source, remote, remoteHead) => {
      sockets.add(remote);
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
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    origin: `${secure ? "https" : "http"}://localhost:${server.address().port}`,
    close: () => new Promise((resolve) => {
      server.close(resolve);
      for (const socket of sockets) socket.destroy();
    })
  };
}

async function verifyViewport(browser, viewport, cookies, pipeline, fixture, apiMode) {
  const result = {
    viewport: label(viewport), pipelineId: pipeline.id, status: "RUNNING",
    checks: checkNames.map((name) => ({ name, status: "NOT_RUN" }))
  };
  const context = await browser.newContext({
    viewport, acceptDownloads: true, ignoreHTTPSErrors: true, serviceWorkers: "block"
  });
  for (const origin of new Set([frontend, backend])) {
    await context.addCookies(cookies.map((cookie) => ({ ...cookie, url: origin })));
  }
  const state = makeState(pipeline, fixture, true, apiMode);
  const proxy = apiMode === "controlled" ? await startControlledProxy(state) : null;
  state.browserOrigin = proxy?.origin ?? frontend;
  result.pageSource = { frontend, browserOrigin: state.browserOrigin, proxy: "真实 Next 页面原样转发，无模拟组件" };
  let baselineEdges;
  const readPipeline = () => apiMode === "controlled"
    ? Promise.resolve(structuredClone(state.latest))
    : backendApi(cookies, `/api/aigc/pipelines/${pipeline.id}`);
  await installGuard(context, state);
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const pageErrors = [];
  const consoleErrors = [];
  const networkFailures = [];
  page.on("requestfailed", (request) => networkFailures.push({
    path: new URL(request.url()).pathname, error: request.failure()?.errorText
  }));
  page.on("pageerror", (error) => pageErrors.push(safeError(error)));
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(safeError(new Error(message.text())));
  });
  const check = async (name, action) => {
    const item = result.checks.find((entry) => entry.name === name);
    assert(item, "检查名称必须在验收清单中");
    try {
      const evidence = await action();
      item.status = "PASS";
      if (evidence) item.evidence = evidence;
    } catch (error) {
      item.status = "FAIL";
      item.error = safeError(error);
      throw error;
    }
  };
  try {
    const url = apiMode === "controlled"
      ? `${state.browserOrigin}/workspace/aigc/acceptance/seedream55?pipelineId=${pipeline.id}`
      : `${frontend}/workspace/aigc/pipelines/${pipeline.id}`;
    await page.goto(url, { waitUntil: "networkidle" });
    await page.getByTestId("aigc-editor-header").waitFor({ timeout: 30_000 });
    await expect(page.getByTestId("aigc-autosave-status")).toHaveAttribute("aria-label", /已保存/);
    await check("旧节点在真实界面按原操作加载", async () => {
      await selectNode(page, ids.legacyText);
      await pressedOperation(page, "文生图");
      await selectNode(page, ids.legacyImage);
      await pressedOperation(page, "图生图");
      await expect(page.getByRole("textbox", { name: "节点名称", exact: true }))
        .toHaveValue("旧图生图保留名称");
    });
    await check("节点面板及右键菜单只提供单一图片生成入口", async () => {
      await closeInspector(page);
      const palette = page.getByTestId("aigc-node-palette");
      if (!(await palette.isVisible())) {
        await page.getByRole("button", { name: /^(打开节点库|打开节点面板)$/ }).click();
      }
      await expect(palette.getByRole("button", { name: "图片生成", exact: true })).toHaveCount(1);
      await expect(palette.getByRole("button", { name: /^(文生图|图生图|Seedream 图片模型)$/ })).toHaveCount(0);
      await reachable(palette.getByRole("button", { name: "图片生成", exact: true }), viewport);
      const beforeIds = state.latest.definition.nodes.map((n) => n.id);
      await palette.getByRole("button", { name: "图片生成", exact: true }).click();
      const added = page.locator(".react-flow__node");
      result.newNodeId = await added.evaluateAll((elements, before) =>
        elements.map((element) => element.getAttribute("data-id")).find((id) => !before.includes(id)), beforeIds);
      assert(result.newNodeId, "真实新增节点应出现在画布");
      await expect(page.getByTestId("aigc-autosave-status"))
        .toHaveAttribute("aria-label", /草稿无效.*提示词/);
      result.newNodeDraftEvidence = "未连接提示词时草稿无效，不伪造自动保存";
      const hide = page.getByRole("button", { name: "隐藏节点库", exact: true });
      if (await hide.isVisible()) await hide.click();
      const closePanel = page.getByRole("button", { name: "关闭节点面板", exact: true });
      if (await closePanel.isVisible()) await closePanel.click();
      await connectPrompt(page, state, result.newNodeId);
      await expect.poll(() => state.latest.definition.nodes.length).toBe(beforeIds.length + 1);
      await openPicker(page);
      const picker = page.getByTestId("aigc-canvas-node-picker");
      await expect(picker.getByText("图片生成", { exact: true })).toHaveCount(1);
      await expect(picker.getByText(/^(文生图|图生图|Seedream 图片模型)$/)).toHaveCount(0);
      await inside(picker, viewport);
      await page.getByRole("textbox", { name: "搜索节点", exact: true }).press("Escape");
    });
    await check("旧节点兼容及字段/连线保留", async () => {
      const readback = await readPipeline();
      assertLegacyReadback(readback.definition, fixture.definition);
      state.latest = readback;
      baselineEdges = structuredClone(readback.definition.edges);
      return {
        legacyText: "text_to_image → image_to_image/text_to_image/basic",
        legacyImage: "缺 operation → image_to_image/basic", schemaVersion: 2,
        source: apiMode === "controlled" ? "旧定义加载后真实 UI 的受控保存请求" : "真实本地 API 回读"
      };
    });
    await check("新建默认文生图/basic/5.0 Pro/2K/PNG及四操作", async () => {
      const node = state.latest.definition.nodes.find((n) => n.id === result.newNodeId);
      assert.equal(node.type, "image_to_image");
      assert.equal(node.config.operation, "text_to_image");
      assert.equal(node.config.generation_mode, "basic");
      assert.equal(node.config.model, PRO);
      assert.equal(node.config.size, "2K");
      assert.equal(node.config.format, "png");
      assert.equal(node.config.aspect_ratio, "1:1");
      await selectNode(page, result.newNodeId);
      for (const operation of ["文生图", "图生图", "图片编辑", "图层拆分"]) {
        await reachable(operationButton(page, operation), viewport);
      }
      await pressedOperation(page, "文生图");
    });
    await selectNode(page, ids.legacyText);
    await check("5.5 基础模式和 RGBA 模式，PNG 固定且恢复基础保留 PNG", async () => {
      await setModel(page, state, SEEDREAM55);
      await setMode(page, state, "basic");
      await expectMode(page, "基础生图");
      await setMode(page, state, "rgba");
      const config = savedConfig(state, ids.legacyText);
      assert.equal(config.generation_mode, "rgba");
      assert.equal(config.format, "png");
      const format = page.getByTestId("aigc-inspector").getByRole("combobox", { name: /^输出格式/ });
      if (await format.count()) {
        await expect(format).toHaveValue("png");
        await expect(format.locator("option:checked")).toHaveText("PNG（RGBA 模式固定）");
        await reachable(format, viewport);
        assert(await format.isDisabled() ||
          !(await format.locator('option[value="jpeg"]').count()), "RGBA 不得选 JPEG");
      } else {
        await expect(page.getByText("PNG（RGBA 模式固定）", { exact: false }).first()).toBeVisible();
      }
      await screenshot(page, viewport, "rgba-config");
      await setMode(page, state, "basic");
      assert.equal(savedConfig(state, ids.legacyText).format, "png");
      if (await format.count()) await expect(format).toBeEnabled();
    });
    await check("切换 5.0 显示说明且不自动执行", async () => {
      for (const model of [PRO, FLASH]) {
        await setModel(page, state, SEEDREAM55);
        await setMode(page, state, "rgba");
        await setModel(page, state, model);
        assert.equal(savedConfig(state, ids.legacyText).generation_mode, "basic");
        await expect(page.getByTestId("aigc-inspector").getByText(/生图模式已恢复基础生图|RGBA.*(基础|恢复|切回)/).first()).toBeVisible();
        await expect(page.getByTestId("aigc-inspector").getByText("RGBA 生图需要 Seedream 5.5", { exact: false }).first()).toBeVisible();
      }
      assert.equal(state.submissions.length, 0);
    });
    await check("切换四操作保留提示词和参考图连线，显示不兼容", async () => {
      await selectNode(page, ids.legacyImage);
      const baseline = structuredClone(state.latest.definition.edges);
      for (const name of ["文生图", "图片编辑", "图层拆分", "图生图"]) {
        await operationButton(page, name).click();
        await pressedOperation(page, name);
        assert.deepEqual(await renderedEdgeIds(page), baseline.map((edge) => edge.id).sort());
        const prompt = state.latest.definition.nodes.find((n) => n.id === ids.prompt).config;
        assert.deepEqual(prompt, fixture.definition.nodes.find((n) => n.id === ids.prompt).config);
        if (name === "文生图") {
          await expect(page.getByTestId("aigc-inspector").getByText(/不兼容|不消费|不接收|请断开|不适用/).first()).toBeVisible();
        }
      }
      await expect(page.getByTestId("aigc-autosave-status")).toHaveAttribute("aria-label", /已保存/);
      assert.equal(state.submissions.length, 0);
      return { edgeIds: baseline.map((edge) => edge.id), incompatibleDrafts: "保持连线并显示校验，不要求无效草稿 PUT" };
    });
    await check("编辑/拆分恢复基础及不支持操作时的模型变更说明", async () => {
      for (const operation of ["图片编辑", "图层拆分"]) {
        await setModel(page, state, SEEDREAM55);
        await setMode(page, state, "rgba");
        await operationButton(page, operation).click();
        await pressedOperation(page, operation);
        await expect(modelSelect(page)).toHaveValue(PRO);
        assert.equal(await modeControl(page, "RGBA 生图").count(), 0, "编辑/拆分不显示 RGBA 控件");
        await expect(page.getByTestId("aigc-inspector").getByText(/(已|切|恢复|调整).*(基础|5.0)|5.0.*(已|切|调整)/).first()).toBeVisible();
        await saveAction(page, state, () => operationButton(page, "图生图").click(), true);
        assert.equal(savedConfig(state, ids.legacyImage).generation_mode, "basic");
      }
    });
    await check("自动保存与刷新恢复模式/模型/格式/连线", async () => {
      await selectNode(page, ids.legacyText);
      await setModel(page, state, SEEDREAM55);
      await setMode(page, state, "rgba");
      const saved = await readPipeline();
      assert.equal(saved.definition.schemaVersion, 2);
      assert.deepEqual(saved.definition.edges, baselineEdges);
      const before = saved.definition.nodes.find((n) => n.id === ids.legacyText).config;
      const readsBefore = state.pipelineReads;
      await page.reload({ waitUntil: "networkidle" });
      await selectNode(page, ids.legacyText);
      await expectMode(page, "RGBA 生图");
      await expect(modelSelect(page)).toHaveValue(SEEDREAM55);
      const restored = await readPipeline();
      assert.deepEqual(restored.definition.nodes.find((n) => n.id === ids.legacyText).config, before);
      if (apiMode === "controlled") assert(state.pipelineReads > readsBefore, "reload 必须重新 GET 受控保存的 Pipeline");
      state.latest = restored;
      return { savedRevision: saved.revision, restoredRevision: restored.revision,
        browserSave: apiMode === "controlled" ? "受控 API 保存/恢复" : "真实本地 API 保存/恢复" };
    });
    await check("受控文生图/图生图提交，basic/rgba 草稿契约", async () => {
      for (const nodeId of [ids.legacyText, ids.legacyImage]) {
        await selectNode(page, nodeId);
        if (savedConfig(state, nodeId).model !== SEEDREAM55) {
          await setModel(page, state, SEEDREAM55);
        }
        for (const mode of ["basic", "rgba"]) {
          await selectNode(page, nodeId);
          await setMode(page, state, mode);
          await submitControlled(page, state, nodeId);
          const captured = state.submissions.at(-1);
          const config = captured.definition.nodes.find((n) => n.id === nodeId).config;
          assert.equal(config.model, SEEDREAM55);
          assert.equal(config.generation_mode, mode);
          assert.equal(config.operation, nodeId === ids.legacyText ? "text_to_image" : "image_to_image");
          const references = captured.definition.edges.filter((e) => e.targetNodeId === nodeId && e.targetHandle === "image");
          assert.deepEqual(references.map((e) => e.sourceNodeId),
            nodeId === ids.legacyText ? [] : [ids.reference1, ids.reference2]);
          if (mode === "rgba") assert.equal(config.format, "png");
        }
      }
      return { interceptedRuns: state.submissions.length,
        boundary: "只验证 UI 保存配置及指定节点 Run POST，非 Provider 参数映射证据" };
    });
    await check("透明预览 object-contain、原始尺寸和实际下载字节/Alpha", async () => {
      const captured = state.submissions.at(-1);
      await selectNode(page, ids.legacyImage);
      await page.getByTestId("aigc-inspector").getByRole("tab", { name: "结果", exact: true }).click();
      const inspector = page.getByTestId("aigc-inspector");
      const image = inspector.locator("img").first();
      await expect(image).toBeVisible();
      await expect.poll(() => image.evaluate((img) => img.complete && img.naturalWidth > 0)).toBe(true);
      const preview = await image.evaluate((img) => ({
        objectFit: getComputedStyle(img).objectFit,
        width: img.naturalWidth, height: img.naturalHeight,
        renderedWidth: img.getBoundingClientRect().width,
        renderedHeight: img.getBoundingClientRect().height
      }));
      assert.equal(preview.objectFit, "contain");
      assert.equal(preview.width, 64);
      assert.equal(preview.height, 32);
      const link = inspector.getByRole("link", { name: "下载图片", exact: true }).first();
      await reachable(link, viewport);
      result.downloadAttempt = {
        href: await link.getAttribute("href"), filename: await link.getAttribute("download"), preview
      };
      const event = page.waitForEvent("download", { timeout: 15_000 });
      await link.click();
      const download = await event;
      assert.equal(await download.failure(), null);
      const downloadPath = path.join(output, `${label(viewport)}-alpha.png`);
      await download.saveAs(downloadPath);
      const bytes = await readFile(downloadPath);
      assert.deepEqual(bytes, state.bytes.get(captured.assetId), "实际下载应保持原 PNG 字节");
      const pixelEvidence = inspectFixturePng(bytes);
      assert.deepEqual(pixelEvidence.alpha, [0, 128, 255]);
      await screenshot(page, viewport, "transparent-preview");
      return { preview, download: pixelEvidence, scope: "受控媒体响应到真实 UI 下载，非 TOS 转存" };
    });
    await check("三类面板无页面横向溢出且关键控件可达", async () => {
      await assertPageWidth(page);
      await inside(page.getByTestId("aigc-inspector"), viewport);
      await reachable(page.getByRole("button", { name: "关闭详情栏", exact: true }), viewport);
      await selectNode(page, ids.legacyText);
      for (const name of ["文生图", "图生图", "图片编辑", "图层拆分"]) {
        await reachable(operationButton(page, name), viewport);
      }
      await reachable(modelSelect(page), viewport);
      await reachable(modeControl(page, "RGBA 生图"), viewport);
      await closeInspector(page);
      await openPicker(page);
      await inside(page.getByTestId("aigc-canvas-node-picker"), viewport);
      await assertPageWidth(page);
      await screenshot(page, viewport, "node-picker");
      await page.getByRole("textbox", { name: "搜索节点", exact: true }).press("Escape");
      return { pageOverflow: false, hitTesting: "控件滚动至可见后检查视口及 elementFromPoint" };
    });
    await check("无意外执行/外部请求及页面运行时错误", async () => {
      assert.deepEqual(state.blocked, []);
      assert.deepEqual(state.handlerErrors, []);
      assert.deepEqual(pageErrors, []);
      assert.deepEqual(consoleErrors, []);
      return { blocked: state.blocked, pageErrors, consoleErrors, realRunRequestsForwarded: 0 };
    });
    result.status = "PASS";
  } catch (error) {
    result.status = "FAIL";
    result.error = safeError(error);
    await screenshot(page, viewport, "failure").catch(() => {});
  } finally {
    result.saves = state.saves.map(({ revision, definition }) => ({
      revision, nodeIds: definition.nodes.map((node) => node.id)
    }));
    result.visibleNodeIds = await page.locator(".react-flow__node").evaluateAll((elements) =>
      elements.map((element) => element.getAttribute("data-id"))).catch(() => []);
    result.apiMode = apiMode;
    result.pipelineReads = state.pipelineReads;
    result.submissions = state.submissions.map(({ request, runId, assetId }) => ({ request, runId, assetId }));
    result.blocked = state.blocked;
    result.handlerErrors = state.handlerErrors;
    result.assetReads = state.assetReads;
    result.pageErrors = pageErrors;
    result.networkFailures = networkFailures;
    result.consoleErrors = consoleErrors;
    result.notRunChecks = result.checks.filter((entry) => entry.status === "NOT_RUN").map((entry) => entry.name);
    result.notCoveredAfterFailure = result.status === "FAIL" ? "首个失败后的步骤未运行，不能视为通过" : null;
    await context.close();
    if (proxy) await proxy.close();
  }
  return result;
}

function savedConfig(state, nodeId) {
  return state.latest.definition.nodes.find((node) => node.id === nodeId).config;
}
function operationButton(page, name) {
  return page.getByTestId("aigc-inspector").getByRole("button", { name, exact: true });
}
function modelSelect(page) {
  return page.getByTestId("aigc-inspector").getByRole("combobox", { name: /^模型/ });
}
async function setModel(page, state, model) {
  const select = modelSelect(page);
  if (await select.inputValue() !== model) {
    assert(await select.locator(`option[value="${model}"]`).count(), `当前操作的模型选项必须包含 ${model}`);
    await saveAction(page, state, () => select.selectOption(model));
  }
  await expect(select).toHaveValue(model);
}
async function pressedOperation(page, name) {
  await expect(operationButton(page, name)).toHaveAttribute("aria-pressed", "true");
}
function modeControl(page, name) {
  return page.getByTestId("aigc-inspector").getByRole("button", { name, exact: true });
}
async function expectMode(page, name) {
  const select = page.getByLabel("生图模式", { exact: true });
  if (await select.count() && await select.evaluate((e) => e.tagName === "SELECT")) {
    await expect(select).toHaveValue(name === "RGBA 生图" ? "rgba" : "basic");
  } else {
    await expect(modeControl(page, name)).toHaveAttribute("aria-pressed", "true");
  }
}
async function setMode(page, state, value) {
  const select = page.getByLabel("生图模式", { exact: true });
  const name = value === "rgba" ? "RGBA 生图" : "基础生图";
  if (await select.count() && await select.evaluate((e) => e.tagName === "SELECT")) {
    if (await select.inputValue() !== value) await saveAction(page, state, () => select.selectOption(value));
  } else {
    const button = modeControl(page, name);
    if (await button.getAttribute("aria-pressed") !== "true") {
      await saveAction(page, state, () => button.click());
    }
  }
  await expectMode(page, name);
}
async function closeInspector(page) {
  const close = page.getByRole("button", { name: "关闭详情栏", exact: true });
  if (await close.isVisible()) await close.click();
}
async function selectNode(page, nodeId) {
  await closeInspector(page);
  const fit = page.locator(".react-flow__controls-fitview");
  if (await fit.isVisible()) await fit.click();
  const node = page.locator(`.react-flow__node[data-id="${nodeId}"]`);
  await node.waitFor();
  await node.click({ position: { x: 15, y: 15 } });
  await page.getByTestId("aigc-inspector").waitFor({ state: "visible" });
  await page.getByTestId("aigc-inspector").getByRole("tab", { name: "配置", exact: true }).click();
}
async function saveAction(page, state, action, fromInvalidDraft = false) {
  if (!fromInvalidDraft) {
    await expect(page.getByTestId("aigc-autosave-status")).toHaveAttribute("aria-label", /已保存/);
  }
  const response = page.waitForResponse((r) =>
    r.request().method() === "PUT" &&
    new URL(r.url()).pathname === `/api/aigc/pipelines/${state.pipeline.id}`, { timeout: 15_000 });
  // Observe the rejection even if the UI action itself fails.
  response.catch(() => {});
  await action();
  const saved = await response;
  assert(saved.ok(), "真实自动保存应成功");
  await expect(page.getByTestId("aigc-autosave-status")).toHaveAttribute("aria-label", /已保存/);
}
async function submitControlled(page, state, nodeId) {
  state.expectedRunNode = nodeId;
  const response = page.waitForResponse((r) => r.request().method() === "POST" &&
    new URL(r.url()).pathname === `/api/aigc/pipelines/${state.pipeline.id}/runs`, { timeout: 15_000 });
  response.catch(() => {});
  await page.getByRole("button", { name: "从此节点运行", exact: true }).click();
  assert((await response).ok(), "受控 Run 应成功");
  await expect.poll(() => state.expectedRunNode).toBe(null);
  const inspector = page.getByTestId("aigc-inspector");
  await expect(inspector.getByRole("tab", { name: "运行", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(inspector.getByText(`Run #${state.submissions.length}`, { exact: true })).toBeVisible();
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
    throw new Error("未找到可右键的空白画布位置");
  });
  await pane.click({ button: "right", position: point });
  await page.getByTestId("aigc-canvas-node-picker").waitFor();
}
async function renderedEdgeIds(page) {
  return page.locator(".react-flow__edge").evaluateAll((elements) =>
    elements.map((element) => element.getAttribute("data-id")).sort());
}
async function connectPrompt(page, state, targetNodeId) {
  await closeInspector(page);
  await page.locator(".react-flow__controls-fitview").click();
  const source = page.locator(`.react-flow__node[data-id="${ids.prompt}"] .react-flow__handle.source[data-handleid="text"]`);
  const target = page.locator(`.react-flow__node[data-id="${targetNodeId}"] .react-flow__handle.target[data-handleid="prompt"]`);
  await saveAction(page, state, async () => {
    const from = await source.boundingBox();
    const to = await target.boundingBox();
    assert(from && to, "真实连线端口必须可见");
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 12 });
    await page.mouse.up();
  }, true);
  assert(state.latest.definition.edges.some((edge) => edge.sourceNodeId === ids.prompt &&
    edge.targetNodeId === targetNodeId && edge.targetHandle === "prompt"), "真实拖动应创建提示词连线");
}
async function inside(locator, viewport) {
  const box = await locator.boundingBox();
  assert(box && box.x >= -1 && box.y >= -1 &&
    box.x + box.width <= viewport.width + 1 && box.y + box.height <= viewport.height + 1,
  "元素应位于视口内");
}
async function reachable(locator, viewport) {
  await expect(locator).toBeVisible();
  await locator.scrollIntoViewIfNeeded();
  await inside(locator, viewport);
  assert(await locator.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    return hit === element || element.contains(hit);
  }), "控件中心不能被遮挡");
}
async function assertPageWidth(page) {
  assert(await page.evaluate(() => document.documentElement.scrollWidth <=
    document.documentElement.clientWidth + 1), "页面不能横向溢出");
}
async function screenshot(page, viewport, suffix) {
  await mkdir(output, { recursive: true });
  await page.screenshot({ path: path.join(output, `${label(viewport)}-${suffix}.png`), fullPage: true });
}

async function probe() {
  const browser = await chromium.launch({ headless: true });
  const fixture = makeFixture("只读探测");
  // Existing development route renders the actual AigcEditor, not a simulated component.
  const pipeline = { id: "acceptance-materialized-output", name: fixture.name, definition: fixture.definition };
  const state = makeState(pipeline, fixture, false);
  const context = await browser.newContext({
    serviceWorkers: "block", viewport: allViewports[0], ignoreHTTPSErrors: true
  });
  await installGuard(context, state);
  await context.route("**/api/auth/me", (route) => route.fulfill({
    contentType: "application/json", body: JSON.stringify({
      id: "s55-readonly-probe", username: "acceptance", display_name: "只读探测",
      role: "admin", status: "active", must_change_password: false
    })
  }));
  const page = await context.newPage();
  const report = { status: "PROBE_ONLY_NOT_ACCEPTANCE", writesForwarded: 0 };
  try {
    await page.goto(`${frontend}/workspace/aigc/acceptance?scenario=materialized-output`,
      { waitUntil: "networkidle" });
    await page.getByTestId("aigc-editor-header").waitFor({ timeout: 30_000 });
    await selectNode(page, "image-model");
    const inspector = page.getByTestId("aigc-inspector");
    report.operations = await inspector.getByRole("button").allTextContents();
    const model = modelSelect(page);
    report.models = await model.locator("option").evaluateAll((elements) =>
      elements.map((element) => ({ label: element.textContent, value: element.value })));
    report.readiness = {
      textOperation: report.operations.some((text) => text.trim() === "文生图"),
      seedream55: report.models.some((option) => option.value === SEEDREAM55)
    };
    report.readySignal = "仅界面探测；仍需实现 agent 的明确就绪确认";
  } catch (error) {
    report.error = safeError(error);
    process.exitCode = 1;
  } finally {
    report.blocked = state.blocked;
    await context.close();
    await browser.close();
    await writeReport("probe.json", report);
    console.log(JSON.stringify(report, null, 2));
  }
}

async function selfTestGuard() {
  const fixture = makeFixture("安全工具自检");
  const pipeline = {
    id: `s55-self-test-${fixture.token}`, revision: 1, name: fixture.name,
    definition: fixture.definition
  };
  const state = makeState(pipeline, fixture, true);
  let handler;
  await installGuard({ route: async (_pattern, callback) => { handler = callback; } }, state);
  const exercise = async (url, method = "GET", body = {}) => {
    let outcome;
    await handler({
      request: () => ({ url: () => url, method: () => method, postDataJSON: () => body }),
      fulfill: async (response) => { outcome = { kind: "fulfilled", ...response }; },
      abort: async () => { outcome = { kind: "blocked" }; },
      continue: async () => { outcome = { kind: "forwarded-read" }; },
      fetch: async () => { throw new Error("安全自检中禁止真实网络写入"); }
    });
    return outcome;
  };
  assert.equal((await exercise("https://provider.invalid/api/v3/images/generations", "POST")).kind, "blocked");
  assert.equal((await exercise(`${backend}/api/generate`, "POST")).status, 409);
  assert.equal((await exercise(`${backend}/api/aigc/pipelines/user-canvas`, "PUT")).status, 409);
  assert.equal((await exercise(`${backend}/api/aigc/pipelines/${pipeline.id}/runs`, "POST")).status, 409);
  state.expectedRunNode = ids.legacyText;
  const run = await exercise(`${backend}/api/aigc/pipelines/${pipeline.id}/runs`, "POST",
    { mode: "from_node", start_node_id: ids.legacyText });
  assert.equal(run.status, 201);
  assert.equal(state.submissions.length, 1);
  const assetId = state.submissions[0].assetId;
  const download = await exercise(`${backend}/api/assets/${assetId}/content?download=1`);
  assert.deepEqual(download.body, state.bytes.get(assetId));
  assert.equal(state.handlerErrors.length, 0);
  const savedDefinition = structuredClone(pipeline.definition);
  savedDefinition.nodes[0].config.text = "受控保存自检";
  const save = await exercise(`${backend}/api/aigc/pipelines/${pipeline.id}`, "PUT", {
    name: fixture.name, description: fixture.description,
    expected_revision: 1, definition: savedDefinition
  });
  assert.equal(save.status, 200);
  const readback = await exercise(`${backend}/api/aigc/pipelines/${pipeline.id}`);
  assert.deepEqual(JSON.parse(readback.body).definition, savedDefinition);
  assert.equal(JSON.parse(readback.body).revision, 2);
  assert.equal((await exercise(`${backend}/api/aigc/pipelines/${pipeline.id}`, "DELETE")).status, 204);
  assert.equal((await exercise(`${backend}/api/aigc/pipelines/${pipeline.id}`)).status, 404);
  return {
    status: "工具自检通过，非产品验收",
    blockedExternalProvider: true, blockedUnknownGeneration: true,
    blockedUserCanvasWrite: true, blockedUnarmedRun: true,
    controlledRunNotForwarded: true, controlledDownloadBytes: true,
    controlledSaveReadback: true, controlledDelete: true
  };
}
