# Task4 Handoff

## Completed

- Task4 4.1-4.5 checked from core component/editor verification. Layout and gesture behavior have unit/component evidence; full browser acceptance remains Task6.
- Own changes: `aigc-editor.tsx`, new `aigc-model-config-floating.tsx`, new `aigc-model-local-inputs.tsx`, related core tests and Task4 documentation.
- No edits by Task4 to `editor-store.ts`, `aigc-flow-node.tsx`, result projection, or run scope. No commits or billed provider calls.
- Explicit model clicks/details open one temporary float. Store selection, adding nodes, and run refresh do not open it. Non-model configuration and explicit result/run views remain available.
- Screen-pixel geometry follows measured node bounds: 12px below, 440px desktop width, above/clamped fallback, canvas width below 640px uses a bottom float capped at 70% canvas height. Offscreen/deleted/retyped nodes close without moving the viewport.
- Portal ownership uses React capture plus deferred document capture, including controls that stop native bubbling. Auxiliary layers and native selects get Escape precedence; form wheel and Delete/Backspace are protected.
- Local prompts and ordered assets per active port use current Store configuration. Existing asset Dialog/upload is reused; uploads preserve edits made while pending. Valid wires show read-only text/media previews and retain hidden local inputs.
- Existing parameter forms, 800ms autosave, flush-before-execution, duplicate guards, template/read-only rules are reused.
- Shared `AigcSubtitlePreview` replaces the private editor SRT renderer/parser. Subtitle configuration and immediate output dispatch are typed separately from image/video/audio. Added open-float dirty-draft/server-output merge coverage.
- Updated legacy editor tests to explicit float/result/run actions and measurable node anchors.

## Evidence

- `/tmp/task4-tests.log`: 3 suites, 118 tests passed.
- `/tmp/task4-typecheck.log`: full `npm run typecheck` passed.
- `/tmp/task4-lint.log`: scoped ESLint over all six owned frontend/test files passed, zero warnings.
- `/tmp/task4-diff-check.log`: `git diff --check` passed.
- No production build or browser acceptance executed by Task4; separate agents own these checks.

## Stable Browser Hooks

- Float: `[data-testid="aigc-model-config-floating"]`.
- Float attributes: `data-model-config-owner="<node-id>"`, `data-model-type="<node-type>"`, `data-placement="below|above|clamped|bottom"`.
- Anchor: real `.react-flow__node[data-id="<node-id>"]` inside the canvas section. Mocked selection alone must not open configuration.
- Prompt: `#model-local-prompt-<node-id>`.
- Inputs: `[data-model-input-port="<port-id>"]`; valid wired preview: `[data-testid="model-wired-<port-id>"]`.
- Execute: `[data-testid="aigc-model-config-execute"]`, `data-execution-state="idle|pending|running"`.
- Actions: `关闭模型配置`, `查看结果`, `查看运行`, `放大模型提示词`.
- Asset/upload buttons retain existing Dialog labels and per-port labels; asset choice is confirmed only by `确认选择`.

## Parent Integration

- Frontend `definitionValidationIssue` still calls wired-only validators in `seedream-image.ts`, `video-generation.ts`, and `video-face-blur.ts`; these modules have no `local_prompt`/`local_asset_ids` handling at handoff. Adapt their existing preflight rules to effective local inputs before claiming direct execution of all models. Do not add provider content hard-validation.
- Core tests prove local LLM flush/submission and branch/duplicate safeguards, not standalone execution of all six model classes.
- Task6.5 old editor assertions and missing asset selectors are fixed in core evidence. Keep its browser-context/full-integration portion pending until the separate agents report.
- Browser harness still needs real geometry/ReactFlow pointer gestures, nested Dialog/Popover/native-select Escape, all three specified viewport sizes, offscreen/edge positioning, and no horizontal overflow. Keep all saves, uploads, and run creation controlled; do not enable real billed providers.
- Task5 5.3 remains pending browser evidence; core open-floating dirty draft/server output merge now passes.
