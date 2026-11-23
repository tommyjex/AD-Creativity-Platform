# 任务1契约与验证记录

## 修改范围

- 前端：`frontend/lib/aigc/types.ts`、`seedream-models.ts`、`image-generation-contract.ts`、`definition-migration.ts`、`seedream-image.ts`。
- 后端：`backend/app/schemas/aigc.py`、`backend/app/schemas/aigc_definition_migration.py`。
- 新测试：`frontend/tests/aigc-image-generation-contract.test.ts`、`backend/tests/test_aigc_image_generation_contract.py`。
- 本 worker 未修改 executor、gateway、modelark、DAG、registry、store、connection、display 或组件；这些文件在共享工作区的修改属于其他 worker。

## 提供给其他 Worker 的接口

- `SEEDREAM_55_MODEL` / `AIGC_SEEDREAM_55_MODEL` 精确值为 `doubao-seedream-5-5-261028`；默认仍为 5.0 Pro。
- 前端类型：`SeedreamOperation` / `AigcImageOperation` 包含四种操作；`SeedreamGenerationMode` / `AigcImageGenerationMode` 为 `basic | rgba`。
- 前端严格入口：`normalizeAigcImageGenerationConfig(config, nodeType = "image_to_image")`，返回 `EffectiveImageGenerationConfig`，保证显式 operation、generation_mode 和有效 format。
- 前端能力函数：`isSeedreamModel`、`isSeedreamOperation`、`isSeedreamGenerationMode`、`seedreamModelSupportsOperation`、`seedreamModelSupportsGenerationMode`、`seedreamModelOptions`。
- UI 切换入口：`normalizeSeedreamImageConfig(config, previousOperation?)`。合法操作切换可回退 5Pro/basic；外部非法枚举仍拒绝。UI 应按归一化前后差异显示变更说明。
- `seedreamImageOperation` 保留缺操作时图生图语义；`isSeedreamImageInputActive`、`isSeedreamImageOutputActive`、`validateSeedreamImageDefinition` 支持文生图 prompt/image 输出并拒绝残留图片输入，不删除连线。
- `seedreamImageTitle` 是校验文案用的操作标签，不是画布标题；统一“图片生成”标题由 display-name/UI 处理。
- 后端接口直接从 `backend.app.schemas.aigc` 导入：`AigcImageGenerationMode`、`AIGC_IMAGE_MODEL_OPERATIONS`、`seedream_model_supports_operation`、`seedream_model_supports_generation_mode`、`normalize_aigc_image_generation_config(config, node_type = "image_to_image")`。
- 后端 `ImageModelConfig` / `ImageToImageConfig` 严格验证显式模型、操作、模式组合。5.5 只允许文/图生图，RGBA 只允许 5.5；合法 RGBA+JPEG 在 schema/归一化阶段设为 PNG，不回退非法组合。
- 两端 migration 导出名称不变，旧 text_to_image 转为 image_to_image + operation=text_to_image，schemaVersion 保持2。
- 后端 `_normalize_active_aigc_definition` 使用深拷贝后迁移；活动 Pipeline/Template 与直接 migration 一致，不修改传入嵌套边。
- executor 应使用有效配置做新任务冻结/哈希，缺 generation_mode 与 basic 相等；不要对历史 Run/Task 参数调用归一化后写回。历史 Run 模型仍接收原类型，冻结 Task 字典不补字段。

## 测试证据

- 后端命令：`.venv/bin/python -m pytest backend/tests/test_aigc_image_generation_contract.py backend/tests/test_aigc_schemas.py backend/tests/test_aigc_definition_migration_v2.py backend/tests/test_aigc_pipeline.py -q`，171 passed；仅有既存 Starlette/httpx 弃用警告。
- 前端命令（frontend 目录）：`npm test -- tests/aigc-image-generation-contract.test.ts tests/aigc-definition-migration-v2.test.ts tests/aigc-seedream-image.test.ts tests/aigc-editor-store-v2.test.ts tests/aigc-autosave-coordinator.test.ts tests/aigc-result-projection.test.ts tests/aigc-download.test.ts`，7 文件、152 项 passed。
- 定向 ESLint：五个前端契约 lib 和新增测试，`--max-warnings=0`，通过。
- Ruff：后端两个 schema 文件和新增测试，`--select E9,F63,F7,F82`，通过；对应 `compileall -q` 通过。
- 最终复查：`npm run typecheck`、新增后端测试全规则 Ruff、`git diff --check` 均通过。
- 覆盖：三模型/四操作/两模式矩阵，非法枚举/null/组合/尺寸拒绝，RGBA JPEG 归 PNG，缺 mode/basic 等价，v1/v2 幂等与 IDs/edges/尺寸/用户名称/提示词/BBox 引用保留。
- 覆盖：活动 Pipeline/Template 兼容入口、模板实例化、正常保存与重复序列化、编辑器不反复标脏、AutosaveCoordinator 不因默认字段制造保存、历史快照与 queued/running 旧冻结 Task 不被读取修改。
- 模板/正常保存测试使用合法无 BBox 的文生图样例；迁移测试保留原 BBox 引用作为后续校验证据，不放宽原有 BBox 规则。

## 验证边界

- 中途 TypeScript 检查被其他 worker 新增 UI 测试阻塞，已通知主 agent；最终复查已通过。
- 扩大 DAG/executor 回归曾为188通过、1失败：Flash+拆分组合先被严格 schema 拒绝，旧 DAG 测试期待 AigcDagValidationError。任务2处理后，最终定向复查 `test_layer_decomposition_requires_seedream_5_pro` 已通过，不放宽契约；扩大集合的最终复跑由主 agent 维护。
- 全规则 Ruff 包含既存 schema 的格式/现代化建议，未做无关全文件重写；本项只以致命规则作为通过证据。
- 未进行浏览器、构建、真实供应商请求或 Alpha 像素验证；由任务3/4/5/6覆盖。不声明真实模型质量已验证。
- 未 commit/push，未回滚其他 worker 修改，未批量回写数据库或修改历史存储。
