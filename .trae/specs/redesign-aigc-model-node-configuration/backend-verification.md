# Task6 Backend Verification

Date: 2026-11-23. Workspace: `/Users/bytedance/AD-Creativity`.
Interpreter: `.venv/bin/python`; every pytest/Ruff/compile command used `PYTHONPATH=.`.
No implementation or test files edited. No live providers, approval requests or commits.

## Observed Runs

| Evidence | Result | Scope |
| --- | --- | --- |
| `/tmp/model-node-final-backend-suite.log` | 1030 passed, 15 failed, 3 warnings | Independent broad run while Task3 was still writing: all `test_aigc*.py`, role permissions, auth API, assets, schemas, workspace contracts, structured/TLS/auth logging, Seedance Flash executor. Historical, not a final green gate. |
| `/tmp/model-node-final-backend-focused.log` | 392 passed, 3 failed, 3 warnings | Active Task3 additions collected during verification; invalid bbox and missing subtitle asset-role fixtures. Superseded for materialization by the stable run below. |
| `/tmp/model-node-final-backend-contracts.log` | 332 passed, 3 warnings | Independent contracts, local execution, DAG, schemas, migration, controlled API acceptance, permissions and logging. |
| `/tmp/model-node-final-backend-materialization.log` | 63 passed, 1 warning | Independent stable helper, executor and Memory/SQL repository materialization suites after ownership release. Includes repaired new bbox/detach tests. |
| `/tmp/task3-final-regression.log` | 896 passed, 1 warning | Parent-provided final AIGC suite; log read and result confirmed, not rerun independently. Quiet log has no individual node IDs; scope is the parent's reported AIGC suite. |
| `/tmp/model-node-final-backend-seedance-check.log` | 1 failed, 1 warning | Independent targeted recheck of the extra Seedance Flash failure outside the reported AIGC suite. |
| `/tmp/model-node-final-backend-ruff.log` | Exit 0 | `python -m ruff check backend --select E9,F63,F7,F82`, rerun after Task3 release. |
| `/tmp/model-node-final-backend-compile.log` | Exit 0 | `python -m compileall -q backend`, rerun after Task3 release. |
| `/tmp/model-node-final-backend-diff.log` | Exit 0 before audit edits | `git diff --check`; final post-document check also uses this log. |

Counts overlap; do not sum them. The original broad failures are preserved in their log rather than hidden by selection.

## Evidence Key

All paths below are under `backend/tests/`.

- C: `test_aigc_model_configuration_contract.py`.
- L: `test_aigc_model_local_execution.py`.
- H: `test_aigc_model_output.py`.
- E: `test_aigc_model_output_executor.py`.
- R: `test_aigc_model_output_repository.py`.
- B: broad independent log and released 896-pass AIGC log.
- P: `test_role_permissions.py`.
- G: `test_structured_logging.py`, `test_tls_logging.py`, `test_auth_logging.py`.

PASS means the stated backend behavior has observed passing test evidence, not UI or provider-quality proof. PARTIAL identifies a mixed checkpoint or missing specific acceptance evidence. Checklist numbers refer to the original 43 items, excluding appended notes.

## Backend Checkpoint Audit

| Item | Backend status | Actual evidence / boundary |
| --- | --- | --- |
| 11: independent local model execution | PASS | L `test_local_inputs_resolve_and_planned_hash_matches_execution`: LLM, legacy text-to-image, unified image generation/edit, video modes, enhancement, blur and subtitle extraction submit and succeed without upstream nodes. Ten parameter cases. |
| 12: ordered assets, upload and reference removal | PASS backend | C `test_repository_protects_ordered_dormant_inputs_subtitles_and_frozen_run` checks per-port duplicate/order slots, deletion protection and reference removal in Memory/SQL. B route image/video/audio/subtitle upload tests passed. UI selection/upload belongs to parent. |
| 13: wire priority, no implicit mixing | PASS | L `test_wired_ports_shadow_local_values_without_mixing_or_hash_changes` checks wired prompt/image override and ignored dormant-local changes do not alter effective hash. B existing multimodal resolution tests passed. |
| 14: connected source and old bbox flows | PARTIAL | B executor `test_v2_local_text_compiles_bbox_for_plain_image_to_image`, upstream bbox binding and image-generation RGBA bbox tests passed. Real-source display is frontend. |
| 15: model capability/mode controls | PASS backend | C `test_tools_do_not_accept_local_prompt`; L `test_local_video_inputs_retain_mode_and_availability_rules` rejects disabled ports, unsupported audio-only, missing edit video and unavailable assets. Parameter visibility is frontend. |
| 16: local-config persistence vs UI state | PASS backend | C local roundtrip/old defaults and template sanitization passed. Autosave and UI visibility serialization are frontend. |
| 17: flush/conflict/draft protection | PARTIAL | B pipeline revision conflict and template/save tests passed. Flush ordering and draft retention are frontend; extra Flash cache test still uses obsolete revision 0. |
| 18: branch isolation and active-task behavior | PASS backend | L `test_single_local_model_executes_reuses_cache_and_isolates_invalid_branch` leaves unrelated invalid branch IDLE. B scope/idempotency/cancellation tests passed. Floating-panel closing and duplicate UI submission are frontend. |
| 19: immutable run snapshot | PASS backend | C frozen-run test; R `test_repository_text_subtitle_rerun_preserves_user_edits_and_edges` checks both old/new snapshot equality; B frozen retry and repository snapshot isolation passed. |
| 20: templates and viewer restrictions | PASS backend policy | P write/read role matrices, viewer rejection before side-effect dependencies and `test_every_api_route_declares_an_authentication_policy` passed. C template binding scrub and B template edit/instance tests passed. No template-run endpoint is exposed. No dedicated six-family viewer upload/run integration matrix was run. |
| 21: LLM managed text and ports | PASS | E `test_executor_text_subtitle_success_and_cache_hooks[llm]` creates text output, preserves manual edge, reuses cache without task attempts. H modality roundtrip verifies both text handles. |
| 22: managed image/video outputs | PASS | E image success/cache and primary-video tests; H `test_primary_modalities_roundtrip_and_detach` enhancement/blur/image cases; B video execution tests. Schema mapping includes legacy/unified image and video generation. This is combined helper/runtime evidence, not a unified six-family API acceptance run. |
| 23: subtitle output, SRT and multitrack | PARTIAL | E subtitle success/cache; H subtitle roundtrip/handles; R subtitle rerun/detach passed. B SRT upload and multitrack contracts passed. SRT preview/download UI and generated-subtitle-to-multitrack browser flow not verified here. |
| 24: layer-specific workflows and main-image guard | PARTIAL | B layer operation resolution, port-specific structured projection, snapshot and asset cleanup tests passed. Helper `_primary_content` only accepts ASSETS for image. No focused materialization test with actual LAYER_SET/IMAGE_LAYER/EDITED_LAYER results was found; do not claim this dedicated guard acceptance complete. |
| 25: right-side collision-free placement | PASS | H `test_materialization_creates_one_primary_image_in_nearest_free_slot` checks blocked first slot at x=620 and alternate y=200; existing blocker preserved. R rerun preserves user positions. |
| 26: existing/manual downstream preservation | PASS | H `test_materialization_keeps_other_outgoing_edge_and_skips_unavailable`, `test_rerun_updates_when_source_output_has_another_downstream`; E/R text/subtitle manual/extra edge assertions passed. |
| 27: same ID and user fields on rerun | PASS | H image rerun and R text/subtitle rerun check ID, position, size, custom name, viewport and additional edges. H replaced-image annotation cleanup passed in stable run. |
| 28: unique managed provenance | PASS | C managed-output uniqueness/partial/conflicting text provenance; H parser never adopted, duplicate/mismatched source rejection and managed-edge deduplication; R four-thread Memory duplicate materialization produces one output/revision. Native MySQL concurrency excluded. |
| 29: primary image only / no tail-frame output | PASS | H primary ordinal and video-tail detach tests; E primary-video/tail-image ignored and multi-image success tests passed. |
| 30: cache hooks, failed/canceled/unavailable guard | PASS | E image/text/subtitle cache reuse; failed/unavailable and late cancellation tests. R rejected failed/canceled/running/uncommitted results and H unusable text/subtitle cases passed. |
| 31: detach keeps content and permits recreation | PASS | H modality detach/recreate cases; R `test_repository_detach_preserves_content_and_rebuilds_new_node` text/subtitle in Memory/SQL; backup asset retained test passed. |
| 32: local asset protection, cache and summary | PASS | C ordered dormant local references protected; L prompt/order/replacement/content-metadata hash invalidation and planned-vs-resolved hash equality; frozen local prompt/input snapshot checked by L branch test. |
| 33: atomic persistence, revision and reload | PASS Memory/SQLite SQL | R latest-definition/ref persistence, revision preservation and injected-write atomic rollback; old/new reload and reference checks passed. SQL row locks are not proven on MySQL. |
| 34: dirty frontend merge and context preservation | OUT OF SCOPE | R preserves persisted latest edits/viewport, but frontend dirty merge, floating panel, selection and viewport synchronization are parent/frontend checks. No new mark. |
| 35: current/history run isolation and old-run guard | PASS backend / PARTIAL whole item | R old/new snapshots unchanged; `test_repository_rejects_old_run_even_before_newer_hook_and_wrong_result` also rejects old result after newer managed run is canceled. B historical-v1 API read without rewrite passed. Current-run immediate display is frontend. |
| 36: degraded materialization and safe logs | PASS | E injected materialization failure retains model/task success and excludes provider body, signed host and signature from caplog. G stdout redaction and TLS-only raw-output tests passed. Actual TLS service delivery not exercised. |
| 39: relevant regressions and concurrent repositories | OPEN | Released 896-pass AIGC evidence and stable 63-pass materialization evidence exist. Extra Flash cache regression fails. Earlier SQLite concurrent name patch lost an update; later pass is not resolution proof. Live MySQL concurrency unverified. |
| 40: engineering checks | PASS backend / PARTIAL whole item | Fatal Ruff and compilation passed after release. No frontend engineering gate asserted. |
| 41: six-family Mock full-chain acceptance | PARTIAL | All families have direct-local task execution; historical/wired execution, output helpers and image/text/subtitle cache hooks have passing coverage across suites. Existing controlled API acceptance covers historical/four-modality behavior, not a unified six-family direct+wire+valid managed output+rerun/cache acceptance matrix. No real provider quality assertion. |
| 43: diff / preservation | PASS command / PARTIAL global gate | Diff check passed; no source/test edits by this verifier. Parent's concurrent changes preserved. Global gate left for parent. |

Items 1-10, 37-38 and 42 are frontend/browser-only for this delegation and were not audited or marked by this verifier. Mixed items are not promoted to global completion from backend evidence.

## Exact Remaining Backend Work

1. Resolve/reverify `test_seedance_flash_executor.py::test_model_switch_invalidates_only_generation_and_downstream_cache`. Independent current failure is `RevisionConflictError` at second submit, line 260; request still has `expected_revision=0` at line 263 after managed outputs advance revision. Its later pipeline update also uses revision 0 at line 274. Fix ownership remains with parent.
2. Record or address the intermittent SQLite SQL concurrent node-name lost update. Broad run failed `test_aigc_repository.py::test_concurrent_node_name_patches_merge_without_lost_updates[mysql]`: revision 1 instead of 2, one name lost. Later 896-pass run does not invalidate this observation or prove native locking.
3. Native MySQL transactional concurrency/row-lock evidence remains unavailable. Fixtures at `backend/tests/conftest.py` create `sqlite:///...`; `.with_for_update()` in SQL repository source is static evidence only. No live MySQL connection or locking assertion was attempted.
4. Complete/confirm the dedicated six-family Mock API acceptance matrix: direct-local and wired precedence, valid managed output, same-node rerun, cache reuse with no extra provider call, manual downstream preservation. Existing distributed tests are not mislabeled as this complete acceptance scenario.
5. Add/confirm focused managed-output guard evidence for layer-specific structured results. Existing layer regressions passed, but the dedicated helper acceptance is only statically supported here.

No implementation fixes were made. Task6 global/backend-regression gates remain open; parent should delegate fixes and combine frontend evidence before final acceptance.
