# 图片生成默认 Seedream 5.5 与 Seedance 2.5 Flash 接入规格

## Why

图片生成节点已支持 Seedream 5.5，需要将新建节点的默认选项切换到该版本。视频生成节点需要新增 Seedance 2.5 Flash，并正确区分其素材数量、分辨率与 2.5 系列能力，避免只增加模型名称却继续使用错误参数。

## What Changes

- 新建“图片生成”节点默认选中 `doubao-seedream-5-5-261028`，仍默认文生图、基础生图、2K、PNG。
- 视频生成节点新增“Seedance 2.5 Flash”，精确 ID 为 `doubao-seedance-2-5-flash-261115`。
- Flash 参考素材上限为图片 10、视频 5、音频 5；分辨率仅为 480p、720p；生成时长支持 4–30 秒或 -1。
- 将输入时长、纯音频参考及特殊任务判断从“是否为默认模型”改为读取模型能力。
- 切换到 Flash 时，不支持的输出分辨率恢复 720p，并显示说明；保留参考素材连线，对超限数量显示可定位错误。
- 保留已有节点、模板和冻结任务的模型；不增加数据库迁移，不升级全局执行器缓存版本。

## Impact

- 关联规格：`unify-aigc-image-generation-seedream55`、`configure-video-resolution-aspect-ratio`、`extend-multimodal-video-references`、`build-aigc-workbench`。
- 前端：`frontend/lib/aigc/seedream-models.ts`、`node-registry.ts`、`editor-store.ts`、`image-generation-contract.ts`、`seedream-image.ts`、`video-generation.ts`，`frontend/lib/seedance.ts`，以及 `aigc-editor.tsx`、`aigc-flow-node.tsx` 和相关测试。
- 后端：`backend/app/schemas/seedance.py`、`aigc.py`、共享模型类型的必要调用点，以及 `aigc_dag.py`、`aigc_executor.py`、`aigc_gateway.py`、`modelark.py` 和相关测试。
- 主范围为 AIGC 无限画布节点。共享 Seedance 契约的工具调用需回归，但本次不扩展工具页专有功能。
- 本次是上一轮图片节点统一实现之后的新规格，不将上一轮待授权的真实模型验收当成本轮批准。
- 工作区存在上一轮未提交实现；实施时基于当前内容追加，禁止回滚或覆盖。

## 官方依据与能力边界

核对日期：2026-11-19。两份资料均来自火山引擎，属于同一发布方的教程与 API 契约，不代表两个独立来源，也不代表当前账号已开通模型。

1. [Seedance 2.5 系列教程](https://docs.volcengine.com/docs/ark/seedance-2-5?lang=zh)
2. [创建视频生成任务 API](https://ark.volcengine.com/region:cn-beijing/docs/create-video-generation-task-api)

| 官方能力 | Seedance 2.5 | Seedance 2.5 Flash |
| --- | --- | --- |
| Model ID | `doubao-seedance-2-5-260628` | `doubao-seedance-2-5-flash-261115` |
| 参考图片 / 视频 / 音频上限 | 30 / 10 / 10，合计 50 | 10 / 5 / 5，合计 20 |
| 输出分辨率 | 480p / 720p / 1080p / 4k | 480p / 720p |
| 输出时长 | 4–30 秒或 -1 | 4–30 秒或 -1 |
| 纯音频参考 | 支持 | 支持 |
| 首帧、首尾帧、编辑、延长 | 支持 | 支持 |
| 样片模式 | 支持 | 不支持 |

当前项目的标准 2.5 分辨率选项为 480p / 720p / 1080p；本次新增 Flash 的分辨率集合，不顺带扩展标准 2.5 的 4k、样片模式、MOV 格式或联网搜索功能。

Flash 输入时长遵循 2.5 系列 API：

- 参考视频：编辑任务每个 4–30 秒；其他任务（包括延长）每个 2–30 秒；所有参考视频合计不超过 30 秒。
- 参考音频：每段 2–30 秒；所有参考音频合计不超过 30 秒。音频和视频分别累计，不能误合并为一个 30 秒预算。
- Flash 的输出分辨率上限不等同于输入参考视频的分辨率上限；不能因为输出最高 720p 而额外拒绝合法的高分辨率输入素材。
- 首帧/首尾帧与编辑/延长使用既有任务参数映射。编辑保持 `ratio=adaptive`、`duration=-1`；延长保持既有自动时长策略和 `ratio=adaptive`，不新增任务类型。

## 方案选择

采用“扩展现有模型能力表”的方案：在前后端 Seedance 能力表中增加 Flash，复用节点、端口和生成链路；图片侧区分新建默认、历史缺省值与操作兼容回退。

相较于只增加下拉选项，该方案可覆盖 DAG、服务端请求及时间限制；相较于新增独立 Flash 节点，能保留原节点 ID、连线与历史结果，并减少重复配置代码。

## ADDED Requirements

### Requirement: Seedance 2.5 Flash 模型能力

系统 SHALL 在视频生成节点模型列表中新增“Seedance 2.5 Flash”，映射到精确 ID `doubao-seedance-2-5-flash-261115`。原视频默认模型继续为 Seedance 2.5，新增 Flash 是可选项。

系统 SHALL 在前后端能力表中定义 Flash 的图片/视频/音频上限 10/5/5，输出分辨率 480p/720p，生成时长 4–30 秒或 -1，输入时长上限 30 秒，以及纯音频参考能力。

Flash SHALL 复用文生视频、首帧、首尾帧和全模态参考模式，以及既有生成、编辑、延长操作。有声生成和尾帧返回沿用当前能力；不得发送 Flash 不支持的样片参数。

#### Scenario: 选择 Flash

- **WHEN** 用户选择 Seedance 2.5 Flash
- **THEN** 分辨率只显示 480p、720p，时长显示智能时长及 4–30 秒
- **AND** 节点端口计数与能力文案显示图片 10、视频 5、音频 5。

#### Scenario: 纯音频与长时参考

- **WHEN** Flash 全模态生成仅连接合法音频，或使用合法的 16–30 秒参考素材
- **THEN** 不因旧 2.0 的纯音频限制或 15 秒限制而拒绝
- **AND** 视频、音频分别执行 30 秒总时长检查。

### Requirement: 模型切换与连线保护

系统 SHALL 按有效模型展示输出参数；从标准 2.5 的 1080p 切到 Flash 时，将分辨率恢复为 720p，并显示明确说明。480p、720p 与合法时长（含 30 秒、-1） SHALL 保持。

模型切换 SHALL 保留节点 ID、提示词、所有参考连线及资产顺序，不自动执行。超过 Flash 数量上限的既有连线 SHALL 保留并提示超限节点/端口；不得静默截取、丢弃或按连线数量自动换回模型。

后端 SHALL 拒绝显式 Flash + 1080p/4k 或超限参考的执行请求；不能将外部非法参数静默归一为其他模型或删除素材。

#### Scenario: 从高容量模型切换

- **WHEN** 节点以标准 2.5 连接 11 张参考图并选择 1080p，然后切到 Flash
- **THEN** 分辨率恢复 720p并显示说明，11 条连线保持
- **AND** 显示图片上限 10 的可定位错误，用户处理后才可执行该节点。

### Requirement: Flash 执行、冻结与缓存

系统 SHALL 将精确模型 ID、有效分辨率、时长、模式、任务类型及有序参考素材贯穿节点保存、任务参数、Gateway、真实和 Mock Provider、结果元数据与安全 TLS 日志。

创建任务 SHALL 继续使用现有视频生成 API；Flash SHALL 使用当前参考素材的 `content.role` 和顺序，不新增不同 API 或自定义任务状态链路。

模式与特殊参数 SHALL 根据能力解析，不能通过 `model == SEEDANCE_DEFAULT_MODEL` 判断整个 2.5 系列。首次创建、冻结任务执行、自动及手动重试 SHALL 使用对应任务的参数；不能读取当前草稿替换模型。

模型切换 SHALL 只使目标节点及依赖其结果的下游缓存失效，不更改全局执行器版本，不修改历史任务和结果。

#### Scenario: 执行时修改模型

- **WHEN** Flash 任务已冻结后，用户把草稿切回标准 2.5
- **THEN** 已创建任务及其重试继续使用 Flash 的原模型、参数与素材
- **AND** 后续标准 2.5 任务不能复用 Flash 的缓存结果。

## MODIFIED Requirements

### Requirement: 图片生成的新建默认与历史兼容

系统 SHALL 在所有无限画布新增入口及兼容新增调用中，为新“图片生成”节点显式保存 `model=doubao-seedream-5-5-261028`、`operation=text_to_image`、`generation_mode=basic`、`size=2K`、`format=png`，保留原默认画幅。

已有节点和模板 SHALL 显示其实际保存的模型，不因本次默认改变而重新选中 5.5。旧定义缺少模型时 SHALL 保持此前 5.0 Pro 的兼容缺省语义；新建默认不得与旧定义补值共用一个无条件替换的常量。

图片编辑、图层拆分的兼容回退 SHALL 继续选择支持该操作的 5.0 Pro；不能因为新建默认改为 5.5，回退到不支持操作的 5.5。切换仍恢复基础模式、显示说明并保留连线。

#### Scenario: 新建与已有图片节点

- **WHEN** 用户新建图片生成节点
- **THEN** 模型下拉默认选中 Seedream 5.5，基础生图保持选中。
- **WHEN** 用户打开原 5.0 节点或旧缺模型定义
- **THEN** 保持原模型或旧缺省模型，不修改历史配置和任务。

#### Scenario: 从默认 5.5 切到拆分

- **WHEN** 用户切换到图片编辑或图层拆分
- **THEN** 归一到支持该操作的 5.0 Pro 和基础模式，并显示变更说明
- **AND** 不自动生成、不丢失提示词和连线。

### Requirement: 按能力读取视频输入限制

系统 SHALL 从能力表读取输入总时长、纯音频支持及编辑任务最小时长，覆盖前端文案/媒体校验、DAG 和 Provider 请求校验，避免 Flash 被误判为 2.0。

在本次涉及的共享 2.5 系列判断中，参考视频编辑最小为 4 秒，非编辑最小为 2 秒；纠正现有将延长也限制为 4 秒的判断。既有 2.0 系列的数量、时长与纯音频规则继续适用。

系统 SHALL 复用既有媒体检查与可定位错误，不新增与本次模型接入无关的硬校验，也不让另一分支的无效草稿阻断可运行分支。

### Requirement: 验证与交付

验证 SHALL 覆盖新建图片默认与历史缺省值分离、图片编辑/拆分回退，以及前后端 Flash 能力一致性。

Flash SHALL 覆盖数量边界 10/11 图片、5/6 视频、5/6 音频；分辨率合法/非法；4/30/-1 输出时长；2 秒非编辑和 4 秒编辑输入；30 秒及超限总时长；纯音频；有序素材；冻结、重试与缓存隔离。

验证 SHALL 使用真实 SDK 的受控请求捕获确认精确模型与参数，运行相关 pytest、Vitest、TypeScript、ESLint、Ruff 致命规则、编译、构建及差异检查，并在 1440x900、834x1112、390x844 使用隔离画布完成 Playwright 验收。

日志 SHALL 使用既有 JSON/TLS 链路，仅记录安全模型、参数、计数和任务关联；不得在本地输出凭据、提示词、签名 URL 或模型原文。真实模型调用需有明确授权；未执行时记录账号可用性及真实质量未验证，不将 Mock 结果当成真实效果。

## REMOVED Requirements

### Requirement: 新建图片节点默认 5.0 Pro

**Reason**：用户要求默认选中最新 5.5。

**Migration**：仅更新新建默认；历史缺省和编辑/拆分回退继续保持其兼容语义。

### Requirement: 用默认视频模型身份判断 2.5 系列

**Reason**：Flash 具备 2.5 系列的 30 秒及纯音频能力，但不是当前默认模型。

**Migration**：相关判断改为能力字段或明确族能力函数，不删除旧模型或历史任务。
