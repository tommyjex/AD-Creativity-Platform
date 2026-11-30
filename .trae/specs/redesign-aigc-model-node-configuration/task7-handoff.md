# Task7 Handoff

## Stable Result

- Frontend local-input preflight blocker fixed. Task7 7.1/7.2 are checked only for unit/component scope; final browser/full-system acceptance stays Task6.
- `/tmp/task7-regression.log`: 15 suites, 372 tests passed. Includes the complete editor suite (115 tests), floating configuration, local-input UI, image/video validation, bbox references, image normalization/UI, enhancement, face blur and model configuration contracts.
- The viewer editor test emitted two React `act(...)` warnings in that run; no test failures or unhandled errors were reported. This is not a claim of warning-free full-system/browser acceptance.
- `/tmp/task7-component.log`: all 14 new editor submission cases passed (7 node types x local/wired). These cases also pass in the final regression above; counts overlap.
- `/tmp/task7-typecheck.log`: full frontend `npm run typecheck` passed.
- `/tmp/task7-lint.log`: scoped ESLint passed with zero warnings.
- `/tmp/task7-diff-check.log`: `git diff --check` passed.
- Earlier stable unit checkpoint: `/tmp/task7-unit.log`, 184 tests passed. Final regression supersedes it.

## Changes And Ownership

- Added `frontend/lib/aigc/validation-inputs.ts`: valid incoming edges use the existing connection validator, including legacy modality aliases. Wired count/asset IDs exclusively win per port; otherwise use local prompt presence and ordered local asset IDs. Runtime-producing wires do not need provider results to be considered connected.
- Updated `seedream-image.ts`: effective inputs satisfy required ports and existing limits; local edit-image input selects image output. Both edit ports remain connectable before a wire selects the target, so retained local edit images cannot override a wired layer. Decomposition metadata checks inspect effective assets.
- Updated `video-generation.ts`: active ports use effective prompt/assets for required inputs, model limits, audio-only and edit/extend requirements. Existing inspected duration checks use effective references; inactive local references are not inspected.
- `video-face-blur.ts` was inspected and covered by tests, but needed no production edit: its preflight checks only mask parameters and does not demand wired video.
- No production changes to `aigc-editor.tsx`, harness, store, flow, run-scope, registry or backend. Existing changes by other owners preserved. No commits, approvals or live/provider calls.
- Added `aigc-task7-validation.test.ts` (29 tests), added 14 submission tests to `aigc-editor.test.tsx`, corrected one existing error-message assertion, and repaired two validation fixtures to use real valid sources/plain-text wires instead of dangling sources or invalid downstream bbox references.

## Verified Behavior

- Local and wired submission variants for LLM, image-to-image, historical text-to-image, video generation, enhancement, face blur and subtitle extraction. Real editor execute/preflight/save code is exercised; only API responses and canvas geometry are mocked.
- Latest local prompt and ordered typed image/video references survive save before run creation; request revision, from-node scope and request ID are asserted.
- Image text/generate/edit/decomposition operations; video text/first/first-last/multimodal modes; valid connected overrides, malformed-edge fallback, dormant fields, model limits, existing asset metadata checks and advisory-only prompt-length behavior.
- Historical wired bbox prompt/image pair remains valid and unmodified. Existing bbox compiler and mode normalization regressions pass.

## Remaining Acceptance

- Task6 owns browser acceptance at all three specified viewports, full frontend suite/build, and six-class success/output/re-run chains. This work proves mocked submission and unit/component behavior, not provider execution quality or full browser acceptance.
- Existing stale-mode wires and excessive wired connection counts still produce structural errors. Local fallback does not silently repair or delete invalid graph structure.
- Frontend dormant-input handling is verified here only; no new backend validation/cache claims are made. Consult the independent backend handoff for backend limitations.
- Production helper/test ownership released for parent integration.

## Reproduction

Run from `frontend`:

```bash
npx vitest run tests/aigc-editor.test.tsx tests/aigc-model-config-floating.test.tsx tests/aigc-model-local-inputs-ui.test.tsx tests/aigc-task7-validation.test.ts tests/aigc-seedream-image.test.ts tests/aigc-video-generation.test.ts tests/aigc-media-validation.test.ts tests/aigc-seedance-flash-ui.test.tsx tests/aigc-image-generation-contract.test.ts tests/aigc-image-generation-ui.test.tsx tests/aigc-image-config.test.ts tests/aigc-bbox-references.test.ts tests/aigc-video-face-blur-contract.test.ts tests/aigc-video-enhancement-contract.test.ts tests/aigc-model-configuration-contract.test.ts > /tmp/task7-regression.log 2>&1
npm run typecheck > /tmp/task7-typecheck.log 2>&1
npx eslint lib/aigc/validation-inputs.ts lib/aigc/seedream-image.ts lib/aigc/video-generation.ts lib/aigc/video-face-blur.ts tests/aigc-task7-validation.test.ts tests/aigc-seedream-image.test.ts tests/aigc-image-generation-contract.test.ts tests/aigc-editor.test.tsx --max-warnings=0 > /tmp/task7-lint.log 2>&1
git diff --check > /tmp/task7-diff-check.log 2>&1
```
