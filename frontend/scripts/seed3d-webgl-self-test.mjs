import assert from "node:assert/strict";
import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { chromium, expect } from "@playwright/test";
import { buildGlb, inspectGlb } from "./seed3d-acceptance-fixture.mjs";
import { observeWebGL } from "./seed3d-webgl-observer.mjs";

// Harness calibration only. This deliberately does not mount product components,
// and must never be counted as a product viewer/acceptance PASS.
export async function selfTestWebGL(output) {
  const root = path.resolve(import.meta.dirname, "../node_modules/three");
  const allowed = new Map([
    ["/three.module.js", "build/three.module.js"],
    ["/three.core.js", "build/three.core.js"],
    ["/GLTFLoader.js", "examples/jsm/loaders/GLTFLoader.js"],
    ["/utils/BufferGeometryUtils.js", "examples/jsm/utils/BufferGeometryUtils.js"]
  ]);
  const server = http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://localhost");
      if (allowed.has(url.pathname)) {
        response.writeHead(200, { "content-type": "text/javascript" });
        response.end(await readFile(path.join(root, allowed.get(url.pathname))));
      } else if (url.pathname === "/fixture.glb") {
        response.writeHead(200, { "content-type": "model/gltf-binary" });
        response.end(buildGlb());
      } else if (url.pathname === "/") {
        response.writeHead(200, { "content-type": "text/html" });
        response.end(`<!doctype html><html><head><title>GPU Observer Calibration Only</title>
          <script type="importmap">{"imports":{"three":"/three.module.js"}}</script>
          </head><body><canvas id="blank"></canvas><div id="host"></div>
          <script type="module">
          import * as THREE from "/three.module.js";
          import { GLTFLoader } from "/GLTFLoader.js";
          const blank = document.getElementById("blank").getContext("webgl2");
          blank.clearColor(0.2, 0.3, 0.4, 1);
          blank.clear(blank.COLOR_BUFFER_BIT);
          blank.getExtension("WEBGL_lose_context").loseContext();
          const renderer = new THREE.WebGLRenderer({ antialias: true });
          renderer.setSize(640, 480);
          document.getElementById("host").appendChild(renderer.domElement);
          const scene = new THREE.Scene();
          scene.background = new THREE.Color("#20242a");
          scene.add(new THREE.HemisphereLight(0xffffff, 0x445566, 3));
          const light = new THREE.DirectionalLight(0xffffff, 4);
          light.position.set(4, 5, 6); scene.add(light);
          const camera = new THREE.PerspectiveCamera(38, 4/3, 0.01, 100);
          camera.position.set(3, 2, 3); camera.lookAt(0, 0, 0);
          const gltf = await new GLTFLoader().loadAsync("/fixture.glb");
          scene.add(gltf.scene);
          const render = () => renderer.render(scene, camera);
          render();
          window.calibration = {
            rotate: () => { gltf.scene.rotation.y += 0.7; render(); },
            dispose: () => {
              gltf.scene.traverse((node) => {
                node.geometry?.dispose();
                const materials = node.material ? (Array.isArray(node.material) ? node.material : [node.material]) : [];
                for (const material of materials) {
                  material.map?.dispose(); material.dispose();
                }
              });
              renderer.dispose(); renderer.forceContextLoss();
            }
          };
          </script></body></html>`);
      } else { response.writeHead(404); response.end(); }
    } catch { response.writeHead(500); response.end(); }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  let browser;
  const report = { status: "HARNESS_SELF_TEST_ONLY", fixture: inspectGlb(buildGlb()) };
  try {
    browser = await chromium.launch({
      headless: true, args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"]
    });
    const context = await browser.newContext({ serviceWorkers: "block" });
    const origin = `http://127.0.0.1:${server.address().port}`;
    await context.route("**/*", (route) => new URL(route.request().url()).origin === origin
      ? route.continue() : route.abort());
    await context.addInitScript(observeWebGL);
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(origin, { waitUntil: "networkidle" });
    await expect.poll(() => page.evaluate(() => typeof window.calibration)).toBe("object");
    const before = await page.evaluate(() => window.__seed3dQA.snapshot());
    assert.equal(before.contexts[0].firstPixelsAt, null, "Blank clear cannot establish rendered-model evidence");
    assert.equal(before.contexts[0].draws, 0);
    const rendered = before.contexts[1];
    assert(rendered.firstPixelsAt !== null && rendered.uniqueColors > 16 && rendered.draws > 0);
    await page.evaluate(() => window.calibration.rotate());
    const after = await page.evaluate(() => window.__seed3dQA.snapshot());
    assert.notEqual(after.contexts[1].lastHash, rendered.lastHash);
    report.screenshot = path.join(output, "harness-calibration.png");
    await page.screenshot({ path: report.screenshot });
    await page.evaluate(() => window.calibration.dispose());
    const disposed = await page.evaluate(() => window.__seed3dQA.snapshot());
    assert.equal(disposed.activeContexts, 0);
    assert.deepEqual(errors, []);
    report.nativeEvidence = { before, after, disposed };
    report.browser = browser.version();
    await context.close();
    return report;
  } finally {
    await browser?.close();
    await new Promise((resolve) => server.close(resolve));
  }
}
