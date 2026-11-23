# 统一图片生成节点与 Seedream 5.5 RGBA 生图规格

## Why

AIGC 无限画布将文生图和 Seedream 图片模型分为两个入口，配置与执行能力重复。统一为“图片生成”节点，并接入 Seedream 5.5 的基础生图与原生 RGBA 生图，便于在同一节点选择模型、输入方式和输出模式。

## What Changes

- 节点面板、右键新增和其他画布新增入口只提供一个“图片生成”节点。
- 统一节点保留文生图、图生图、图片编辑、图层拆分四种操作；文生图和图生图新增“基础生图 / RGBA 生图”选择。
- 新增可选模型 `doubao-seedream-5-5-261028`，本次为文生图、图生图开放；保留 Seedream 5.0 Pro、Flash 及现有默认模型。
- RGBA 请求明确发送 `background="transparent"`、`output_format="png"`；5.5 基础生图发送 `background="opaque"`，使两种输出模式语义明确。
- 兼容旧画布、模板、保存格式、历史任务和结果；PNG 原文件、资产转存、预览和下载保持透明通道。
- 不涉及数据库结构变更、Pipeline 版本号升级或新的外部 API 路径。

## Impact

- 关联规格：`add-aigc-seedream-layer-workflow`、`add-aigc-custom-image-dimensions`、`unify-aigc-modality-nodes`、`enable-aigc-canvas-context-node-actions`、`adapt-image-edit-prompt-optimization`。
- 前端主要影响：
  - `frontend/lib/aigc/types.ts`
  - `frontend/lib/aigc/seedream-models.ts`
  - `frontend/lib/aigc/node-registry.ts`
  - `frontend/lib/aigc/definition-migration.ts`
  - `frontend/lib/aigc/editor-store.ts`
  - `frontend/lib/aigc/seedream-image.ts`
  - `frontend/lib/aigc/connection-validation.ts`
  - `frontend/lib/aigc/node-display-name.ts`
  - `frontend/lib/aigc/download.ts`
  - `frontend/components/workspace/aigc/aigc-editor.tsx`
  - `frontend/components/workspace/aigc/aigc-flow-node.tsx`
  - `frontend/components/workspace/aigc/aigc-prompt-editor.tsx`
- 后端主要影响：
  - `backend/app/schemas/aigc.py` 及现有 definition 兼容入口
  - `backend/app/services/aigc_dag.py`
  - `backend/app/services/aigc_executor.py`
  - `backend/app/services/aigc_gateway.py`
  - `backend/app/services/generation.py`
  - `backend/app/services/modelark.py`
  - `backend/app/services/assets.py` 及现有预览链路中必要的透明通道保护
- 回归范围：AIGC schema、迁移、DAG、执行与缓存、模型调用、图片资产、节点配置、提示词优化、图层工作流和多视口浏览器验收。
- 本变更独立于字幕翻译修改。历史导出参数及其他未提交工作不属于本次修改范围。

## 官方依据与边界

核对日期：2026-11-18。以下两份资料来自同一官方发布方，用于确认接口契约，不代表账号已开通该模型。

1. [图片生成 API](https://ark.volcengine.com/region:cn-beijing/docs/image-generation-api)
2. [Seedream 5.5 教程](https://docs.volcengine.com/docs/ark/seedream-5-5?lang=zh)

已确认的接口能力：

- 模型 ID 为 `doubao-seedream-5-5-261028`。
- 支持文生图、单图生图、多参考图生图；基础和 RGBA 生图最多输入 10 张参考图。
- RGBA 图生图的输入无需预先带透明通道；不沿用 5.0 透明图生成要求单张透明 PNG 的限制。
- RGBA 请求必须使用 `background="transparent"` 和 `output_format="png"`。
- 5.5 的 `background` 官方默认值为 `auto`，`output_format` 默认值为 `png`。本产品在基础模式显式使用 `opaque`，避免提示词触发透明背景而混淆模式。
- 普通生成支持 `1K / 1.5K / 2K`，及现有自定义像素契约：总像素闭区间 `921600–4624220`、宽高比闭区间 `1:16–16:1`。
- 普通生成每次返回单图，不支持组图生成、联网搜索或流式输出。
- 本次不扩展 5.5 的 99 图层、富文本 OCR 或多轮编辑专有能力；原图片编辑和图层拆分仍使用现有模型与契约。

## 方案选择

| 方案 | 实现方式 | 取舍 |
| --- | --- | --- |
| 推荐：复用现有图片模型类型 | 将 `image_to_image` 扩展为统一节点，增加 `text_to_image` 操作；兼容接收旧 `text_to_image` 类型 | 复用现有端口和图层执行链路，避免增加第三种节点类型 |
| 新增 `image_generation` 类型 | 为所有旧节点建立到新类型的转换 | 命名更直接，但扩大联合类型、结果投影、模板、运行识别的改动范围 |
| 仅合并新增菜单 | 两个类型继续各自使用配置与执行分支 | 改动最少，但节点切换能力与配置仍分裂，不能完成统一节点目标 |

采用推荐方案。对外名称为“图片生成”，内部保留既有 `image_to_image` 类型作为统一承载类型；旧类型仅作为兼容输入。

## ADDED Requirements

### Requirement: 统一节点与两层模式选择

系统 SHALL 在所有无限画布新增入口只提供一个“图片生成”节点。新建节点内部类型为 `image_to_image`，显式保存 `operation="text_to_image"`，默认使用 Seedream 5.0 Pro、基础生图、2K、原有默认画幅和 PNG。

节点 SHALL 提供两个独立维度：

- **操作方式**：文生图、图生图、图片编辑、图层拆分。
- **生图模式**：基础生图、RGBA 生图，仅在文生图和图生图操作下显示。

文生图和图生图采用显式操作选择，不因连入或断开参考图而自动改变操作。节点标题使用“图片生成”及现有自动编号规则；用户自定义名称继续优先。当前操作和生图模式显示在配置及简短摘要中。

#### Scenario: 新建统一节点

- **WHEN** 用户在节点面板或右键菜单新增图片模型
- **THEN** 只看到“图片生成”入口
- **AND** 新节点默认是文生图、基础生图，拥有提示词输入和图片输出。

#### Scenario: 在同一节点切换图生图

- **WHEN** 用户切换到图生图
- **THEN** 开放原 `image` 多图输入端口，接受 1–10 张参考图及必填提示词
- **AND** 仍可选择基础生图或模型支持的 RGBA 生图。

### Requirement: Seedream 5.5 能力选择

系统 SHALL 在文生图和图生图的模型选项中新增“Seedream 5.5”，精确映射到 `doubao-seedream-5-5-261028`，不改变现有 5.0 Pro / Flash 的默认值。

RGBA 生图 SHALL 仅对 Seedream 5.5 的文生图和图生图开放。选择 5.0 模型时该选项不可选，并说明“RGBA 生图需要 Seedream 5.5”；不自动替用户切换模型。

从 5.5 RGBA 切换到 5.0 模型时 SHALL 将模式切回基础生图并明确提示。从生图切换到图片编辑或图层拆分时 SHALL 将模式切回基础；若当前模型不支持目标操作，按现有能力归一化规则选择 5.0 Pro，并显示变更说明。所有切换保留提示词、资产连线及其他适用配置，不触发生成。

后端 SHALL 校验显式提交的模型、操作和生图模式组合，不能将非法组合静默当作另一种生图执行。

#### Scenario: RGBA 文生图

- **WHEN** 用户选择 Seedream 5.5、文生图、RGBA 生图并运行
- **THEN** 不传 `image`，将输出格式归一为 PNG，并提交透明背景请求。

#### Scenario: RGBA 多参考图生图

- **WHEN** 用户选择 Seedream 5.5、图生图、RGBA 生图，并连接合法的 1–10 张普通参考图
- **THEN** 保持原参考图顺序，通过 `image` 提交图片
- **AND** 不要求输入图片含 Alpha 通道。

#### Scenario: 切换到不支持 RGBA 的模型

- **WHEN** 用户从 5.5 RGBA 切换为 5.0 Pro 或 Flash
- **THEN** 显示模式已恢复基础生图的说明
- **AND** 不发送 `background="transparent"`，不自动创建任务。

### Requirement: 明确的供应商参数映射

系统 SHALL 使用节点字段 `generation_mode: "basic" | "rgba"` 表示生图模式，缺失值等价于 `"basic"`。它与 `operation` 的文生图、图生图等输入操作含义独立。

节点现有 `format` 字段继续保存输出格式；切入 RGBA 时设为 `"png"`，界面显示“PNG（RGBA 模式固定）”，不能选择 JPEG。切回基础后继续保留 PNG，允许用户重新选择 JPEG，不增加额外的格式记忆字段。

供应商请求 SHALL 按以下矩阵构建：

| 模型及模式 | `background` | `output_format` | `image` |
| --- | --- | --- | --- |
| 5.0 Pro / Flash 基础文生图或图生图 | 不新增该参数，保持既有行为 | 用户选择的 `png / jpeg` | 文生图省略；图生图按原单图或数组规则传入 |
| 5.5 基础文生图或图生图 | `opaque` | 用户选择的 `png / jpeg` | 同上 |
| 5.5 RGBA 文生图或图生图 | `transparent` | `png`，由后端归一化保证 | 同上 |

接口 SHALL 继续使用 `POST /api/v3/images/generations`、`response_format="url"` 和现有水印策略；不新增组图、搜索、流式或图层拆分参数。RGBA 生图不发送 `layer_decomposition=true`。

请求模式 SHALL 贯穿节点配置、任务冻结参数、Gateway、生成服务及真实和 Mock Provider。当前 SDK 如未将 `background` 暴露为具名参数，应通过既有 SDK 的 `extra_body` 传递；先验证请求序列化契约，不因本功能默认升级依赖。

#### Scenario: 外部输入 RGBA 加 JPEG

- **WHEN** 外部客户端提交合法的 5.5 RGBA 生图配置但 `format="jpeg"`
- **THEN** 在配置归一化及任务冻结前将有效格式设为 PNG
- **AND** 供应商实际请求和结果元数据均使用 PNG。

#### Scenario: 从 RGBA 恢复基础

- **WHEN** 用户在 5.5 上切回基础生图
- **THEN** 下一次新任务发送 `background="opaque"`
- **AND** 不残留上次的透明背景参数。

### Requirement: 透明通道资产保真

系统 SHALL 通过现有 TOS 资产链路保存模型返回的 PNG 原文件，不在转存、原图代理或下载中转为 JPEG、铺白底或丢弃 Alpha。RGBA 结果仍是可供其他节点引用的普通 `image_asset`。

图片预览 SHALL 保持 `object-contain` 和原始宽高比。RGBA 预览可使用低对比棋盘格表示透明区域，棋盘格仅是显示背景，不能烧入文件。轻量预览若需要再编码，应使用保留 Alpha 的格式，不能影响原图与下载。

资产元数据 SHALL 记录有效模型、操作、`generation_mode`、背景和文件格式；在现有图片检查过程中读取 `has_alpha` 和 `has_transparency`，不为该信息新增按节点请求。

如果模型响应的可用图片没有 Alpha 通道或没有透明像素，SHALL 保留查看和下载能力，同时记录、显示 `rgba_transparency_unverified` 提示；不得将其标为透明效果已验证，不自动重试或通过本地抠图伪造模型输出。无法解码及资产不可存储等失败继续走现有错误流程。

#### Scenario: 半透明边缘与下载

- **WHEN** 模型返回含透明区域和半透明边缘的 PNG
- **THEN** 转存和下载保持原像素及 Alpha
- **AND** 预览背景不会出现在下载图片中。

### Requirement: 生图模式参与冻结与缓存隔离

系统 SHALL 将有效模型、输入操作、生图模式、输出格式、尺寸及有序参考资产纳入当前任务参数和输入哈希。模式变化只影响目标节点及依赖其结果的下游，不自动启动执行。

历史缺少 `generation_mode` 与显式 `basic` SHALL 在有效配置归一化时等价，不因补默认字段而制造重复语义。RGBA 与基础结果不得交叉复用。失败重试 SHALL 使用对应任务被冻结的模型与模式，不读取当前草稿。

不得修改历史 Run definition、Task 参数或资产文件；不通过全局执行器版本更新使所有无关节点缓存失效。

#### Scenario: 生成期间修改草稿

- **WHEN** RGBA 任务已创建后用户将当前节点改为基础模式
- **THEN** 已创建任务继续使用冻结的透明背景和 PNG 参数
- **AND** 新的基础模式任务不能复用该 RGBA 结果。

## MODIFIED Requirements

### Requirement: 旧图片节点兼容与统一承载

系统 SHALL 继续接收旧 `text_to_image` 和 `image_to_image` 定义。通过现有 definition 兼容层规范为统一节点：

| 旧定义 | 当前编辑定义 |
| --- | --- |
| `type="text_to_image"` | `type="image_to_image"`、`operation="text_to_image"`、缺失生图模式按 `basic` |
| `type="image_to_image"` 且缺少 `operation` | 保持类型，`operation="image_to_image"`、缺失生图模式按 `basic` |
| 已有 `image_edit / layer_decomposition` | 保持原操作与端口语义，使用基础模式 |

规范化 SHALL 保留 node/edge ID、位置、尺寸、提示词与 BBox 引用、模型、格式、合法尺寸、用户名称及现有连线，且幂等。仅在用户当前 definition 的正常保存中持久化，不批量回写数据库。

历史快照 SHALL 保持不可变，通过兼容读取展示；已经排队或运行的旧类型任务继续按原冻结参数执行。刷新、自动保存、模板另存和实例化均使用一致的归一化逻辑，不因新增默认值反复标脏或发生保存循环。`schemaVersion` 继续为 2。

#### Scenario: 打开旧文生图画布

- **WHEN** 用户打开包含旧文生图节点的 Pipeline
- **THEN** 展示为“图片生成 / 文生图 / 基础生图”
- **AND** 原提示词连线、图片输出连线、模型、尺寸和历史结果仍可读取
- **AND** 同一节点可切换图生图，无需新建替代节点。

#### Scenario: 旧图生图节点缺少操作字段

- **WHEN** 加载旧 `image_to_image` 节点且没有 `operation`
- **THEN** 仍按图生图加载，不能因为新建默认值改为文生图。

### Requirement: 操作感知的端口与执行

系统 SHALL 为统一节点添加文生图分支，并更新端口激活、DAG 校验、任务类型解析、输入收集、结果投影和提示词优化上下文。统一节点的内部类型不能直接决定供应商是文生图还是图生图；以有效 `operation` 为准。

| 操作 | 输入 | 输出 | 执行任务 |
| --- | --- | --- | --- |
| 文生图 | 必填 `prompt`；不消费图片输入 | `image` | `TEXT_TO_IMAGE` |
| 图生图 | 必填 `prompt`；1–10 个 `image` | `image` | `IMAGE_TO_IMAGE` |
| 图片编辑 | 原 `edit_image / edit_layer` 二选一及必填提示词 | 原图片或编辑图层输出 | 原 `IMAGE_EDIT` |
| 图层拆分 | 原单图及可选提示词 | 原 `layers` | 原 `LAYER_DECOMPOSITION` |

操作切换 SHALL 保留不兼容连线并显示现有可定位的错误；不静默删除连线，也不偷偷使用当前操作不消费的图片。原提示词编辑、BBox、图片编辑和图层输入约束继续适用，不增加与本次功能无关的硬校验。

提示词优化 SHALL 根据 `operation` 选择文生图或图生图上下文；RGBA 目标可作为优化上下文，但不能直接覆写用户原提示词、改变模式或触发生成。

#### Scenario: 图生图切换文生图后仍有图片连线

- **WHEN** 用户切换到文生图且原 `image` 连线未断开
- **THEN** 保留连线并明确指出其与当前操作不兼容
- **AND** 用户处理连线后才按文生图运行，不静默带图提交。

### Requirement: 日志与验证

系统 SHALL 将图片生成关键操作及失败写入现有结构化 JSON / TLS 日志，记录安全的模型、操作、生图模式、背景、格式、任务关联及供应商错误信息。需要新增日志字段时同步维护白名单。

提示词、签名 URL、凭据及模型原文不得输出到本地控制台；原文仅沿用受控 TLS 路径。

验证 SHALL 包含 Provider 请求捕获、旧定义与历史任务兼容、透明像素文件回归，以及 `1440x900`、`834x1112`、`390x844` 的 Playwright 验收。Mock 参数和像素测试不能被表述为真实模型质量已验证。

真实模型验证在获得真实调用授权后进行，至少覆盖 5.5 基础文生图、RGBA 文生图、RGBA 普通参考图生图及透明 PNG 下载；若未授权或账号未开通，明确记录未完成，不用模拟结果冒充。

## REMOVED Requirements

### Requirement: 两个独立的图片模型新增入口

**Reason**：文生图和 Seedream 图片模型需合并为同一个可切换操作的“图片生成”节点。

**Migration**：删除面向用户的重复新增选项；旧 `text_to_image` 类型保留兼容读取并映射到统一节点，已有节点及历史快照不删除。
