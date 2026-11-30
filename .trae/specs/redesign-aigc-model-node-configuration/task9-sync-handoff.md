# Task9.1/9.2 Ownership Release

Frontend sync implementation and controlled revision-guard ownership released.
Parent/browser owner may now run full39 and final frontend gates. No full39 rerun
was performed in this task. No provider, database, backend writes or commits.
Existing dirty-worktree implementation was preserved.

## Root Cause And Changes

- `types.ts`: one canonical seven-family `AIGC_MODEL_OUTPUT_MATERIALIZATION`;
  `AIGC_MODEL_PRIMARY_OUTPUTS` aliases it. LLM/text and extraction/subtitle now
  participate in the existing success/reuse refresh detector. Asset modalities
  remain `image_asset`, `video_asset`, `subtitle_asset` in registry ports; nodeType
  and outputHandle remain `image`, `video`, `subtitle`. Registry behavior unchanged.
- `autosave-coordinator.ts`: optional synchronous `onRebase` installs the merged
  editor draft before publishing the new saved revision. `aigc-editor.tsx` uses it
  instead of a later Promise callback.
- Previously a clean rebase published revision 3 while the store still had the
  old graph. The saved-state effect could mark that old graph saved at revision 3,
  notify autosave with the old graph, and make the deferred store rebase reject
  revision 3 as duplicate. The subsequent PUT could legitimately use revision 3
  yet delete output additions. This is not dependent on accepting stale writes.
- No changes to existing merge policy, history isolation, terminal 409 handling,
  expected_revision submission, retry policy, or backend repository semantics.
- Removed all six localhost debug POST call sites and their region markers from
  editor/store. No network whitelist, error suppression, new console output or
  changes to TLS/model-raw logging contracts.

## Stable Fixture Semantics

`scripts/verify-aigc-model-configuration.mjs` already checked revision equality;
it did not silently accept stale PUTs. Minimal changes only:

- PUT and armed Run POST revision mismatches return HTTP 409 with
  `detail: { code: "invalid_state", message: "AIGC pipeline revision conflict" }`
  (template PUT uses the corresponding template message), matching AIGC routes.
- Rejected requests do not mutate state, add saves/submissions, or become
  `handlerErrors`. They remain observable network conflicts, not suppressed.
- Self-test submits a stale PUT after output materialization and verifies exact
  graph preservation, unchanged save count, and zero handlerErrors.
- Existing unknown API/provider blocking remains fail-closed. Output creation
  remains synthetic and does not prove backend transaction behavior.
- `model-configuration-acceptance-fixture.mjs` was not changed. Browser scripts
  and remaining interactions are now owned by the parent/browser agent.

Backend source verification: Memory checks current revision under its lock;
MySQL checks revision with its row-locked pipeline; the AIGC route maps a mismatch
to HTTP 409/invalid_state. No backend mutation was needed for this fix.

## Regression Evidence

- `/tmp/task9-sync-red.log`: initial focused run failed in the new missing-output
  and pre-publication installation assertions. The initial subtitle editor case
  also exposed an invalid test-only local_prompt; corrected to video asset edits.
- `/tmp/task9-sync-races.log`: 36 coordinator/output-sync tests passed, including
  in-flight stale PUT/409 with edits during the GET wait and safe revision-3 PUT.
- `/tmp/task9-sync-final-tests.log`: final **263 tests / eight files passed**.
  New coverage includes canonical map/registry modality consistency; clean and
  dirty GET graph installation before saved acknowledgement; in-flight stale
  PUT stopped by strict revision equality; edits made during rebase retained;
  scoped LLM flush/POST/success/GET/pending PUT; four model-family refresh cases;
  selected node, floating owner, draft, geometry and viewport preservation.
  Existing projection/history, migration, merge/remapping, undo/redo, conflict and
  autosave regression tests passed.
- `/tmp/task9-sync-typecheck.log`, `/tmp/task9-sync-lint.log`,
  `/tmp/task9-sync-fixture.log`, `/tmp/task9-sync-diff.log`,
  `/tmp/task9-sync-debug-absence.log`: all commands below exit 0.
  Fixture report says PREPARED_NOT_RUN: guard self-tests only, not browser acceptance.

## Exact Commands

Run from `/Users/bytedance/AD-Creativity/frontend`:

```bash
env PATH="/opt/homebrew/opt/node@22/bin:$PATH" npm test -- tests/aigc-task5-output-sync.test.ts tests/aigc-editor.test.tsx tests/aigc-autosave-coordinator.test.ts tests/aigc-editor-store-v2.test.ts tests/aigc-definition-migration-v2.test.ts tests/aigc-result-projection.test.ts tests/aigc-run-scope.test.ts tests/aigc-model-configuration-contract.test.ts > /tmp/task9-sync-final-tests.log 2>&1
env PATH="/opt/homebrew/opt/node@22/bin:$PATH" npm run typecheck > /tmp/task9-sync-typecheck.log 2>&1
env PATH="/opt/homebrew/opt/node@22/bin:$PATH" npx eslint components/workspace/aigc/aigc-editor.tsx lib/aigc/editor-store.ts lib/aigc/types.ts lib/aigc/autosave-coordinator.ts tests/aigc-task5-output-sync.test.ts tests/aigc-editor.test.tsx scripts/verify-aigc-model-configuration.mjs --max-warnings=0 > /tmp/task9-sync-lint.log 2>&1
env PATH="/opt/homebrew/opt/node@22/bin:$PATH" node scripts/verify-aigc-model-configuration.mjs --self-test > /tmp/task9-sync-fixture.log 2>&1
```

Run from `/Users/bytedance/AD-Creativity`:

```bash
git diff --check > /tmp/task9-sync-diff.log 2>&1
! rg -n '127\.0\.0\.1:7777|debug-point' frontend/components/workspace/aigc/aigc-editor.tsx frontend/lib/aigc/editor-store.ts > /tmp/task9-sync-debug-absence.log 2>&1
```

## Pending Browser Acceptance

9.1/9.2 are checked from implementation/regression evidence only. 9.3/9.4, parent
Task9, full39, production build and full frontend gates remain pending.

Preserve `/tmp/model-node-browser/final` original 39-failure artifacts. Use a new
artifact directory for full39; do not overwrite original JSON or traces.
Remaining issues from task6-browser-handoff.md: real native video play/pause;
desktop 4px drag/add-only proof; mobile target/edge access under float; self-click;
toolbar zoom/offscreen/edge avoidance; non-model details/results; breakpoint and
Popover dismissal; image download; multitrack subtitle wiring; production 404.
These are not claimed fixed or verified here.
