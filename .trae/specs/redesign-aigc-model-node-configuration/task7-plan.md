# Task7 Integration Fix Implementation Plan

**Goal:** Unblock model-local execution in frontend preflight without changing execution scope or provider-content policy.

**Architecture:** Resolve valid incoming edges using existing connection validation, with legacy input-node aliases. Each active port uses valid wires exclusively, otherwise local prompt or ordered asset IDs. Preserve structural mode/limit errors and dedicated existing asset metadata checks.

**Tech Stack:** TypeScript, Vitest, React Testing Library.

- [x] Add focused tests for local image/video inputs, ordered typed assets, invalid-edge fallback and connected overrides.
- [x] Implement effective validation inputs in the validation helper boundary; preserve image edit output selection and dormant fields.
- [x] Add mocked editor submission tests for LLM, image (including historical text-to-image), video, enhancement, face blur and subtitle.
- [x] Run targeted regressions, TypeScript, scoped ESLint and diff checks, saving complete output to `/tmp/task7*.log`.
- [x] Record only verified unit/component evidence for 7.1/7.2; leave browser/full-system acceptance with Task6. No commits or live calls.
