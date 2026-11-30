# 任务清单

- [x] 任务 1：扩展输入与输出契约，兼容已有画布。
  - [x] 1.1：在前后端类型、注册表、迁移和配置校验中增加模型可选本地提示词、按端口分组的素材引用，明确连线优先规则。
  - [x] 1.2：扩展文本模型来源字段，与 JSON 解析器来源互斥；新增字幕模态节点、字幕端口和资产配置。
  - [x] 1.3：更新资产引用保护、模板清理及序列化，验证旧定义、旧运行与新配置往返兼容。

- [x] 任务 2：让单模型节点可直接执行。
  - [x] 2.1：调整 DAG 与执行输入解析，有连线使用连线，无连线读取本地输入；覆盖 LLM、生图、生视频及视频工具。
  - [x] 2.2：纳入素材顺序、有效提示词和引用元数据的任务摘要与缓存失效，保持旧 bbox 编译及模式归一化。
  - [x] 2.3：确认节点执行范围与分支隔离，补充本地输入、连线覆盖、素材替换及历史流程回归测试。

- [x] 任务 3：扩展后端自动承接。
  - [x] 3.1：扩展物化 helper 支持 LLM 文本及字幕资产，重跑复用受管节点，保持主图片与主视频规则。
  - [x] 3.2：替换已有其他出边时的跳过策略，保留手工节点与既有连线；实现来源互斥和关系解除。
  - [x] 3.3：在 Memory/MySQL 原子事务与执行成功／缓存复用路径接入，防止旧运行覆盖新结果。
  - [x] 3.4：验证布局、去重、刷新恢复、取消／失败、来源变化、并发及物化降级。

- [x] 任务 4：实现模型节点配置浮层。
  - [x] 4.1：抽取可复用配置内容，按注册表模型类别路由单击与详情入口，保留非模型配置及结果／运行入口。
  - [x] 4.2：实现唯一浮层状态、节点下方锚定、缩放平移跟随、边缘避让与窄屏底部布局。
  - [x] 4.3：实现所属弹层范围判断、外部关闭、Escape 层级、节点拖拽和表单快捷键保护。
  - [x] 4.4：接入本地提示词、素材选择／上传、来源预览及适用参数；复用 Store 自动保存与执行前 flush。
  - [x] 4.5：接入运行状态、重复提交保护、模板和只读规则，补充组件与状态测试。

- [x] 任务 5：完成输出节点即时展示与同步。
  - [x] 5.1：扩展文本模型结果投影；实现字幕节点预览、SRT 下载及连接多轨剪辑能力。
  - [x] 5.2：扩展来源键、断线解除、撤销／重做、服务端增量三方合并及历史 Run 隔离。
  - [x] 5.3：补充本地 dirty 配置与服务端新增节点并发测试，保护浮层、viewport、媒体比例和原生视频控件。

- [x] 任务 6：完成系统验收与工程检查。
  - [x] 6.1：使用 Mock Provider 覆盖六类模型的直接配置、提交、成功承接及重跑；覆盖已有下游和历史连线输入。
  - [x] 6.2：Playwright 在 `1440x900`、`834x1112`、`390x844` 验证浮层、Portal、边缘位置、外部关闭、素材、权限、媒体控件与无水平溢出。
  - [x] 6.3：运行前端相关 Vitest、TypeScript、ESLint、production build，以及后端相关 pytest、Ruff 致命检查和编译检查。
  - [x] 6.4：执行 diff check，根据实际证据勾选验收清单，记录无法验证的环境限制。
  - [x] 6.5：修复集成回归中旧详情入口断言、素材选择及字幕预览入口问题，并重新验证浮层上下文与完整编辑器测试。

- [x] 任务 7：修复前端执行预检对本地输入的兼容缺口。
  - [x] 7.1：图片与视频生成预检采用有效连线优先、本地输入回退；人脸打码沿用兼容的参数预检，不增加模型内容硬校验。
  - [x] 7.2：六类模型及历史文生图节点的本地与连线提交组件回归通过；完整浏览器验收仍由任务 6 完成。

任务 7 的组件证据见 [task7-handoff.md](task7-handoff.md)，系统／浏览器证据已由 [final-verification.md](final-verification.md) 补齐。

- [x] 任务 8：闭环后端独立验收发现的回归与证据缺口。
  - [x] 8.1：修正 Seedance 模型切换测试的旧 revision 假设，验证自动承接后的缓存失效流程。
  - [x] 8.2：定位 SQLite 仓储并发更新的偶发现象，验证无丢失更新及事务回滚，明确原生 MySQL 未实测的边界。
  - [x] 8.3：补充六类模型 Mock API 直接输入、承接、重跑与缓存矩阵，以及图层结构化结果不误承接的专项测试。

- [x] 任务 9：闭环真实浏览器发现的结果同步与交互验收问题。
  - [x] 9.1：将 LLM 和字幕纳入成功结果刷新，复核自动保存与服务端新增节点合并时序，并按真实 revision 契约验证。
  - [x] 9.2：移除遗留 localhost 调试请求，确保新增控制台错误与未授权外部流量不影响画布。
  - [x] 9.3：完成原生视频控件、拖拽、边缘避让、手机交互及未覆盖操作的浏览器验证，修复实际缺陷。
  - [x] 9.4：修复后重新执行全链路 Playwright 及受影响工程检查。

任务 9.1／9.2 的实现与 263 项定向回归见 [task9-sync-handoff.md](task9-sync-handoff.md)。
最终 39 个浏览器场景全部通过，保留原始失败和重试来源；手机底部定位、原生视频、图片下载和多轨字幕补充验收通过。工程检查及真实环境边界见 [final-verification.md](final-verification.md)。

## 任务依赖

- 任务 2、任务 3、任务 4 均依赖任务 1，彼此可并行；共享注册表、编辑器与执行器文件的修改需要协调。
- 任务 5 依赖任务 1、任务 3，最终整合依赖任务 4。
- 任务 6 依赖任务 2 至任务 5。
- 所有实现和验收以规格评审批准后开始；通过验证后再勾选。

## Task3 Verification And Handoff

- Backend verification: 896 AIGC tests passed, with one existing Starlette deprecation warning. Full output: `/tmp/task3-final-regression.log`.
- Ruff fatal checks and compilation passed: `/tmp/task3-final-ruff.log`, `/tmp/task3-final-compile.log`.
- Memory concurrency was exercised with simultaneous materialization calls. MySQLRepository persistence and rollback tests execute actual SQL on SQLite; native MySQL row-lock contention and isolation remain unverified.
- Stable interface: `materialize_aigc_model_output(pipeline_id, *, source_node_id, run_id, result)`. No output schema changes beyond Task1: `generated_by_model_node_id`, `generated_output_handle`, `generated_from_run_id`.
- Fresh-success hook: accepted task commits only, using `_committed.result`; materializable task types include LLM and subtitle extraction. Cache hook: `_materialize_reused_model_outputs` uses `AIGC_MODEL_PRIMARY_OUTPUTS`. Both hooks are integrated; no Task3.3 hook remains pending.
- Subtitle nodes participate in executor modality resolution, input snapshots, and hashing. Text uses `config.text` and `text -> text`; subtitle uses `config.asset_id` and `subtitle -> subtitle`, with `subtitle_asset` port types.
- Repository guards require persisted successful/reused node results, reject canceled runs and source type changes, and prevent older runs overwriting newer successful or already-materialized content. Definition, edges, asset references, and revision are committed together without changing Run snapshots.
- Backend ownership released. Task1/Task2 edits preserved; no commits made. Frontend projection, dirty-state merge, preview/download, and native MySQL concurrency verification remain with their respective owners.
