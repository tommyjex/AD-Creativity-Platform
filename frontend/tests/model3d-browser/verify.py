"""Isolated real-WebGL acceptance; run while server.mjs is listening on 4179."""
import io
import json
import math
import os
import time
from pathlib import Path

from PIL import Image, ImageChops
from playwright.sync_api import sync_playwright, expect

BASE = "http://127.0.0.1:4179/tests/model3d-browser/"
OUTPUT = Path(os.environ.get("MODEL3D_EVIDENCE_DIR", "/tmp/model3d-viewer-evidence"))
OUTPUT.mkdir(parents=True, exist_ok=True)
INSTRUMENT = """
window.model3dEvidence = {active:0, peak:0, contexts:0, frames:0, pendingRAF:0, textures:0, buffers:0, contextLossTextures:0, contextLossBuffers:0};
const e = window.model3dEvidence;
const get = HTMLCanvasElement.prototype.getContext;
const seen = new WeakSet();
HTMLCanvasElement.prototype.getContext = function(kind, ...args) {
  const gl = get.call(this, kind, ...args);
  if (!gl || !String(kind).startsWith('webgl') || seen.has(gl)) return gl;
  seen.add(gl);
  e.contexts++; e.active++; e.peak = Math.max(e.peak, e.active);
  let lost = false;
  const owned = [];
  const lose = () => {
    if (!lost) {
      lost=true; e.active--;
      for (const [field, live] of owned) {
        e[field === 'textures' ? 'contextLossTextures' : 'contextLossBuffers'] += live.size;
        e[field] -= live.size; live.clear();
      }
    }
  };
  this.addEventListener('webglcontextlost', lose);
  const extension = gl.getExtension('WEBGL_lose_context');
  if (extension) {
    const original = extension.loseContext.bind(extension);
    extension.loseContext = () => { lose(); original(); };
  }
  for (const [create, remove, field] of [['createTexture','deleteTexture','textures'],['createBuffer','deleteBuffer','buffers']]) {
    const live = new Set(), make = gl[create].bind(gl), drop = gl[remove].bind(gl);
    owned.push([field, live]);
    gl[create] = (...a) => { const object=make(...a); if (object) {live.add(object);e[field]++;} return object; };
    gl[remove] = object => {if(live.delete(object))e[field]--; return drop(object);};
  }
  return gl;
};
const request = window.requestAnimationFrame.bind(window), cancel = window.cancelAnimationFrame.bind(window);
const pending = new Set();
window.requestAnimationFrame = callback => {
  const id=request(time => {pending.delete(id);e.pendingRAF=pending.size;e.frames++;callback(time);});
  pending.add(id);e.pendingRAF=pending.size;return id;
};
window.cancelAnimationFrame = id => {pending.delete(id);e.pendingRAF=pending.size;cancel(id);};
"""


def stats(page):
    return page.evaluate("({...window.model3dEvidence, requests:Number(document.documentElement.dataset.glbRequests)})")


def loaded(page):
    expect(page.get_by_role("button", name="重置视角", exact=True)).to_be_enabled(timeout=15000)
    expect(page.get_by_role("status")).to_have_count(0)
    expect(page.get_by_role("alert")).to_have_count(0)
    page.wait_for_function("window.model3dEvidence.pendingRAF === 0")


def assert_pixels(png):
    image = Image.open(io.BytesIO(png)).convert("RGB")
    mask = Image.new("L", image.size)
    mask.putdata([255 if g > r * 1.2 and b > r * 1.2 and g > 70 else 0 for r, g, b in image.get_flattened_data()])
    bounds = mask.getbbox()
    assert bounds, "No actual cyan model pixels"
    left, top, right, bottom = bounds
    assert left > 5 and top > 5 and right < image.width - 5 and bottom < image.height - 5, bounds
    assert sum(mask.get_flattened_data()) / 255 > image.width * image.height * 0.015
    return list(bounds)


def screenshot(page, name):
    png = page.locator("[role=dialog] canvas").screenshot()
    (OUTPUT / name).write_bytes(png)
    return png


def assert_changed(before, after):
    a, b = Image.open(io.BytesIO(before)).convert("RGB"), Image.open(io.BytesIO(after)).convert("RGB")
    assert ImageChops.difference(a, b).getbbox(), "Control interaction did not change rendered pixels"


with sync_playwright() as playwright:
    browser = playwright.chromium.launch(headless=True)
    results = {"browser": browser.version, "fixture": {"triangles": 12, "vertices": 24, "texture": "embedded 1x1 PNG"}, "viewports": [], "cases": []}
    for width, height in [(1440, 900), (834, 1112), (390, 844)]:
        context = browser.new_context(viewport={"width": width, "height": height}, has_touch=width == 390, device_scale_factor=3)
        context.add_init_script(INSTRUMENT)
        page = context.new_page()
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.goto(BASE)
        page.wait_for_load_state("networkidle")
        assert stats(page)["contexts"] == stats(page)["requests"] == 0
        elapsed = []
        for cycle in range(10):
            start = time.perf_counter()
            page.get_by_role("button", name="Open viewer", exact=True).click()
            loaded(page)
            elapsed.append(round((time.perf_counter() - start) * 1000, 1))
            assert stats(page)["active"] == stats(page)["peak"] == 1
            if cycle == 0:
                results["fixture"]["bytes"] = int(page.locator("html").get_attribute("data-fixture-bytes"))
                initial = screenshot(page, f"{width}-initial.png")
                bounds = assert_pixels(initial)
                assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
                assert page.locator("canvas").evaluate("(c) => c.width / c.clientWidth") <= 2.01
                canvas = page.locator("[role=dialog] canvas")
                box = canvas.bounding_box()
                x, y = box["x"] + box["width"] / 2, box["y"] + box["height"] / 2
                page.mouse.move(x, y)
                page.mouse.down()
                page.mouse.move(x + 55, y + 30, steps=5)
                page.mouse.up()
                assert_changed(initial, screenshot(page, f"{width}-orbit.png"))
                page.mouse.wheel(0, 180)
                page.wait_for_function("window.model3dEvidence.pendingRAF === 0")
                zoom = screenshot(page, f"{width}-zoom.png")
                page.mouse.move(x, y)
                page.mouse.down(button="right")
                page.mouse.move(x + 45, y, steps=5)
                page.mouse.up(button="right")
                assert_changed(zoom, screenshot(page, f"{width}-pan.png"))
                page.get_by_role("button", name="重置视角", exact=True).click()
                page.wait_for_function("window.model3dEvidence.pendingRAF === 0")
                reset = screenshot(page, f"{width}-reset.png")
                assert not ImageChops.difference(Image.open(io.BytesIO(initial)), Image.open(io.BytesIO(reset))).getbbox()
                if width == 390:
                    cdp = context.new_cdp_session(page)
                    cdp.send("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [{"x": x, "y": y}]})
                    cdp.send("Input.dispatchTouchEvent", {"type": "touchMove", "touchPoints": [{"x": x + 55, "y": y + 20}]})
                    cdp.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
                    touch = screenshot(page, "390-touch-orbit.png")
                    assert_changed(reset, touch)
                    cdp.send("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [{"id": 0, "x": x-35, "y": y}, {"id": 1, "x": x+35, "y": y}]})
                    cdp.send("Input.dispatchTouchEvent", {"type": "touchMove", "touchPoints": [{"id": 0, "x": x-55, "y": y+20}, {"id": 1, "x": x+65, "y": y+20}]})
                    cdp.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
                    assert_changed(touch, screenshot(page, "390-touch-pinch-pan.png"))
                idle = page.evaluate("""async () => {
                  await new Promise(r => setTimeout(r, 100));
                  const before = window.model3dEvidence.frames;
                  await new Promise(r => setTimeout(r, 300));
                  return window.model3dEvidence.frames - before;
                }""")
                assert idle == 0, f"RAF continued while idle: {idle}"
            page.keyboard.press("Escape")
            expect(page.get_by_role("dialog")).to_have_count(0)
            expect(page.get_by_role("button", name="Open viewer", exact=True)).to_be_focused()
            assert stats(page)["active"] == stats(page)["textures"] == stats(page)["buffers"] == stats(page)["pendingRAF"] == 0, stats(page)
            assert stats(page)["contextLossBuffers"] == 0, "Model/environment buffers were not explicitly disposed"
            assert stats(page)["contextLossTextures"] == 4 * (cycle + 1), "Only Three.js's four per-context placeholder textures should remain until context loss"
        expect(page.get_by_test_id("thumbnail")).to_contain_text("image/webp:")
        assert int(page.get_by_test_id("thumbnail").inner_text().split(":")[1]) <= 1024 * 1024
        page.wait_for_function("document.querySelector('img')?.naturalWidth === 640 && document.querySelector('img')?.naturalHeight === 480")
        assert not errors, errors
        results["viewports"].append({"width": width, "height": height, "openCloseCycles": 10, "firstOpenMs": elapsed[0], "openP75Ms": sorted(elapsed)[math.ceil(len(elapsed)*.75)-1], "modelPixelBounds": bounds, **stats(page)})
        context.close()

    context = browser.new_context()
    context.add_init_script(INSTRUMENT)
    page = context.new_page()
    page.goto(BASE + "?scenario=readonly")
    page.wait_for_load_state("networkidle")
    writes = []
    page.on("request", lambda request: writes.append(request.url) if request.method != "GET" else None)
    entry = page.get_by_role("group", name="3D model entry", exact=True)
    for activation in ["doubleclick", "Enter"]:
        if activation == "doubleclick":
            entry.dblclick()
        else:
            entry.focus()
            entry.press("Enter")
        loaded(page)
        # The installed Radix layer handles Escape at document capture phase.
        # Content's bubble stopPropagation must not prevent dismissal.
        page.keyboard.press("Escape")
        expect(page.get_by_role("dialog")).to_have_count(0)
        expect(entry).to_be_focused()
        assert stats(page)["active"] == 0
        results["cases"].append({"scenario": f"focus-{activation}-Escape", "restoredTo": "3D model entry"})
    expect(page.get_by_test_id("thumbnail")).to_have_text("none")
    page.wait_for_function("document.querySelector('img')?.naturalWidth === 640")
    assert not writes
    results["cases"].append({"scenario": "readonly", "writes": len(writes), "localCover": True, **stats(page)})
    context.close()

    for scenario, message in [("external", "外部资源"), ("compressed", "压缩"), ("corrupt", "GLB"), ("non-glb", "此格式")]:
        context = browser.new_context()
        context.add_init_script(INSTRUMENT)
        page = context.new_page()
        external_requests = []
        page.on("request", lambda request: external_requests.append(request.url) if "attacker.invalid" in request.url else None)
        page.goto(BASE + "?scenario=" + scenario)
        page.wait_for_load_state("networkidle")
        page.get_by_role("button", name="Open viewer", exact=True).click()
        expect(page.get_by_role("alert")).to_contain_text(message)
        assert not external_requests
        assert stats(page)["contexts"] == 0
        expect(page.get_by_role("link", name="下载模型文件", exact=True)).to_be_visible()
        if scenario != "non-glb":
            page.get_by_role("button", name="重试预览", exact=True).click()
            expect(page.get_by_role("alert")).to_contain_text(message)
            page.wait_for_function("Number(document.documentElement.dataset.glbRequests) === 2")
        results["cases"].append({"scenario": scenario, **stats(page)})
        context.close()

    for scenario in ["covers", "slow", "contextlost", "no-webgl"]:
        context = browser.new_context()
        context.add_init_script(INSTRUMENT)
        if scenario == "no-webgl":
            context.add_init_script("const originalGet = HTMLCanvasElement.prototype.getContext; HTMLCanvasElement.prototype.getContext = function(kind,...args){return String(kind).startsWith('webgl')?null:originalGet.call(this,kind,...args);};")
        page = context.new_page()
        page.goto(BASE + "?scenario=" + scenario)
        if scenario == "covers":
            page.wait_for_load_state("networkidle")
            expect(page.locator("img")).to_have_count(20)
            assert stats(page)["contexts"] == stats(page)["requests"] == 0
        elif scenario == "slow":
            page.wait_for_function("Number(document.documentElement.dataset.glbRequests) === 1")
            page.get_by_role("button", name="Open viewer", exact=True).click()
            loaded(page)
            assert stats(page)["peak"] == 1
            page.keyboard.press("Escape")
            expect(page.get_by_test_id("thumbnail")).to_contain_text("image/webp:")
            page.wait_for_function("window.model3dEvidence.active === 0")
        else:
            page.get_by_role("button", name="Open viewer", exact=True).click()
            if scenario == "contextlost":
                loaded(page)
                page.locator("[role=dialog] canvas").evaluate("(c) => c.getContext('webgl2').getExtension('WEBGL_lose_context').loseContext()")
                expect(page.get_by_role("alert")).to_contain_text("上下文")
                assert stats(page)["active"] == 0
                page.get_by_role("button", name="重试预览", exact=True).click()
                loaded(page)
            else:
                expect(page.get_by_role("alert")).to_contain_text("WebGL")
                expect(page.get_by_role("button", name="重试预览", exact=True)).to_be_visible()
                expect(page.get_by_role("link", name="下载模型文件", exact=True)).to_be_visible()
            page.keyboard.press("Escape")
        results["cases"].append({"scenario": scenario, **stats(page)})
        context.close()
    browser.close()
    (OUTPUT / "results.json").write_text(json.dumps(results, indent=2, ensure_ascii=False))
    print(json.dumps(results, indent=2, ensure_ascii=False))
