# Task9.1/9.2 Sync Fix Plan

Goal: restore current-run output refresh without stale autosave overwrites.

Architecture: use one canonical typed primary-output mapping for materialization,
migration and projection. Apply coordinator rebases to the editor store before
publishing the revision, so save acknowledgement cannot acknowledge the old graph.
Keep optimistic revision checks and terminal 409 behavior.

## Steps

- [x] Read the exact 39-failure handoff and image/LLM JSON evidence; inspect backend
  Memory/MySQL expected_revision checks and controlled harness guards.
- [x] Confirm frontend ownership release in handoffs; inspect active processes.
- [x] Add failing coordinator/store publication-race and editor success-refresh tests.
- [x] Unify typed materialization mapping, install rebased store draft synchronously,
  remove editor/store localhost instrumentation.
- [x] Make controlled revision mismatches return backend-shaped 409 without mutation;
  extend guard self-test. Leave all other browser interactions with the next owner.
- [x] Run focused and related regression tests, TypeScript, scoped lint and diff
  checks; retain full `/tmp/task9-sync*.log` evidence.
- [x] Mark only verified 9.1/9.2 and document stable fixture semantics and pending
  9.3/9.4 interaction/browser acceptance. No provider calls or commits.
