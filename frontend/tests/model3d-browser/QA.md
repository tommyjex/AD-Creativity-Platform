# Task 7 Standalone Viewer QA

Authoritative scope: `.trae/specs/add-aigc-seed3d-generation-node/spec.md`, R5/R6 and the standalone portion of R7.
No provider calls, dependency installation, commits, integration-owned edits, or direct cover uploads were performed by this implementation.

## Integration Contract

- Types and policy helpers: `lib/aigc/model3d-preview.ts`.
- `Model3DPreviewSource`: the agreed `assetId`, `contentVersion`, `format`, optional `glbUrl`, required `downloadUrl`, optional `thumbnailUrl`, `fileName`, `byteSize`, `textureMaxDimension`, `previewUnavailableReason`.
- `Model3DThumbnail`: `assetId`, `contentVersion`, `renderVersion`, `blob`. Current render version: `neutral-room-v1`.
- `AigcModel3DPreview`: `source`, `visible`, optional `autoThumbnail` (default true), `onOpen`, `onThumbnail`, `onPreviewError`, `className`.
- `AigcModel3DViewer`: `source`, `open`, `onOpenChange`, optional `onThumbnail`, `onPreviewError`.
- `onThumbnail` accepts `Model3DThumbnail` and may return `void` or `Promise<void>`. Persistence rejection is isolated from model success and interactive viewing. `onPreviewError` receives a sanitized `Error`.
- Read-only callers omit `onThumbnail`; local covers still work. There are no write API calls in the viewer.
- Map the storage owner's `metadata.cover_url` to `source.thumbnailUrl`. A GLB static cover displays even with `glbUrl=null` or `previewUnavailableReason` set. Those fields still block GLB loading/opening. Non-GLB sources never display a model cover.
- Keyboard/mobile activation and the 4px node gesture remain integration-owned. The browser harness uses the actual `useAigcNodeSurfaceActivation` hook and an equivalent focusable group/Enter handler.

## Verified

31 focused tests:

- Policy: known <=64 MiB, known <=4096 textures, GLB-only background work; versioned bounded blob cache.
- Actual GLTFLoader parsing of deterministic GLB, geometry/material disposal, corrupt headers/chunks, external URI rejection, unsupported compression and required extensions.
- Exclusive renderer budget, viewer priority, abort during parsing, same-version request coalescing, queued background work satisfied by a viewer-generated cover.
- Same-origin fetch, redirect rejection policy, bounded streaming, close abort.
- Hidden/static cards, 20 covers, unknown-size/8K/non-GLB behavior, persisted library covers despite interactive unavailability, local-to-persisted URL replacement.
- Viewer close, retry, reset, source replacement, unmount, and cover-encoding failure isolation.

Whole-project TypeScript and scoped ESLint passed. The isolated production bundle builds successfully. Vite emits expected warnings for Next/Radix `use client` directives and Three.js chunk size; this is not the application's Next.js production build.

Browser: headless Chromium 151.0.7922.34, device scale factor 3, renderer pixel ratio capped at 2.
Fixture: deterministic 1,984-byte GLB; 24 vertices, 12 triangles, standard PBR material, embedded 1x1 PNG, translated non-cubic geometry.
GLB responses are in-memory fixtures; no supplier or storage-network performance is implied.

| Viewport | Cycles | First Open | Open P75 | GLB Requests | Peak Active Contexts | Contexts / Textures / Buffers / RAF After Close |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| 1440x900 | 10 | 2740.1 ms | 2515.2 ms | 10 | 1 | 0 / 0 / 0 / 0 |
| 834x1112 | 10 | 2664.4 ms | 1936.4 ms | 10 | 1 | 0 / 0 / 0 / 0 |
| 390x844 | 10 | 1512.0 ms | 1528.7 ms | 10 | 1 | 0 / 0 / 0 / 0 |

These are observed open-to-ready timings including Playwright input/wait overhead, not a cold-first-preview P75 benchmark or an ultra/8K performance claim.

Additional browser evidence:

- Pixel assertions verify actual rendered geometry and full framing, not only a canvas DOM element.
- Orbit, zoom, pan, reset, mobile single-touch orbit and two-touch pinch/pan change rendered pixels. Reset restores the original pixels.
- No ongoing RAF callbacks during a 300ms idle observation.
- Actual 640x480 WebP covers, <=1 MiB.
- Double-click and Enter opening followed by Escape restores focus to the same entry group. Button opening also restores its focus across all 30 cycles.
- Escape works with `Dialog.Content.onKeyDown.stopPropagation`: installed Radix listens at document capture phase, before the React bubble handler.
- Read-only viewing generates a local cover, with zero writes.
- Twenty static library covers: zero GLB requests and zero WebGL contexts, including sources deliberately marked unavailable for interactive preview.
- Background fetch preemption: only one active context; aborted background fetch plus viewer fetch total two requests. The resumed background job reuses the viewer's cover.
- External URIs, corrupt GLB and unsupported compression: meaningful error, download, preview-only retry; zero external requests and zero WebGL contexts.
- Non-GLB: download fallback, zero GLB requests.
- Missing WebGL and actual context loss: error and retry/download; context-loss retry succeeds.
- All model/environment GPU buffers and non-placeholder textures are explicitly disposed on normal close. Three.js's four internal placeholder textures are released by forced context destruction. Context-loss tests count resources lost involuntarily separately.

## Reproduce

From `frontend`:

```bash
npx vitest run tests/aigc-model3d-preview.test.ts tests/aigc-model3d-components.test.tsx tests/aigc-model3d-runtime.test.ts
npm run typecheck
node tests/model3d-browser/server.mjs --build
node tests/model3d-browser/server.mjs
```

With the isolated server running, from the repository root:

```bash
.venv/bin/python frontend/tests/model3d-browser/verify.py
```

Evidence is written to `/tmp/model3d-viewer-evidence/results.json` and viewport-specific PNG screenshots. Override the directory with `MODEL3D_EVIDENCE_DIR`. The isolated server uses port 4179 and does not start or change the main application.

## QA Ownership And Limits

- Integration QA owns `metadata.cover_url` mapping, real asset-library refresh after upload, batch metadata request count, server cover persistence/permissions, history, node deletion, route navigation, and the full Next.js build.
- Callback wiring and node activation need full-canvas regression coverage; the isolated harness verifies the same gesture hook but does not mount the entire editor.
- Draco, Meshopt and KTX2 are explicitly rejected. No decoders or CDN requests are configured.
- Only self-contained GLB is rendered. ZIP extraction and identifying the correct GLB are storage-owned. All other formats remain download-only.
- Automated GLTF parsing itself is not interruptible inside Three.js. Cancellation immediately disposes the renderer and aborts fetch; the exclusive lease remains held until parsing settles and late resources are disposed. A waiting viewer can therefore briefly remain in loading state.
- Automatic work is capped at 64 MiB and 4K; active viewing has a 512 MiB fetch limit and checks actual texture dimensions against the GPU limit. This is not proof that all devices can load large models.
- No real Seed3D artifacts, 8K/ultra load tests, paid generation, Safari/Firefox validation, production HTTP/auth validation, or full application acceptance are claimed.
