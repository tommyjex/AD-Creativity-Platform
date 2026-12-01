import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { chromium, expect } from "@playwright/test";
import { MODEL_ID, IMAGE_IDS, VIDEO_ID, makeFixture, mediaAsset, makePng, node, SRT, mockSuccess } from "./model-configuration-acceptance-fixture.mjs";

// Load a read-only snapshot of the existing fail-closed transport, never its runner.
const originalPath = path.join(import.meta.dirname, "verify-aigc-model-configuration.mjs");
const original = await readFile(originalPath, "utf8");
const output = process.env.PLAYWRIGHT_ARTIFACTS_PATH ?? "/tmp/model-node-browser/interactions-v2";
await mkdir(output, { recursive: true });
const clip = path.join(output, "native-controls-test.webm");
execFileSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i",
  "testsrc2=size=640x360:rate=24", "-t", "12", "-an", "-c:v", "libvpx", "-b:v", "500k", clip]);
const videoBytes = await readFile(clip);
const probe = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_streams", "-of", "json", clip], { encoding: "utf8" }));
let shared = original.slice(0, original.indexOf("async function prepare()"));
shared = shared.slice(0, shared.indexOf('if (args.has("--help"))')) +
  shared.slice(shared.indexOf("function localOrigin"));
shared = shared.replace(/from "@playwright\/test"/g, `from "${import.meta.resolve("@playwright/test")}"`)
  .replace('from "./model-configuration-acceptance-fixture.mjs"', `from "${pathToFileURL(path.join(import.meta.dirname, "model-configuration-acceptance-fixture.mjs"))}"`)
  .replace(/const videoBytes = .*;\n/, `const videoBytes = await readFile(${JSON.stringify(clip)});\n`);
shared += original.slice(original.indexOf("function floating(page)"), original.indexOf("async function mediaCheck"));
shared += "\nexport { stateFor, startProxy, installGuard, floating, canvasNode, outsidePoint, reachable, closeInspector };";
const { stateFor, startProxy, installGuard, floating, canvasNode, outsidePoint, reachable, closeInspector } =
  await import(`data:text/javascript;base64,${Buffer.from(shared).toString("base64")}`);
const viewports = [{ width: 1440, height: 900 }, { width: 834, height: 1112 }, { width: 390, height: 844 }];
const report = { status: "RUNNING", startedAt: new Date().toISOString(),
  scope: "Supplemental real UI interactions; fresh controlled fixtures; no execution/materialization acceptance",
  originalHarnessSha256: createHash("sha256").update(original).digest("hex"),
  clip: { path: clip, bytes: videoBytes.length, streams: probe.streams },
  scenarios: [] };
const browser = await chromium.launch({ headless: true });
const selected = process.argv.find((arg) => arg.startsWith("--viewport="))?.split("=")[1];
const group = process.argv.find((arg) => arg.startsWith("--group="))?.split("=")[1];
if (group === "image-composer" || group === "image-mentions") viewports.push({ width: 1440, height: 650 });
const title = (page, id = MODEL_ID) => canvasNode(page, id).getByTestId("aigc-node-title");
const rect = (locator) => locator.evaluate((el) => {
  const r = el.getBoundingClientRect();
  return { x: r.x, y: r.y, width: r.width, height: r.height };
});
async function point(locator, viewport, fraction = { x: 0.5, y: 0.5 }) {
  const r = await rect(locator);
  assert(r.width > 0 && r.height > 0 && r.x >= 0 && r.y >= 0 &&
    r.x + r.width <= viewport.width + 1 && r.y + r.height <= viewport.height + 1,
  `Not onscreen: ${JSON.stringify(r)}`);
  const p = { x: r.x + r.width * fraction.x, y: r.y + r.height * fraction.y };
  assert(await locator.evaluate((el, p) => {
    const hit = document.elementFromPoint(p.x, p.y);
    return el === hit || el.contains(hit);
  }, p), `Covered interaction point ${JSON.stringify(p)}`);
  return p;
}
async function click(locator, page, viewport) {
  const p = await point(locator, viewport);
  await page.mouse.click(p.x, p.y);
}
async function open(page, viewport, id = MODEL_ID) {
  await closeInspector(page);
  await click(title(page, id), page, viewport);
  await expect(floating(page)).toHaveAttribute("data-model-config-owner", id);
}
async function outside(page) {
  const p = await outsidePoint(page);
  await page.mouse.click(p.x, p.y);
  await expect(floating(page)).toHaveCount(0);
}
async function fit(page, viewport) {
  await page.keyboard.press("Escape");
  await click(page.locator(".react-flow__controls-fitview"), page, viewport);
  await expect.poll(async () => {
    const r = await rect(title(page));
    return r.x >= 0 && r.y >= 0 && r.x + r.width <= viewport.width;
  }).toBe(true);
  await stable(page);
}
async function stable(page) {
  await page.waitForFunction(() => {
    const el = document.querySelector(".react-flow__viewport");
    const value = el?.getAttribute("style");
    window.__interactionStable = window.__interactionStable?.value === value
      ? { value, count: window.__interactionStable.count + 1 } : { value, count: 0 };
    return window.__interactionStable.count >= 12;
  }, undefined, { polling: "raf" });
}
async function geometry(page, viewport) {
  const panel = await rect(floating(page));
  const canvas = await rect(page.getByTestId("aigc-model-config-floating").locator("xpath=.."));
  const anchor = await rect(canvasNode(page));
  const evidence = JSON.stringify({ panel, canvas, anchor });
  const placement = await floating(page).getAttribute("data-placement");
  const inset = placement === "takeover" ? 0 : 11;
  assert(panel.x >= canvas.x + inset && panel.x + panel.width <= canvas.x + canvas.width - inset, `Canvas horizontal inset: ${evidence}`);
  assert(panel.y >= canvas.y - 1 && panel.y + panel.height <= canvas.y + canvas.height + 1, `Canvas vertical bounds: ${evidence}`);
  const image = await floating(page).getAttribute("data-model-type") === "image_to_image";
  if (placement !== "side" && placement !== "takeover") {
    assert(Math.abs(panel.width - Math.min(image ? 680 : 440, canvas.width - 24)) <= 1, "Screen-pixel width mismatch");
  }
  if (image && canvas.width >= 640 && placement !== "side" && placement !== "takeover") {
    const centered = anchor.x + (anchor.width - panel.width) / 2;
    const expected = Math.max(canvas.x + 12, Math.min(centered, canvas.x + canvas.width - panel.width - 12));
    assert(Math.abs(panel.x - expected) <= 1, "Image composer must center on the node within the canvas bounds");
  }
  if (image && placement !== "takeover") {
    const distance = Math.max(panel.y - (anchor.y + anchor.height), anchor.y - (panel.y + panel.height),
      panel.x - (anchor.x + anchor.width), anchor.x - (panel.x + panel.width));
    assert(distance >= 11, `Image composer overlaps its node: ${evidence}`);
  }
  if (!image && viewport.width < 640) {
    assert(panel.height <= canvas.height * 0.7 + 1, "Mobile height exceeds 70% of available canvas");
    assert(Math.abs(panel.y + panel.height - (canvas.y + canvas.height - 12)) <= 1, `Bottom 12px gap: ${evidence}`);
  }
  await reachable(floating(page).getByRole("button", { name: "生成", exact: true }), viewport);
  return { panel, canvas, anchor };
}
function fixture(type = "llm", extras = []) {
  const f = makeFixture(type);
  f.entity.definition.nodes = [f.entity.definition.nodes[0], ...extras];
  if (f.family.prompt) f.entity.definition.nodes[0].config.local_prompt = "Supplemental retained draft";
  f.entity.definition.viewport = { x: 20, y: 20, zoom: 1 };
  return f;
}
async function scenario(viewport, name, f, action, setup) {
  const label = `${viewport.width}x${viewport.height}-${name}`;
  const result = { name: label, checks: [] };
  const state = stateFor(f);
  state.bytes.set(VIDEO_ID, videoBytes);
  state.assets.get(VIDEO_ID).mime_type = "video/webm";
  if (setup) setup(state);
  const proxy = await startProxy(state);
  state.browserOrigin = proxy.origin;
  const context = await browser.newContext({ viewport, hasTouch: viewport.width < 640, acceptDownloads: true, ignoreHTTPSErrors: true, serviceWorkers: "block" });
  const errors = [], pageErrors = [];
  let page;
  const check = async (name, fn) => {
    const entry = { name, status: "RUNNING" };
    result.checks.push(entry);
    try { entry.evidence = await fn(); entry.status = entry.evidence?.status === "NOT_ACCESSIBLE_IN_FIXTURE" ? "NOT_ACCESSIBLE_IN_FIXTURE" : "PASS"; }
    catch (error) {
      entry.status = "FAIL"; entry.error = String(error.message ?? error).slice(0, 3000);
      entry.screenshot = `${label}-${result.checks.length}.png`;
      await page.screenshot({ path: path.join(output, entry.screenshot) });
    }
    console.log(JSON.stringify({ scenario: label, ...entry }));
  };
  try {
    await installGuard(context, state);
    await context.routeWebSocket(/.*/, (socket) => {
      const u = new URL(socket.url());
      if (u.origin === proxy.origin.replace(/^http/, "ws") && u.pathname.startsWith("/_next/")) socket.connectToServer();
      else { state.blocked.push({ method: "WEBSOCKET", path: u.pathname, reason: "Unknown websocket" }); socket.close(); }
    });
    await context.addInitScript(() => localStorage.setItem("aigc.node-palette.visible.v1", "false"));
    await context.tracing.start({ screenshots: true, snapshots: true, sources: true });
    page = await context.newPage();
    page.setDefaultTimeout(6000);
    page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
    page.on("pageerror", (e) => pageErrors.push(String(e)));
    await page.goto(`${proxy.origin}/workspace/aigc/acceptance/model-configuration?entityId=${state.latest.id}&mode=pipeline`, { waitUntil: "networkidle", timeout: 60000 });
    await page.getByTestId("aigc-editor-header").waitFor();
    await stable(page);
    await action(page, state, check);
  } catch (error) { result.error = String(error.message ?? error).slice(0, 3000); }
  finally {
    result.blocked = state.blocked; result.consoleErrors = errors; result.pageErrors = pageErrors;
    result.handlerErrors = state.handlerErrors; result.saves = state.saves; result.downloads = state.downloads;
    result.cleanliness = state.blocked.length || errors.length || pageErrors.length || state.handlerErrors.length ? "FAIL" : "PASS";
    result.status = result.error || result.checks.some((c) => c.status === "FAIL") || result.cleanliness === "FAIL"
      ? "FAIL" : result.cleanliness === "PASS" ? "PASS_SCOPED" : "PENDING_CLEANLINESS";
    if (page) await page.screenshot({ path: path.join(output, `${label}.png`) }).catch(() => {});
    await context.tracing.stop({ path: path.join(output, `${label}.zip`) }).catch(() => {});
    await context.close(); await proxy.close();
    report.scenarios.push(result);
    await writeFile(path.join(output, `${label}.json`), JSON.stringify(result, null, 2));
    await writeFile(path.join(output, "report.json"), JSON.stringify(report, null, 2));
  }
}

try {
  for (const viewport of viewports.filter((v) => !selected || selected === `${v.width}x${v.height}`)) {
    if (!group || group === "ownership") await scenario(viewport, "ownership", fixture("video_face_blur", [
      node("other", "video_face_blur", 500, 30, { mask_mode: "mosaic", mask_strength: "high" }),
      node("spacer", "text", 1000, 900, { text: "Geometry fixture spacer", title: null, bbox_references: [] })
    ]), async (page, state, check) => {
      if (viewport.width < 640) {
        const p = await outsidePoint(page);
        await page.mouse.move(p.x, p.y); await page.mouse.down();
        const anchor = await rect(title(page));
        await page.mouse.move(p.x, p.y + 220 - anchor.y, { steps: 10 }); await page.mouse.up();
        await stable(page);
      }
      await check("Real own click, outside/reopen and direct model switch", async () => {
        await open(page, viewport);
        await click(title(page), page, viewport);
        await expect(floating(page)).toHaveAttribute("data-model-config-owner", MODEL_ID);
        await outside(page); await open(page, viewport);
        await expect(floating(page).locator("select").last()).toHaveValue("medium");
        await click(title(page, "other"), page, viewport);
        await expect(floating(page)).toHaveAttribute("data-model-config-owner", "other");
        await click(title(page), page, viewport);
        await expect(floating(page)).toHaveAttribute("data-model-config-owner", MODEL_ID);
        return { clicksExecutedWithoutOpenShortcut: true };
      });
      await check("Native Select Escape preserves owner", async () => {
        if (!await floating(page).count()) await open(page, viewport);
        const select = floating(page).locator("select:enabled").first();
        await reachable(select, viewport); await select.click();
        await page.keyboard.press("Escape");
        await expect(floating(page)).toHaveAttribute("data-model-config-owner", MODEL_ID);
        return { tag: await select.evaluate((el) => el.tagName), openedByRealClick: true };
      });
      await check("Material Dialog search and Escape precedence", async () => {
        if (!await floating(page).count()) await open(page, viewport);
        const picker = floating(page).getByRole("button", { name: /^从资产库选择视频/ });
        await reachable(picker, viewport); await picker.click();
        const dialog = page.getByRole("dialog");
        await dialog.getByRole("textbox", { name: /^搜索资产库/ }).fill("controlled");
        await page.keyboard.press("Escape");
        await expect(dialog).toHaveCount(0);
        await expect(floating(page)).toHaveAttribute("data-model-config-owner", MODEL_ID);
      });
      await check("Popover availability", async () => {
        const controls = await floating(page).locator("button").evaluateAll((els) => els.map((el) => ({
          text: el.textContent, label: el.getAttribute("aria-label"), popup: el.getAttribute("aria-haspopup")
        })));
        resultMissing(check, "No Popover-specific trigger in this face-blur model fixture", controls);
        return { status: "NOT_ACCESSIBLE_IN_FIXTURE", controls };
      });
      await check("Top Details reuses same model owner", async () => {
        await click(page.getByTestId("aigc-command-inspector"), page, viewport);
        await expect(floating(page)).toHaveAttribute("data-model-config-owner", MODEL_ID);
        await expect(page.getByTestId("aigc-inspector")).not.toBeVisible();
      });
    });
    if (!group || group === "drag") await scenario(viewport, "drag", fixture(), async (page, state, check) => {
      await check("3px click versus actual 4px-exceeding title drag", async () => {
        const p = await point(title(page), viewport);
        await page.mouse.move(p.x, p.y); await page.mouse.down();
        await page.mouse.move(p.x + 3, p.y); await page.mouse.up();
        await expect(floating(page)).toHaveCount(1);
        await page.keyboard.press("Escape");
        const before = await rect(canvasNode(page));
        const q = await point(title(page), viewport);
        await page.mouse.move(q.x, q.y); await page.mouse.down();
        await page.mouse.move(q.x + 5, q.y, { steps: 5 }); await page.mouse.up();
        await expect(floating(page)).toHaveCount(0);
        await expect.poll(async () => Math.abs((await rect(canvasNode(page))).x - before.x)).toBeGreaterThan(0);
        const after = await rect(canvasNode(page));
        return { before, after, pointerDelta: 5 };
      });
      await check("Add-only on separate blank point", async () => {
        await page.keyboard.press("Escape");
        const p = await outsidePoint(page);
        await page.mouse.click(p.x, p.y, { button: "right" });
        const before = await page.locator(".react-flow__node").count();
        await page.getByTestId("aigc-canvas-node-picker").getByText("LLM", { exact: true }).click();
        await expect(page.locator(".react-flow__node")).toHaveCount(before + 1);
        await expect(floating(page)).toHaveCount(0);
      });
    });
    if (!group || group === "image-body") await scenario(viewport, "image-body", fixture("image_to_image"), async (page, _state, check) => {
      const card = canvasNode(page);
      const summary = card.getByText(/基础生图/);
      await check("Image model summary and empty card space open configuration", async () => {
        await summary.click();
        await expect(floating(page)).toHaveAttribute("data-model-config-owner", MODEL_ID);
        await outside(page);
        const p = await point(card, viewport, { x: 0.5, y: 0.8 });
        await page.mouse.click(p.x, p.y);
        await expect(floating(page)).toHaveAttribute("data-model-config-owner", MODEL_ID);
        await expect(floating(page).getByRole("textbox", { name: "提示词", exact: true })).toBeVisible();
        await outside(page);
      });
      await check("Dragging the image card body moves the node without opening configuration", async () => {
        await page.keyboard.press("Escape");
        const before = await rect(card);
        const p = await point(card, viewport, { x: 0.5, y: 0.8 });
        await page.mouse.move(p.x, p.y); await page.mouse.down();
        await page.mouse.move(p.x + 24, p.y + 24, { steps: 6 }); await page.mouse.up();
        await expect.poll(async () => (await rect(card)).x).toBeGreaterThan(before.x + 4);
        await expect(floating(page)).toHaveCount(0);
      });
    });
    if (!group || group === "image-composer") {
      const image = fixture("image_to_image");
      image.entity.definition.nodes[0].config.auto_route = true;
      await scenario(viewport, "image-composer", image, async (page, state, check) => {
        await check("Unified image composer uploads, switches route and saves parameters", async () => {
          await open(page, viewport);
          const panel = floating(page);
          const route = panel.getByTestId("aigc-image-route");
          await expect(route).toHaveText("自动 · 文生图");
          await expect(panel.getByRole("group", { name: "操作模式" }).getByRole("button")).toHaveCount(2);
          await geometry(page, viewport);
          const prompt = panel.getByRole("textbox", { name: "提示词", exact: true });
          await prompt.fill("@");
          await expect(page.getByRole("listbox", { name: "参考图候选" })).toHaveText("先添加参考图");
          await prompt.press("Escape");
          await expect(panel).toBeVisible();
          await prompt.fill("将参考图背景改为深蓝色");
          await panel.getByLabel("模型", { exact: true }).selectOption("doubao-seedream-5-5-261028");
          await panel.getByLabel("画幅比例", { exact: true }).selectOption("9:16");
          await panel.getByLabel("分辨率", { exact: true }).selectOption("1.5K");
          const settings = panel.locator("footer").getByTestId("aigc-image-settings");
          const wideToolbar = (await rect(settings)).width >= 560;
          if (wideToolbar) {
            const groupBox = await rect(settings.getByRole("group", { name: "尺寸方式", exact: true }));
            for (const field of ["画幅比例", "分辨率"]) {
              const box = await rect(settings.getByLabel(field, { exact: true }));
              assert(Math.abs(box.y - groupBox.y) <= 1 && Math.abs(box.height - groupBox.height) <= 1,
                `Size mode and ${field} must share top and bottom edges`);
            }
          }
          await expect(panel.getByText("更多设置", { exact: true })).toHaveCount(0);
          await settings.getByLabel("生图类型").selectOption("rgba");
          await expect(settings.getByLabel("输出格式")).toBeDisabled();
          await expect(settings.getByLabel("输出格式")).toHaveValue("png");
          await settings.getByRole("button", { name: "自定义像素", exact: true }).click();
          await expect(settings.getByLabel("画幅比例")).toHaveCount(0);
          await expect(settings.getByLabel("宽度")).toBeVisible();
          await expect(settings.getByLabel("高度")).toBeVisible();
          const runBox = await rect(settings.getByRole("button", { name: "生成", exact: true }));
          const sizeBox = await rect(settings.getByLabel("高度", { exact: true }));
          if (wideToolbar) assert(Math.abs(runBox.y - sizeBox.y) <= 2, "Generate button must align with size inputs");
          else assert(runBox.y >= sizeBox.y + sizeBox.height, "Mobile generate button must sit on the last row");
          await settings.getByRole("button", { name: "分辨率档位", exact: true }).click();
          await expect(settings.getByLabel("分辨率", { exact: true })).toHaveValue("1.5K");
          await settings.getByLabel("生图类型").selectOption("basic");
          await expect(settings.getByLabel("输出格式")).toBeEnabled();
          state.uploadArmed = true;
          await panel.getByLabel("本地上传参考图", { exact: true }).setInputFiles({
            name: "controlled-upload.png", mimeType: "image/png", buffer: makePng(false)
          });
          await expect(route).toHaveText("自动 · 图生图");
          await expect(panel.getByRole("img", { name: "controlled-upload.png" })).toHaveClass(/object-contain/);
          await expect.poll(() => state.latest.definition.nodes[0].config.local_asset_ids?.image)
            .toEqual(["controlled-upload-image"]);
          assert.equal(state.latest.definition.nodes[0].config.aspect_ratio, "9:16");
          assert.equal(state.latest.definition.nodes[0].config.size, "1.5K");
          await panel.getByRole("button", { name: "图层拆分", exact: true }).click();
          await expect(route).toHaveText("单张图片 · 输出图层");
          await expect(panel.getByLabel("模型", { exact: true })).toHaveValue("doubao-seedream-5-5-261028");
          await expect(panel.getByLabel("拆分分辨率")).toHaveValue("auto");
          await expect(panel.getByLabel("画幅比例")).toHaveCount(0);
          await expect(settings.getByLabel("输出格式")).toHaveCount(0);
          await reachable(panel.getByRole("button", { name: "拆分", exact: true }), viewport);
          await expect.poll(() => state.latest.definition.nodes[0].config.operation).toBe("layer_decomposition");
          await page.screenshot({ path: path.join(output, `${viewport.width}x${viewport.height}-image-layer-mode.png`) });
          await panel.getByRole("button", { name: "生成图片", exact: true }).click();
          await expect(route).toHaveText("自动 · 图生图");
          await panel.getByRole("button", { name: "移除参考图1", exact: true }).click();
          await expect(route).toHaveText("自动 · 文生图");
          await expect.poll(() => state.latest.definition.nodes[0].config.local_asset_ids?.image).toEqual([]);
          await expect(panel.getByRole("textbox", { name: "提示词", exact: true })).toHaveText("将参考图背景改为深蓝色");
          return geometry(page, viewport);
        });
        await check("Generate submits the latest unified configuration from the floating panel", async () => {
          const panel = floating(page);
          const prompt = "电影感深蓝产品海报";
          await panel.getByRole("textbox", { name: "提示词", exact: true }).fill(prompt);
          state.armed = { prompt, assets: { image: [] } };
          await panel.getByRole("button", { name: "生成", exact: true }).click();
          await expect.poll(() => state.submissions.length).toBe(1);
          const submitted = state.submissions[0].definition.nodes[0].config;
          assert.equal(submitted.auto_route, true);
          assert.equal(submitted.aspect_ratio, "9:16");
        });
      });
    }
    if (!group || group === "image-mentions") {
      const image = fixture("image_to_image");
      const config = image.entity.definition.nodes[0].config;
      config.auto_route = true;
      config.local_asset_ids = { image: [IMAGE_IDS[0], IMAGE_IDS[1], IMAGE_IDS[0]] };
      await scenario(viewport, "image-mentions", image, async (page, state, check) => {
        await check("Choose duplicate by ordinal, reorder, persist and replace a missing reference", async () => {
          await open(page, viewport);
          const panel = floating(page);
          const prompt = panel.getByRole("textbox", { name: "提示词", exact: true });
          const candidates = page.getByRole("listbox", { name: "参考图候选" });
          await expect(panel.getByText("图3", { exact: true })).toBeVisible();
          await prompt.fill("手写@图1仍保留 ");
          await prompt.press("End");
          await page.keyboard.insertText("@图3");
          const choice = candidates.getByRole("option", { name: `图3 ${IMAGE_IDS[0]}.png` });
          await expect(choice).toBeVisible();
          if (viewport.width < 640) await choice.tap();
          else await prompt.press("Enter");
          const chip = prompt.locator("[data-image-reference]");
          await expect(chip).toHaveText(`${IMAGE_IDS[0]}.png`);
          await expect(chip).toHaveAttribute("title", /^图3/);
          await prompt.press("Backspace");
          await expect(chip).toHaveCount(0);
          await prompt.press(process.platform === "darwin" ? "Meta+z" : "Control+z");
          await expect(chip).toHaveCount(1);
          await panel.getByRole("button", { name: "前移参考图3" }).click();
          await expect(chip).toHaveAttribute("title", /^图2/);
          await expect.poll(() => state.latest.definition.nodes[0].config.local_image_slots?.[1])
            .toEqual(`legacy:2:${IMAGE_IDS[0]}`);
          await page.reload({ waitUntil: "networkidle" });
          await page.getByTestId("aigc-editor-header").waitFor();
          await stable(page);
          await open(page, viewport);
          await expect(chip).toHaveAttribute("title", /^图2/);
          await panel.getByRole("button", { name: "移除参考图2" }).click();
          await expect(chip).toHaveAttribute("data-missing", "");
          await panel.getByRole("button", { name: "放大模型提示词" }).click();
          const dialog = page.getByRole("dialog", { name: "模型提示词" });
          const expanded = dialog.getByRole("textbox");
          const expandedChip = expanded.locator("[data-image-reference]");
          await expandedChip.click();
          const replacement = candidates.getByRole("option", { name: `图2 ${IMAGE_IDS[1]}.png` });
          await expect(replacement).toBeVisible();
          if (viewport.width < 640) await replacement.tap();
          else await replacement.click();
          await expect(expandedChip).toHaveText(`${IMAGE_IDS[1]}.png`);
          await expect(expandedChip).toHaveAttribute("title", /^图2/);
          await expanded.press("End");
          await page.keyboard.insertText("@");
          await expect(candidates).toBeVisible();
          await expanded.press("Escape");
          await expect(candidates).toHaveCount(0);
          await expect(dialog).toBeVisible();
          await expanded.press("Escape");
          await expect(dialog).toHaveCount(0);
          await expect(chip).toHaveText(`${IMAGE_IDS[1]}.png`);
          await expect.poll(() => state.latest.definition.nodes[0].config.local_prompt).toBe(`手写@图1仍保留 ${IMAGE_IDS[1]}.png@`);
        });
      });
    }
    if (!group || group === "prompt-whitespace") for (const type of ["image_to_image", "video_generation"]) {
      const f = fixture(type);
      const original = "  第一行  留空\n\n\t第二行\n   第三行  \n";
      const config = f.entity.definition.nodes[0].config;
      config.local_prompt = original;
      if (type === "video_generation") config.generation_mode = "multimodal_reference";
      await scenario(viewport, `prompt-whitespace-${type}`, f, async (page, state, check) => {
        await check("Keep prompt whitespace after native text edits and reload", async () => {
          const moveCaret = (editor, offset) => editor.evaluate((el, at) => {
            el.focus();
            document.getSelection().collapse(el.firstChild, at);
          }, offset);
          const savedPrompt = () => state.latest.definition.nodes[0].config.local_prompt;
          const multiline = floating(page).getByRole("textbox", { name: "提示词", exact: true });
          await open(page, viewport);
          await expect(multiline).toHaveJSProperty("textContent", original);
          await moveCaret(multiline, 2);
          await page.keyboard.insertText("改");
          const edited = `  改${original.slice(2)}`;
          await expect(multiline).toHaveJSProperty("textContent", edited);
          await expect.poll(savedPrompt).toBe(edited);

          await floating(page).getByRole("button", { name: "放大模型提示词" }).click();
          const expanded = page.getByRole("textbox", { name: "模型提示词放大编辑器" });
          await expect(expanded).toHaveJSProperty("textContent", edited);
          await moveCaret(expanded, 3);
          await page.keyboard.press("Backspace");
          await expect(expanded).toHaveJSProperty("textContent", original);
          await page.keyboard.press("Enter");
          const expected = `  \n${original.slice(2)}`;
          await expect(expanded).toHaveJSProperty("textContent", expected);
          await expect.poll(savedPrompt).toBe(expected);
          await expanded.press("Escape");
          await expect(multiline).toHaveJSProperty("textContent", expected);
          await page.reload({ waitUntil: "networkidle" });
          await stable(page);
          await open(page, viewport);
          await expect(multiline).toHaveJSProperty("textContent", expected);
        });
      });
    }
    if (!group || group === "geometry") await scenario(viewport, "geometry", fixture("video_subtitle_extraction", [
      node("spacer", "text", 1000, 900, { text: "Geometry fixture spacer", title: null, bbox_references: [] })
    ]), async (page, state, check) => {
      await check("Preferred below gap, screen-pixel width and mobile 70%", async () => {
        await open(page, viewport);
        const g = await geometry(page, viewport);
        if (viewport.width >= 640) assert(Math.abs(g.panel.y - g.anchor.y - g.anchor.height - 12) <= 1, "Preferred 12px below placement");
        return g;
      });
      await check("Wheel zoom and open floating width", async () => {
        if (!await floating(page).count()) await open(page, viewport);
        const before = await geometry(page, viewport);
        const p = await outsidePoint(page);
        await page.mouse.move(p.x, p.y); await page.mouse.wheel(0, -100);
        await expect.poll(async () => (await rect(canvasNode(page))).width).toBeGreaterThan(before.anchor.width);
        const after = await geometry(page, viewport);
        assert(Math.abs(after.panel.width - before.panel.width) <= 1);
        return { before, after };
      });
      await check("Pan then reopen onscreen", async () => {
        await outside(page);
        const before = await rect(canvasNode(page)), p = await outsidePoint(page);
        await page.mouse.move(p.x, p.y); await page.mouse.down();
        await page.mouse.move(p.x + 40, p.y + 40, { steps: 8 }); await page.mouse.up();
        const after = await rect(canvasNode(page));
        assert(Math.abs(after.x - before.x) >= 30 && Math.abs(after.y - before.y) >= 30);
        await open(page, viewport);
        return { before, after, geometry: await geometry(page, viewport) };
      });
      await check("Lower/right deliberate node drag edge avoidance", async () => {
        await fit(page, viewport);
        const p = await point(title(page), viewport), anchor = await rect(canvasNode(page));
        const pane = await rect(page.locator(".react-flow__pane"));
        const dx = pane.x + pane.width - anchor.x - anchor.width - (viewport.width < 640 ? 160 : 240);
        const dy = pane.y + pane.height - anchor.y - anchor.height - 16;
        await page.mouse.move(p.x, p.y); await page.mouse.down();
        await page.mouse.move(p.x + dx, p.y + dy, { steps: 15 }); await page.mouse.up();
        await stable(page);
        await open(page, viewport);
        const g = await geometry(page, viewport);
        assert(g.anchor.y > anchor.y + 100,
          `Node must actually move into lower canvas before edge-placement verification: ${JSON.stringify(g)}`);
        if (viewport.width >= 640) assert(g.panel.y < g.anchor.y, "Insufficient bottom room must place above/clamped");
        return g;
      });
      await check("Offscreen anchor closes float using real wheel zoom", async () => {
        if (!await floating(page).count()) await open(page, viewport);
        const pane = await rect(page.locator(".react-flow__pane"));
        const p = await outsidePoint(page);
        await page.mouse.move(p.x, p.y); await page.mouse.wheel(0, -1800);
        await expect.poll(async () => {
          const r = await rect(canvasNode(page));
          return r.x >= pane.x + pane.width || r.x + r.width <= pane.x ||
            r.y >= pane.y + pane.height || r.y + r.height <= pane.y;
        }).toBe(true);
        await expect(floating(page)).toHaveCount(0);
        return { pane, offscreen: await rect(canvasNode(page)) };
      });
      await check("Open float follows tablet/mobile breakpoint and back", async () => {
        await fit(page, viewport);
        const p = await outsidePoint(page), anchor = await rect(canvasNode(page));
        await page.mouse.move(p.x, p.y); await page.mouse.down();
        await page.mouse.move(p.x + 120 - anchor.x, p.y + 210 - anchor.y, { steps: 10 }); await page.mouse.up();
        await stable(page); await open(page, viewport);
        const changed = viewport.width < 640 ? { width: 834, height: 1112 } : { width: 390, height: 844 };
        await page.setViewportSize(changed);
        await stable(page);
        await expect.poll(async () => (await rect(floating(page))).width).toBe(changed.width < 640 ? changed.width - 24 : 440);
        await expect(floating(page)).toHaveCount(1);
        const resized = await geometry(page, changed);
        await page.setViewportSize(viewport);
        await stable(page);
        await expect.poll(async () => (await rect(floating(page))).width).toBe(viewport.width < 640 ? viewport.width - 24 : 440);
        return { resized, restored: await geometry(page, viewport) };
      });
    });
    if (!group || group === "routes") await scenario(viewport, "routes-subtitle", fixture("video_subtitle_extraction", [
      node("subtitle", "subtitle", 50, -200, { asset_id: "controlled-subtitle", title: null }),
      node("tracks", "multi_track_edit", 600, -200, {
        canvas: { mode: "auto", width: null, height: null, background_color: "#000000FF" },
        output: { format: "mp4", fps: 30 }, tracks: []
      }),
      node("spacer", "text", 1000, 900, { text: "Geometry fixture spacer", title: null, bbox_references: [] })
    ]), async (page, state, check) => {
      await check("Subtitle readable preview and original SRT download", async () => {
        const source = canvasNode(page, "subtitle");
        await expect(source).toContainText("Controlled subtitle");
        const link = source.getByRole("link", { name: /下载/ });
        await reachable(link, viewport);
        const event = page.waitForEvent("download"); event.catch(() => {});
        await link.click();
        const file = await event;
        assert.equal((await readFile(await file.path())).toString(), SRT);
        return { filename: file.suggestedFilename(), exactSrtBytes: true };
      });
      await check("Real subtitle output connects typed multitrack subtitles input", async () => {
        const source = canvasNode(page, "subtitle").locator('.react-flow__handle[data-handleid="subtitle"].source');
        const target = canvasNode(page, "tracks").locator('.react-flow__handle[data-handleid="subtitles"].target');
        const p = await point(source, viewport), q = await point(target, viewport);
        await page.mouse.move(p.x, p.y); await page.mouse.down();
        await page.mouse.move(q.x, q.y, { steps: 12 }); await page.mouse.up();
        await expect.poll(() => state.latest.definition.edges.find((e) =>
          e.sourceNodeId === "subtitle" && e.targetNodeId === "tracks")).toBeTruthy();
        const saved = state.latest.definition.edges.find((e) => e.sourceNodeId === "subtitle");
        assert.equal(saved.sourceHandle, "subtitle"); assert.equal(saved.targetHandle, "subtitles");
        return { saved, sourceLabel: await source.getAttribute("aria-label"), targetLabel: await target.getAttribute("aria-label") };
      });
      await check("Uncovered real edge selection dismisses model float", async () => {
        await open(page, viewport);
        const edgePath = page.locator(".react-flow__edge-interaction").first();
        const p = await edgePath.evaluate((el) => {
          for (let part = 1; part < 50; part++) {
            const local = el.getPointAtLength(el.getTotalLength() * part / 50);
            const p = new DOMPoint(local.x, local.y).matrixTransform(el.getScreenCTM());
            if (document.elementFromPoint(p.x, p.y) === el) return { x: p.x, y: p.y };
          }
          throw new Error("No uncovered onscreen edge interaction point");
        });
        await page.mouse.click(p.x, p.y);
        await expect(floating(page)).toHaveCount(0);
        return p;
      });
      await check("Nonmodel Details retains explicit inspector route", async () => {
        if (await floating(page).count()) await page.keyboard.press("Escape");
        await closeInspector(page);
        await click(title(page, "tracks"), page, viewport);
        if (await page.getByTestId("aigc-inspector").count()) await closeInspector(page);
        await click(page.getByTestId("aigc-command-inspector"), page, viewport);
        await expect(page.getByTestId("aigc-inspector")).toBeVisible();
        await expect(floating(page)).toHaveCount(0);
        return { inspector: await rect(page.getByTestId("aigc-inspector")) };
      });
      await check("Model explicit Results opens result inspector", async () => {
        await closeInspector(page); await open(page, viewport);
        const result = floating(page).getByRole("button", { name: "查看结果", exact: true });
        await reachable(result, viewport); await result.click();
        await expect(page.getByTestId("aigc-inspector")).toBeVisible();
        return { inspectorText: (await page.getByTestId("aigc-inspector").innerText()).slice(0, 1200) };
      });
    }, (state) => {
      state.assets.set("controlled-subtitle", mediaAsset("controlled-subtitle", "subtitle"));
      state.bytes.set("controlled-subtitle", Buffer.from(SRT));
    });
    if (!group || group === "media") for (const kind of ["video", "image"]) {
      const id = kind === "video" ? VIDEO_ID : IMAGE_IDS[0];
      const mediaFixture = fixture(kind === "image" ? "image_to_image" : "llm", [
        node("media", kind, 50, 200, { asset_id: id, title: null, ...(kind === "image" ? { bbox: null, bbox_asset_id: null } : {}) })
      ]);
      await scenario(viewport, kind, mediaFixture, async (page, state, check) => {
        await check(kind === "video" ? "Decoded valid local video native play/pause" : "Image exact-byte download through real action", async () => {
          await closeInspector(page);
          const media = canvasNode(page, kind === "image" ? state.mediaId : "media");
          if (kind === "video") {
            const video = media.locator("video");
            await expect.poll(() => video.evaluate((v) => v.readyState)).toBeGreaterThanOrEqual(2);
            const initial = await video.evaluate((v) => ({ paused: v.paused, duration: v.duration,
              width: v.videoWidth, height: v.videoHeight, error: v.error?.code, fit: getComputedStyle(v).objectFit, controls: v.controls }));
            assert(initial.controls && initial.width === 640 && initial.fit === "contain");
            const r = await rect(video);
            const scale = await page.locator(".react-flow__viewport").evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).a);
            const p = await point(video, viewport, { x: 25 * scale / r.width, y: 1 - 48 * scale / r.height });
            await page.mouse.move(p.x, p.y); await page.mouse.click(p.x, p.y);
            await expect.poll(() => video.evaluate((v) => v.paused)).toBe(false);
            await expect.poll(() => video.evaluate((v) => v.currentTime)).toBeGreaterThan(0.1);
            await page.mouse.click(p.x, p.y);
            await expect.poll(() => video.evaluate((v) => v.paused)).toBe(true);
            return { initial, nativePoint: p, after: await video.evaluate((v) => ({ paused: v.paused, time: v.currentTime })) };
          }
          const image = media.locator("img").first();
          await expect.poll(() => image.evaluate((i) => i.naturalWidth)).toBe(64);
          const p = await point(image, viewport);
          await page.mouse.click(p.x, p.y);
          if (!await page.getByTestId("aigc-inspector").count())
            await click(page.getByTestId("aigc-command-inspector"), page, viewport);
          const inspector = page.getByTestId("aigc-inspector");
          if (await inspector.getByRole("button", { name: "结果", exact: true }).count())
            await inspector.getByRole("button", { name: "结果", exact: true }).click();
          const download = inspector.getByRole("link", { name: "下载图片", exact: true });
          await reachable(download, viewport);
          const event = page.waitForEvent("download");
          event.catch(() => {});
          await download.click();
          const file = await event;
          const bytes = await readFile(await file.path());
          assert.deepEqual(bytes, makePng(false));
          return { bytes: bytes.length, filename: file.suggestedFilename() };
        });
      }, kind === "image" ? (state) => {
        state.latest.definition.nodes = state.latest.definition.nodes.filter((n) => n.id !== "media");
        const success = mockSuccess(state.latest, state.family, 1);
        state.mediaId = success.output.id;
        state.latest.definition.nodes.find((n) => n.id === state.mediaId).position = { x: 50, y: 230 };
        state.assets.set(success.asset.id, success.asset);
        state.bytes.set(success.asset.id, makePng(false));
        state.runs.set(success.detail.run.id, success.detail);
      } : undefined);
    }
  }
} finally {
  await browser.close();
  report.finishedAt = new Date().toISOString();
  report.status = report.scenarios.some((s) => s.status === "FAIL") ? "FAIL" :
    report.scenarios.some((s) => s.status === "PENDING_CLEANLINESS") ? "PENDING_CLEANLINESS" : "PARTIAL_SCOPED";
  await writeFile(path.join(output, "report.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ status: report.status, scenarios: report.scenarios.length, output }));
  if (report.status === "FAIL") process.exitCode = 1;
}
function resultMissing(_check, reason, evidence) {
  console.log(JSON.stringify({ fixtureLimitation: reason, evidence }));
}
