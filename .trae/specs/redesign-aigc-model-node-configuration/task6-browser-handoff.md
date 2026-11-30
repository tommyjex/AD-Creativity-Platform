# Task6 Browser Evidence

## Scope

- Executed the guarded real-editor UI harness against the existing HTTPS development server after Task7 completion.
- Viewports: `1440x900`, `834x1112`, `390x844`.
- Business/auth/save/run/upload/assets responses remain in-memory fixtures. No provider or backend business requests were forwarded. No database was contacted.
- Only the browser harness was edited. No implementation changes or commits.
- Main Task6 completion and broad checklist items remain unchecked. Observed checkpoints below do not imply full acceptance.

## Current Full Run

- Command: `PATH=/opt/homebrew/opt/node@22/bin:$PATH PLAYWRIGHT_ARTIFACTS_PATH=/tmp/model-node-browser/final node scripts/verify-aigc-model-configuration.mjs --run --implementation-ready`
- Log: `/tmp/model-node-browser-final.log`.
- Reports, screenshots and Playwright traces: `/tmp/model-node-browser/final`.
- Final execution completed with exit code 1: 0 passing scenarios, 39 failing scenarios. This aggregate includes scenarios whose UI objective passed but clean-console/network acceptance failed.
- Full scenarios: seven direct families, LLM existing downstream, LLM wired, image wired, interactions, viewer, template, repeated at all three sizes.
- All 30 flow scenarios pass config opening, applicable controls and latest-draft flush/scoped POST. They then fail immediate managed-output display. No full direct chain passes.
- Rerun preservation and reload restoration remain `NOT_RUN` behind output-display failures.

## Implementation Failures

1. First failure: `1440x900-llm-direct-flow-admin`, managed-output display.
   - Expected one `.react-flow__node[data-id="model-config-controlled-04665e0c-1130-4d56-9c58-2ba64eaf5362-managed-output"]`; observed zero after 5 seconds.
   - Save revision 2 and guarded success POST 201 are captured. The screenshot shows the completed run and retained prompt but no output.
   - Screenshot: `/tmp/model-node-browser/final/1440x900-llm-direct-flow-admin-check-4.png`.
   - Trace/JSON: same scenario filename with `.zip` / `.json`.
   - No pipeline GET occurs after success for LLM/subtitle. Supplemental source evidence: the refresh detector in `aigc-editor.tsx` uses `AIGC_MODEL_OUTPUT_MATERIALIZATION`, which excludes these two types; `AIGC_MODEL_PRIMARY_OUTPUTS` includes them.
2. Image/video managed outputs disappear during the subsequent autosave.
   - Example: `/tmp/model-node-browser/final/1440x900-image_to_image-direct-flow-admin.json`.
   - Guard adds output/edge at revision 3; the next PUT saves revision 4 with only the original nodes/edges. Expected retained managed node/edge; observed removal.
   - Enhancement/face-blur cases can use revisions 3 -> 4 -> 5 because of an earlier parameter save. Same removal evidence.
   - This is controlled frontend synchronization evidence, not proof of backend/MySQL data loss.
3. Unexpected existing debug traffic prevents clean-network/console acceptance.
   - `POST http://127.0.0.1:7777/event` is blocked, never forwarded, and causes resource 409 console errors.
   - Supplemental source locations: `aigc-editor.tsx` autosave/server-rebase/upload and `editor-store.ts` merge instrumentation.
   - Do not whitelist or suppress this traffic to produce a green report.

## Independent Observed Checkpoints

Evidence: `/tmp/model-node-browser/independent/report.json`, with pending-only retries in `/tmp/model-node-browser/pending/report.json`.

- [x] Prompt enlargement Dialog closes before float on Escape, retains edited prompt, and reopening restores it: all three sizes.
- [x] Delete/Backspace in the prompt do not delete the node; form wheel does not zoom the canvas: all three sizes.
- [x] Native select interaction and asset Dialog search/Escape retain float ownership: all three sizes. Native-select Escape itself is not separately proved.
- [x] Image selection confirmation, order, reference removal without asset deletion, controlled PNG upload and saved ordered IDs: all three sizes.
- [x] Viewer prompt is readonly, selects disabled, picker/upload/generate absent, zero writes; template prompt saves but cannot execute: all three sizes.
- [x] Preloaded controlled output image has `object-fit: contain`, natural size 64x32, and double-click enlargement: all three sizes.
- [x] Preloaded controlled subtitle displays text and downloads exact original SRT bytes: all three sizes. Tablet passed its pending retry after an earlier page-load timeout.
- [x] Wheel zoom changes the real anchor size while float width remains 440px desktop/tablet and 366px phone; footer remains reachable at that stage.
- [x] Details entry reuses float and an uncovered real edge click closes it: desktop/tablet only.

Preloaded outputs test media UI only. They are not UI submissions, backend materialization, or successful reruns. Scenario cleanliness still fails due to blocked debug requests.

## Remaining Browser Limits

- Native video: contain, `controls=true` and uncovered bottom-control hit test pass, but real click leaves `paused=true` rather than expected `false` at all sizes. Play/pause acceptance fails; exact screenshot/trace in `/tmp/model-node-browser/pending/<viewport>-video_generation-direct-media-admin-check-1.png` and matching `.zip`. The fixed native-control coordinate may be sensitive to the scaled player, so this is not a proven implementation root cause.
- Add-only did not open a float. The earlier isolated 3px/20px gesture check passed on tablet/phone. Desktop is unverified: an added node overlapped the title; attempted Delete cleanup did not remove it. Do not claim all-viewports 4px acceptance.
- Same-node self-click is not separately proved after the helper's already-open shortcut. Outside/reopen and switching were observed on desktop/tablet; on phone the other model's bottom float covers the target title.
- Geometry beyond wheel zoom remains incomplete: toolbar zoom may move the title offscreen; mobile float covers bottom canvas controls. Edge avoidance and offscreen-close assertions were not reached. DOM `isVisible()` alone was not accepted as onscreen evidence.
- Phone edge click has no uncovered interaction point in this fixture. Non-model details/results interactions, breakpoint changes, Popover-specific dismissal, output-image download and multitrack subtitle wiring were not independently verified.
- Production route 404 remains `NOT_RUN`: no running production origin supplied.
- Provider quality, actual cache/executor semantics, concurrency, transactions and MySQL remain outside browser scope.

## Harness Corrections

- Use real title hook rather than fixed unscaled node click offsets.
- Select only enabled enhancement parameters.
- Separate captured flush/POST evidence from managed-output rendering checks.
- Preserve per-check failure screenshots and run independent interaction groups on fresh fixtures.
- Preload clearly labeled controlled outputs for independent media verification.
- Click a real SVG edge point rather than requiring a nonzero-height horizontal path bounding box.
- Test video bottom controls rather than rejecting the intentionally covered center.
- Preserve prior artifacts and support `--independent --pending-from=<report.json>` for pending objectives only.
- Scoped harness ESLint and `git diff --check` pass.
