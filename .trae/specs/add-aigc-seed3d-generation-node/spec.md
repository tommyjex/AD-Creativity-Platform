# 无限画布 Seed3D 3.0 生成与产物节点规格

## 为什么

无限画布目前不能生成和承载 3D 资产。本次增加 Seed3D 3.0 图生 3D 模型节点与配套产物节点，完成图片参考、异步生成、多格式保存下载及 GLB 预览闭环。

## 变更内容

- 新增模型节点 `model3d_generation`，名称「3D 模型生成」，固定使用 `doubao-seed3d-3-0-261128`。
- 新增非执行模态节点 `model3d`，名称「3D 模型」，承载生成结果；新增 `model3d_asset` 端口及 `generated_model3d` 资产分类。
- 支持 1–6 张带视角标记的参考图，五档几何质量、4K/8K 纹理和六种带纹理输出格式；每次运行选择一种格式。存储/下载层识别七种格式，STL 仅作为已有资产支持。
- 配置浮层沿用图片、视频生成节点的布局和操作习惯；本期只做带材质的完整模型生成。
- 全部格式支持持久化与下载；只有 GLB 支持模型静态封面和双击后的交互预览。
- 复用 Pipeline → Run → Task、资产存储、权限、历史结果、自动保存及输出节点物化机制。
- 不变更既有节点语义，继续使用 `schemaVersion=2`。新增类型需要前后端同步部署，旧版本应用无法识别新节点。

## 已确认的产品决策

2026-12-02，用户在本轮需求澄清中确认：

1. **静态预览＋双击交互**：节点内展示静态模型预览，双击打开大窗口旋转、缩放和平移。
2. **其他格式也可下载**：原确认包含 GLB、FBX、OBJ、3MF、USD、USDZ、STL。用户更正的官方文档明确 STL 仅支持白模；优先保持完整带纹理模式，本期生成选项为前六种，STL 仅保留资产识别与下载支持，只有 GLB 提供 3D 预览。
3. **完整模型生成**：首期根据参考图生成带材质的完整模型，不增加几何与 PBR 材质独立生成模式。

不包含文本生 3D、提示词优化、3D 编辑、格式转换、动画编辑、AR、重新贴图或本地任意 3D 文件上传。输出节点可从已有 3D 资产中选择文件；素材上传入口用于参考图片。

## 方案选择

| 方案 | 取舍 |
| --- | --- |
| **采用：独立 3D 节点＋现有任务/资产体系＋按需 Three.js 查看器** | 适配现有工作流，支持独立格式识别、完整模型交互和渲染资源控制 |
| 嵌入外部模型查看服务 | 接入较少，但引入私有资产外传、外部鉴权及可用性依赖 |
| 每个节点常驻实时 3D 查看器 | 可直接旋转，但与节点拖拽冲突，多节点增加 GPU、内存和模型下载开销；用户已选择静态节点 |

查看器使用 `three`、`GLTFLoader`、`OrbitControls`，客户端动态导入；不同时引入第二套 3D 框架。不新增独立渲染服务、Blender 或生产浏览器进程。静态封面通过浏览器共享的一次性渲染队列生成并作为衍生文件持久化。

## 接口依据与证据边界

查阅日期：2026-12-02。已通过飞书 CLI 读取用户更正的 3.0 文档全文，未调用付费生成接口。

### 当前权威契约：用户更正的飞书文档

来源：[Seed3D 3.0 API 参数说明](https://bytedance.larkoffice.com/wiki/I2TGwtVv4iILRPkq0XBcS0Mgnue)。该提前接入文档说明正式发布前参数可能变化；以下契约取代后文标记为历史的公开页面/SDK 查证缺口。

| 内容 | 已核实的 3.0 契约 |
| --- | --- |
| 创建/查询 | POST `/api/v3/contents/generations/tasks` 返回 `id`；GET 同路径 `/{id}`；Bearer API Key |
| 1–6 图 | `content[]` 每项包含 `type=image_url`、`image_url.url`、`role`；必须有一个 `front_view`，其他可选 `back_view/left_view/right_view/top_view/bottom_view`，每种最多一张；省略 role 默认为 front_view，多图均省略会报重复视角 |
| 顺序与视角 | 供应商不要求固定顺序，视角由 role 决定；应用保留稳定顺序用于界面/快照/缓存，换序不得改变图片的视角 |
| 几何质量 | 必填 `geometry_quality=low/medium/high/xhigh/ultra`；**3.0 不支持 `subdivision_level`** |
| 带纹理完整模型 | 显式 `texture=true`；仅图片输入，不传白模或 `preserve_uv` |
| 纹理分辨率 | `texture_resolution=4k/8k`（小写）；界面显示 4K/8K |
| 格式 | 带纹理仅支持 `glb/fbx/obj/3mf/usd/usdz`；`stl` 仅白模可用，本期不增加白模生成 |
| 图片约束 | JPEG/PNG/WebP/BMP/TIFF/GIF（多帧仅首帧）；宽高均 300–6000px、宽高比 0.4–2.5、单图严格小于 30MB；请求体 ≤64MB。URL 或 data URL，本期优先签名 URL，不自动裁切 |
| 输出 | `content.file_url` 是 ZIP，包内模型格式匹配 `file_format`；链接有效 24h、下载上限 100 次；任务可查 7 天。文档未承诺包内固定主文件路径，多候选保留原包并回退预览 |
| 状态 | `queued/running/cancelled/succeeded/failed/expired`；expired 映射超时；仅 queued 可由供应商取消，本期本地取消不承诺终止运行中任务 |
| 用量 | `completion_tokens/total_tokens` 与 `completion_tokens_details.geometry_tokens/texture_tokens`，缺失不视为零 |
| 本期不暴露的可选参数 | `face` 使用供应商默认值：low/medium/high/xhigh/ultra 分别 30万/50万/150万/200万/250万；`geometry_detail` 仅 high/xhigh/ultra 支持、默认 micro；不传 `preserve_uv` |

配置需增加图片视角：单图默认主视图，新增补充图片由用户指定视角，不按顺序猜测。视角绑定稳定本地资产引用或上游边 ID；未标记、重复或缺少主视图仍允许保存草稿，执行时明确说明错误。输入角色纳入生成缓存。以上是纠正接口事实，不增加白模/贴图/面数编辑等产品范围。三次授权真实调用及补验结果见 [verification.md](verification.md)。

内部配置使用 `reference_image_roles` 映射：本地引用键为 `local:<asset_id>`，上游引用键为 `edge:<edge_id>`，值为上述视角枚举。`reference_image_order` 保存上游边的稳定顺序，本地使用 `local_asset_ids.reference_images` 数组顺序。上游接管时本地视角随本地备用列表保留，但不进入有效输入或本次 Hash。单图未设置角色可按官方默认主视图处理，多图缺失角色则要求明确设置。

### 历史查证记录（已被上方飞书契约取代）

| 来源 | 已确认的信息 | 适用边界 |
| --- | --- | --- |
| 用户提供的 Seed3D 3.0 模型详情截图 | 模型 ID 与能力展示：1–6 张参考图、五档精度、4K/8K、七种输出格式；页面显示并发 3、RPM 0.06k | 能力数量与套餐页面证据，不是请求字段、序列化枚举或角色顺序定义；不保证所有账号额度相同 |
| [创建 3D 生成任务 API](https://console.volcengine.com/ark/region:cn-beijing/docs/create-3d-generation-task-api) | POST `/api/v3/contents/generations/tasks`；Bearer API Key；`model`、`content[].image_url.url`；返回任务 `id` | WebFetch 与实际浏览器均显示 **Seed3D 2.0**，仅一图、三档精度、四种格式；不得作为 3.0 全部契约 |
| [查询 3D 生成任务 API](https://console.volcengine.com/ark/region:cn-beijing/docs/get-3d-generation-task-api) | GET 同路径 `/{id}`；`queued/running/cancelled/succeeded/failed`；成功 `content.file_url`；产物可能为 ZIP；文件约 24 小时清理、任务约保留 7 天；可返回 token 用量 | 当前示例仍是 2.0；作为异步流程设计依据，3.0 返回形态仍需核实 |

### 历史 Task 1 Evidence Addendum (2026-12-02，已取代)

**Historical status: previously BLOCKED; resolved by the user-corrected Lark documentation above.** The following records prior public-document/SDK research only and does not define the current implementation contract.

Official sources inspected:

| ID | Concrete source | Evidence boundary |
| --- | --- | --- |
| D1 | [Public create API](https://docs.volcengine.com/docs/ark/create-3d-generation-task-api?lang=zh) | Updated 2026-10-21; explicitly `doubao-seed3d-2-0-260328`, "图片数量：1 张", `subdivision_level` = `high/medium/low`, `file_format` = `glb/obj/usd/usdz`. Not 3.0. |
| D2 | [3D generation guide](https://docs.volcengine.com/docs/ark/3d-generation?lang=zh) | Updated 2026-11-30 but still names 2.0. Its "任务数据 ... 仅保留24小时" conflicts with D1's seven-day task retention; do not promote either into a verified 3.0 retention guarantee. |
| D3 | [Official API Explorer](https://api.volcengine.com/api-explorer/?action=Create3DGenerationsTasks&groupName=3D%E7%94%9F%E6%88%90API&serviceCode=ark&tab=2&tab_result=1&tab_sdk=CURL&version=2024-01-01) | Read-only public page exposes preset `doubao-seed3d-1-0-250928`, not 3.0. Authorization/debug actions were not used. |
| S1 | [Official Go request/content/response schemas](https://github.com/volcengine/ark-runtime-go/blob/6d65880ebb338c3f9bab714a61a8ef6c4367a9cf/arkruntime/model/contentgeneration/oas_schemas_gen.go) | Pinned commit `6d65880ebb338c3f9bab714a61a8ef6c4367a9cf`; commit metadata says release 0.24.0, 2026-11-23, generated from `ark-apis` commit `61493220431bb7746d47316e0fc43adb8fe07717`. |
| S2 | [Official Python request schema](https://github.com/volcengine/ark-runtime-python/blob/ac4bf0c6f2fdec63c3c8e0cd0f8bbc87f4ef88a5/src/arkruntime/types/content_generation/create_content_generation_task_request_param.py) and [request serializer](https://github.com/volcengine/ark-runtime-python/blob/ac4bf0c6f2fdec63c3c8e0cd0f8bbc87f4ef88a5/src/arkruntime/resources/content_generation/tasks.py) | Pinned commit `ac4bf0c6f2fdec63c3c8e0cd0f8bbc87f4ef88a5`; serializer sends the fields below to `/contents/generations/tasks`. Shared multi-model schema, not a model-specific support matrix. |
| S3 | [Python content item](https://github.com/volcengine/ark-runtime-python/blob/ac4bf0c6f2fdec63c3c8e0cd0f8bbc87f4ef88a5/src/arkruntime/types/content_generation/content_item_param.py) | Explicit 3D view-role names; no role cardinality, image-position mapping or model-specific requirement. |
| S4 | [Python task response](https://github.com/volcengine/ark-runtime-python/blob/ac4bf0c6f2fdec63c3c8e0cd0f8bbc87f4ef88a5/src/arkruntime/types/content_generation/content_generation_task.py) and [task content](https://github.com/volcengine/ark-runtime-python/blob/ac4bf0c6f2fdec63c3c8e0cd0f8bbc87f4ef88a5/src/arkruntime/types/content_generation/task_content.py) | Generic response types, not a captured 3.0 response or per-format archive specification. |

S1 and S2/S3/S4 are generated from the same upstream schema family, not independent confirmations of server behavior. The public `https://api.github.com/repos/volcengine/ark-apis` lookup returned HTTP 404. Exact model-ID searches produced no matching evidence; this does not prove private documentation is absent.

| Requirement | Exact official SDK fields / quotes | Still blocked for the target model |
| --- | --- | --- |
| Multi-image role/order | S2: `content: Required[List[ContentItemParam]]`, "Ordered list of content inputs". S3: `type`, `image_url`, sibling `role: Optional[str]`; "3D generation uses `front_view` / `back_view` / `left_view` / `right_view` / `top_view` / `bottom_view` for images". | Whether roles are required for 1 or 2–6 images; first-image/front-view rule; ordering significance; duplicate/missing roles; arbitrary views. The order of names in this comment is **not** an image-position contract. Do not assign roles by array index. |
| Five geometry levels | S2: `geometry_quality: Optional[str]`; "3D geometry quality tier: `low`, `medium`, `high`, `xhigh` or `ultra`." Separate `subdivision_level` only says "Render-quality tier (e.g. `high`, `medium`, `low`)." | The five-value evidence belongs to `geometry_quality`, **not** `subdivision_level`. Exact model support, precedence/alias rules, defaults and face counts remain unverified. Internal `subdivision_level` must not be copied blindly to the provider. |
| Texture 4K/8K | S2: `texture_resolution: Optional[str]`; "3D texture resolution: `4k` or `8k`." S2 serializer explicitly emits `"texture_resolution": texture_resolution`. | Lowercase `4k`/`8k` is SDK-documented; exact model support and quality/format/mode combinations are not established. UI `4K`/`8K` is not wire casing. |
| Full textured model | S2: `texture: Optional[bool]`; "3D generation with image-only input: `false` generates an untextured mesh, omitted or `true` generates a textured model." | SDK evidence supports a boolean texture switch, not a guessed `mode: "full"`. Target-model applicability and additional requirements remain unverified. No input mesh/retexturing is in product scope. |
| Seven formats | S2: `file_format: Optional[str]`; "Output file format (e.g. `mp4`, `glb`)." `output_format` is explicitly the video-container field. | No seven-value enum or mode/texture restrictions in these schemas. D1 only establishes the older four formats. Do not use `output_format` for 3D or infer FBX/3MF/STL acceptance from a free-form string. |
| Output structure | S4: required `id`, `model`, `status`; optional `content`, `error`, `usage`, `created_at`, `updated_at`. `content.file_url: Optional[str]`: "URL of a generated non-video file (e.g. 3D mesh)." Optional response `file_format` and `texture_resolution` coexist with legacy `fileformat` and `subdivisionlevel`. | No model-specific successful-response fixture, per-format ZIP/single-file rule, archive manifest/main-file marker, material layout or decoder guarantees. Optional SDK fields do not guarantee presence. |
| Additional constraints | S2: `geometry_detail` = `smooth` or `micro`, "Only valid when `geometry_quality` is `high`, `xhigh` or `ultra`"; optional `face` and `preserve_uv` also exist. | Their necessity/defaults for the target model are unverified; do not silently introduce these product options. 3.0 image type/dimensions/size limits remain unverified. |

**Historical conclusion, superseded:** the public SDK alone did not establish the target-model contract. The corrected Lark documentation now supplies the required mapping and mode restrictions; actual paid integration testing remains separate.

### 历史接口缺口（已由上方飞书文档解决）

下表保留此前公开文档查证的历史问题，现已全部由本节开头的飞书 3.0 契约表解答，不再阻塞实现。文档未承诺 ZIP 内固定主文件路径，采用唯一候选/歧义回退策略。

| 必须核实的内容 | 当前证据缺口 |
| --- | --- |
| 1–6 图的序列化 | 是否直接使用多个 `image_url`，是否要求视角/角色字段，图片顺序的含义 |
| 几何精度 | 3.0 是否沿用 `subdivision_level`，以及五档枚举的请求契约；截图没有各档面数 |
| 纹理分辨率 | 实际请求字段、4K/8K 的序列化值和适用模式 |
| 完整模型模式 | 是否需要显式模式字段，几何、材质和格式之间是否存在限制 |
| 七种格式 | 3.0 的格式字段、枚举及组合限制 |
| 输入与输出 | 3.0 图片尺寸/体积限制、成功结果结构、归档内容和主文件标识 |

当前映射以飞书 3.0 文档为准。不得降级到 2.0、把六张图拼成一张或静默丢弃用户选项。接口文档核实不等于真实生成验收，真实调用项在得到实际证据前保持未完成。

## 影响范围

- 前端契约与画布：`frontend/lib/aigc/types.ts`、`node-registry.ts`、`model-local-inputs.ts`、`connection-validation.ts`、`definition-migration.ts`、`editor-store.ts`、`result-projection.ts`、`modality-colors.ts`、`node-display-name.ts`、`download.ts`。
- 前端 UI：`frontend/components/workspace/aigc/aigc-editor.tsx`、`aigc-flow-node.tsx`、`aigc-model-config-floating.tsx`、`aigc-canvas-context-menu.tsx`、`aigc-media-asset-dialog.tsx`；新增聚焦 3D 配置、预览卡片和查看器的组件。
- 前端资产与请求：`frontend/lib/api-types.ts`、`api-client.ts`、`asset-display.ts`、`components/workspace/workspace-asset-library.tsx`；新增 3D 预览缓存与批量元数据查询。
- 后端契约与运行：`backend/app/schemas/aigc.py`、`schemas/enums.py`、`schemas/__init__.py`、`services/aigc_dag.py`、`aigc_executor.py`、`aigc_gateway.py`、`aigc_pipeline.py`、`core/config.py`、`api/dependencies.py`。
- 后端存储与 API：`services/assets.py`、`aigc_asset_naming.py`、`api/aigc_routes.py`、`api/routes.py`；新增独立 Seed3D adapter、3D 文件识别与归档处理模块。
- 仓储：`repositories/aigc_model_output.py`、`aigc_asset_references.py`、内存/MySQL 仓储、`db/models.py`、`db/session.py`。按项目现有数据库升级方式增加可选供应商执行记录，不改写历史任务输入快照。
- 当前源码未发现可直接复用的通用 Preview Manifest 接口；本期为 3D 增加批量预览元数据接口，避免套用仍逐节点查询详情的代码路径。不借此重构全部旧媒体预览。

## 新增需求

### 需求 R1：节点、端口和有效输入

系统应注册模型节点 `model3d_generation`、模态节点 `model3d`、任务类型 `model3d_generation`、端口 `model3d_asset` 和资产分类 `generated_model3d`。

- 生成节点输入 `reference_images`：有序多条 `image_asset`；输出 `model3d`：单条 `model3d_asset`。没有文本提示词输入端口。
- 产物节点输入、输出均为 `model3d`，不发起付费任务，可手动添加并从已有 3D 资产中选择。
- 参考来源支持本地图片上传、图片资产库、上游图片节点。资产库保留分页与跨页选择，首期使用现有图片上传链路已支持的格式。
- 同一端口有连线时以上游有序输入为准，保留本地备用列表而不合并；断开恢复本地列表；上游无结果或失败不回退本地图片。
- 输入顺序使用显式稳定顺序字段，不能依赖对象遍历顺序。每项视角绑定稳定本地引用或上游边 ID，换序不改变视角；执行快照、界面编号及缓存 Hash 使用同一顺序和角色。
- 1–6 图是本次产品契约；空草稿、暂时失效的参考和超限草稿仍可保存。运行时说明缺图、超限、非图片、无访问权等具体原因，不静默截断、替换或裁切图片。
- 不添加主体一致性、画面质量或提示词语义等硬拦截；3.0 图片尺寸/大小要求只使用已核实的契约，不照搬 2.0 数值。

#### 场景：本地多图和上游接管

- **当** 用户加入三张图片、调整顺序、保存并刷新，
- **则** 图片及顺序不变；生成使用对应有序输入。
- **当** 用户连接上游图片端口，
- **则** 浮层展示实际生效的上游图片，本地列表成为备用；断开连线后恢复。

### 需求 R2：配置窗口

系统应复用现有图片/视频生成浮层的锚定、关闭、滚动和窄屏行为，桌面首选宽度 680px，与节点横向居中；手机端在视口内重排，不强行保持桌面宽度。

顶部为「参考素材」，提供等高 32px 的上传和资产库按钮、图片计数、有序图片卡片、视角选择、换序与移除操作。视角展示主视图/后视图/左视图/右视图/顶视图/底视图，补充视角相对主视图观察位置设置。图片保持原始比例。上游接管时能辨识有效来源并配置各边视角，本地备用内容不会被误认为本次输入。

底部常驻模型、几何精度、纹理、格式和生成按钮；窄屏允许换行。没有不适用于图生 3D 的自由文本提示词区、视频时长或画幅参数。

| 内部配置 | 产品默认值 | 可选值 |
| --- | --- | --- |
| `model` | `doubao-seed3d-3-0-261128` | 固定标签 Seed3D 3.0 |
| `geometry_quality` | `medium` | `low`、`medium`、`high`、`xhigh`、`ultra` |
| `texture_resolution` | `4K` | `4K`、`8K` |
| `file_format` | `glb` | GLB、FBX、OBJ、3MF、USD、USDZ |

每次请求显式发送 `texture=true`、`geometry_quality`、小写 `texture_resolution`、`file_format` 和每项视角。STL 不在本期生成选项中，已有 STL 可作为模型资产下载。`face`、`geometry_detail` 使用供应商默认值。

#### 场景：选择非 GLB

- **当** 用户选择 OBJ 并生成，
- **则** 仍创建 3D 产物节点，显示 OBJ 标记与下载入口，并说明「此格式暂不支持预览」；不自动再发一次 GLB 生成请求。

### 需求 R3：供应商适配与异步执行

系统应在后端使用独立 `Seed3D` HTTP adapter，复用服务端 `ARK_API_KEY`、`ARK_BASE_URL` 和连接池配置；不把 Seedance 的视频参数或豆包语音凭据发给 3D 接口。

- POST 创建供应商任务后，保存 provider task ID；GET 轮询至结束。浏览器仅访问项目 API。
- API Key、鉴权头、参考图 Base64、签名 URL 不进入前端配置、快照、模板或日志。
- 后端校验参考资产访问权，生成供应商可读取的短期签名 URL；不发送 localhost、同源相对地址或依赖应用 Cookie 的 URL。有效期覆盖生成超时和下载余量；若官方要求服务端内联输入，再按核实契约适配。
- 新增产品配置：`ARK_SEED3D_TIMEOUT_SECONDS=3600`、`ARK_SEED3D_POLL_INTERVAL_SECONDS=5`、`AIGC_SEED3D_CONCURRENCY=1`，均为正数；复用现有 worker lease 约束，不以截图中的 3 并发作为所有账号保证。
- 保存任务级 `provider_state`，包含供应商任务 ID、提交状态及最近观测状态，不放进不可变输入 `params`；数据库采用向后兼容的可空 JSON 字段，内存与 SQL 行为一致。
- 生成 POST 禁用 SDK/HTTP 层透明重试；提交结果未知时明确标为未知，不能再次自动创建。GET 临时网络错误/429 可在总超时内有界退避，尊重可用的 Retry-After；401/403 不重复轮询。
- 页面刷新不影响后台任务。进程中断按现有机制记录中断并保留供应商任务 ID；本期不新增跨重启自动恢复系统，也不自动重发生成。
- 用户取消意味着本地取消并停止采纳结果；本期不承诺供应商运行中任务已停止或退款。迟到结果不得覆盖取消状态或后续成功运行。
- 显示排队、生成、保存、成功、失败/超时等实际阶段，不伪造供应商百分比进度。

#### 场景：超时和重复点击

- **当** 创建请求超时而供应商是否接收未知，
- **则** 本地展示提交结果未知及手动处理提示，不透明重试；创建 Run 的现有幂等机制避免双击产生重复任务。
- **当** provider 成功但文件保存失败，
- **则** 错误阶段为持久化，不把重新调用模型当作自动修复。

### 需求 R4：七种格式的保存与下载

系统应把模型产物保存到现有 TOS/资产体系，不能以供应商临时链接作为最终资产地址。每次生成产生一个逻辑 `generated_model3d` 资产；封面、原始归档和 GLB 预览文件是同一资产的衍生对象，不重复出现在资产列表。

| 返回内容 | 持久化与下载行为 |
| --- | --- |
| 单个自包含 GLB | 校验 GLB 后保存，主下载为 `.glb`，MIME `model/gltf-binary` |
| ZIP 中有明确的单个自包含 GLB | 保存原始 ZIP 和提取的 GLB；主下载为 `.glb`，同时提供「原始压缩包」下载 |
| ZIP 中 GLB 依赖外部文件，或有多个无法确定主文件的 GLB | 保留完整压缩包可下载，标记预览不可用并说明原因；不随意挑第一个文件 |
| 其他格式 ZIP | 保存完整原始 ZIP，下载真实 `.zip` 文件，界面标记目标模型格式，保留纹理、材质和目录结构 |
| 其他格式的单文件 | 保存实际内容，使用对应扩展名下载，不伪装成 ZIP 或 GLB |

- `model_format` 与实际 `storage_format`、MIME 分别记录；OBJ 模型包的 ZIP MIME 不得导致它被当作普通非 3D 附件。3MF/USDZ 自身是容器，不能仅凭 ZIP 魔数将其误当作供应商外层归档。
- 元数据至少包含模型 ID、目标格式、实际存储形式、精度、纹理、文件大小、内容版本/摘要、输入引用、来源 task/run/node、供应商任务 ID及可用 token 用量。
- 使用独立文件检测器，不把 GLB/ZIP 交给图片解码器或 FFprobe。GLB 检查 magic、版本 2、声明长度、chunk 边界和 JSON；外部资源依赖不交由浏览器随意请求。
- 文件下载采用流式临时文件和受限解包；默认压缩/单文件上限 512 MiB、展开总量 2 GiB、条目数 2048，可服务端配置。这些是应用资源边界，不是官方模型限制；超限返回明确保存阶段错误。
- ZIP 拒绝绝对路径、目录穿越、符号链接、加密条目和越界解压，不执行归档内容；沿用远程下载的 URL/重定向限制。
- 缺文件、损坏归档或缺少所选格式文件为持久化失败；文件完整但浏览器不支持的 GLB 扩展为预览失败，两者不得混淆。
- GLB、七种实际单文件扩展名、ZIP 和衍生 WebP 均补全命名及下载映射，不仅在前端补后缀。供应商输入和结果不进入公共图片/视频的错误分类。
- 模型文件及资产记录、追溯关系保存后才报告生成成功；封面生成不阻塞任务成功。失败时清理临时文件和不完整对象，删除资产时清理归档、GLB 和封面。

#### 场景：链接过期后使用

- **当** 供应商链接过期，用户刷新或重开历史画布，
- **则** 仍能通过项目受鉴权的同源链接下载完整文件；GLB 可独立加载，不再依赖供应商域名。

### 需求 R5：GLB 静态节点与封面

3D 产物节点沿用模态节点隐藏标题的规则，保留格式标记、状态和精简下载入口；模型生成节点保留标题。3D 模态采用独立、低面积的青色端口/图标标识，节点底色仍为 `bg-card`。

- 已有封面使用静态 WebP 与 `object-contain` 显示，不创建 WebGL。
- 无封面显示 3D 图标与「预览准备中」或「双击查看」状态，不把输入参考图冒充生成模型封面。
- 首次可见且没有封面的 GLB 进入共享串行封面队列，整个页面最多一个临时渲染任务；画布外节点不下载 GLB、不渲染。
- 自动封面限已知文件不超过 64 MiB、已知纹理不高于 4K。8K、超限或大小未知时仅在用户主动打开交互预览后生成封面，避免恢复大画布时批量下载重模型；这是预览调度策略，不限制生成或下载。
- 首版封面为 640×480 WebP，完整包围模型，包含背景留白；按资产 ID、内容版本和渲染版本去重，重跑后不得沿用旧封面。
- editor 可将首个有效封面保存为衍生对象；服务端仅接受授权资产、匹配内容版本、实际可解码 WebP 和不超过 1 MiB 的内容，不能改写模型本体。viewer 只使用本地封面，不写服务器。
- 封面上传失败可保留当前会话缓存；不会把已成功生成的任务改为失败。打开交互预览时暂停背景封面队列，释放后台 renderer 后再创建查看器。

#### 场景：多个已生成节点

- **当** 打开含 20 个已有封面的 3D 产物画布，
- **则** 初始 GLB 请求数为 0，WebGL context 数为 0；只加载可见轻量封面。
- **当** 一个新可见 GLB 没有封面且符合自动封面条件，
- **则** 串行生成封面，完成后释放 WebGL 和模型资源，不进入持续动画循环。

### 需求 R6：GLB 交互查看器

GLB 节点双击打开覆盖视口的大窗口，层级高于全局顶栏与管理员菜单；手机另提供可访问的查看按钮，键盘可用 Enter 打开、Escape 关闭。

- 打开后按模型世界包围盒自动取景，保持完整比例，支持轨道旋转、缩放、平移与重置视角；接近/远离裁剪面随模型尺度设置。
- 显示 glTF 标准 PBR 材质和纹理；使用固定中性环境光照、正确色彩空间，不依赖外部图片或 HDR 链接。
- 工具区仅保留格式/文件信息、重置、下载和关闭；不加入网格编辑、材质编辑、动画控制或 AR。
- 桌面与触摸手势不传播到画布；查看器区域具有 `nodrag/nopan/nowheel` 保护。静态节点非控件区域可拖拽，沿用 4px 阈值，拖拽结束不误触双击。
- 查看器客户端动态导入，SSR 不访问 WebGL；按需渲染，静止后停止连续 RAF，不默认自动旋转；pixel ratio 上限 2。
- 关闭、切换资产、删除节点、路由离开时中止下载并释放 geometry、material、texture、controls、renderer、临时 URL 和监听器。反复开关不能累积 WebGL context。
- 如实际产物使用 Draco/Meshopt/KTX2，则随应用提供相应本地解码资源并验证；不使用运行时第三方 CDN。不支持的扩展给出可理解错误并保留下载，不能声称预览通过。
- 默认只预览自包含 GLB；含外部文件引用的模型包保留下载，首期不实现任意外部资源解析。
- 无 WebGL、加载失败、损坏数据、纹理超出设备能力、context lost 均提供错误、重试预览和下载；重试预览不调用生成接口。不承诺所有设备流畅加载 ultra/8K，也不修改或重新生成原产物。

#### 场景：独立预览失败

- **当** 手机无法分配高精度模型的 GPU 资源，
- **则** 显示预览失败并允许下载，原资产与生成成功状态保持不变；关闭后画布继续可用。

### 需求 R7：批量预览、资产库和权限

系统应增加 `POST /api/aigc/pipelines/{pipeline_id}/model3d-previews`，作为只读批量预览元数据接口；请求为有序去重的 `asset_ids`，单批最多 200 个，按现有鉴权检查每个资产的画布引用与访问权。

- 返回每项的格式、大小、内容版本、预览可用状态、封面/GLB/下载同源路径及不可用原因；不返回 TOS 对象密钥或供应商签名链接。
- 20 节点首次加载最多一次批量元数据请求，不新增 N 次资产详情请求；超过单批上限按批次处理。
- React Query 以资产 ID 和内容版本复用缓存；封面上传只失效对应资产项。输出描述随 Run 可用时复用，但不修改历史 Run snapshot。
- 新增同源封面读写及原始归档下载路径，复用 `/api/assets/{asset_id}/content` 主文件鉴权；内容版本参与缓存标识，私有资产不得用绕过权限的公共缓存策略。
- 资产库识别并筛选「3D 模型」，GLB 显示已有封面、其他格式显示格式卡片；列表不加载 GLB 或创建 WebGL。输出节点可选择已授权的 3D 资产。
- 原有图片/视频/音频素材选择器不能把 3D 资产当作这些模态输入；现有分页、搜索和选择行为保持。
- viewer 可查看和下载有权访问的产物，不能创建、编辑、上传封面或运行；前后端均校验。

#### 场景：封面和原始包权限

- **当** 未登录或无资产权限的请求访问 GLB、封面或原始压缩包，
- **则** 与现有资产权限体系一致返回 401/403/404，不通过衍生路径绕过鉴权。

### 需求 R8：可观测性

创建、轮询结束、取消、超时、保存、自动物化和封面失败应记录结构化 TLS 事件，包含 pipeline/run/node/task/provider task ID、模型、参考数量、格式、精度、纹理、错误阶段、供应商 request ID、阶段耗时及可用用量。

默认不记录参考图、完整模型响应、二进制、签名 URL、密钥或鉴权头；原文调试仅使用现有受控 TLS 通道，排除二进制和凭据，不输出到本地控制台。用户可见错误使用脱敏可定位文案。

## 修改需求

### 需求 R9：输出节点物化与历史一致性

`model3d_generation:model3d` 应加入主输出映射，`Model3DConfig` 包含 `asset_id` 及三个来源字段：`generated_by_model_node_id`、`generated_output_handle`、`generated_from_run_id`。

- GLB 与非 GLB 都物化为 `model3d`，根据明确资产分类/格式识别主输出，不能只用 `mime_type.startswith("model3d/")` 判定。
- 首次成功生成或缓存复用创建一个受管节点；已有手工连接的 3D 输出节点时直接投影，不额外创建。
- 重跑更新同一个受管节点的产物，保留位置、名称和用户额外连线；从 GLB 改为 OBJ 时释放旧预览并更新格式。
- 删除自动连线后解除来源关系并保留当前资产，后续生成不得重新接管该节点；可以按现有规则为后续生成创建新的输出节点。
- 普通画布按产物来源跨分支解析，后续其他分支生成不能使旧结果消失；显式查看历史 Run 时严格按对应 snapshot 投影，不串结果。
- 服务端物化与自动保存并发时使用 revision/三方合并保留新增节点及用户编辑；物化失败不能回滚已保存的成功模型。

#### 场景：不同分支连续生成

- **当** 分支 A 已生成 GLB，随后分支 B 生成 OBJ，
- **则** A 的封面和 GLB 来源仍可解析，B 显示 OBJ 下载；历史切换不会把 B 结果写到 A。

### 需求 R10：缓存、模板和资产保护

- 缓存 Hash 包括固定模型、有效有序参考身份及版本、各参考图片角色、几何质量、纹理分辨率、输出格式和 adapter 契约版本；被上游覆盖的本地备用列表、查看器视角、封面状态不参与。
- 换序、替换有效参考、修改任何生成参数均使相关生成缓存失效；旋转模型或生成封面不导致重新收费。
- 草稿和任务引用保护输入、输出模型资产；同一资产的 ZIP/GLB/封面跟随主体删除，不额外出现在通用图片列表。
- 模板清除具体资产绑定和自动来源关系，保留模型、精度、纹理和格式。
- 新增数据库字段可空；现有节点定义、任务、资产、模板可无损读取。检查非原生枚举的长度/约束，不能仅修改 Python 枚举就假定所有部署自动兼容。

## 移除需求

无。

## 验收边界

- 契约与集成测试覆盖 1/6 图、顺序、参数枚举、七种格式、ZIP/GLB、运行状态、无自动生成重试、资产下载、命名、权限、物化、缓存和历史投影。
- 前端通过定向测试、TypeScript、ESLint、构建；后端通过完整回归、Ruff 致命错误检查与编译检查；运行 `git diff --check`。
- Playwright 使用 1440×900、834×1112、390×844，覆盖配置、普通画布、GLB 操作、非 GLB 下载、刷新、历史/跨分支、只读和错误；真实 WebGL 夹具验证渲染，不能只靠 DOM 检查。
- 模拟 20 个已有封面的 3D 节点验证批量元数据请求 ≤1、初始 GLB 请求=0、WebGL context=0；缺封面队列并发≤1、交互查看器与封面 renderer 总活动数≤1。连续开关 10 次后无遗留活动 context。
- 在固定浏览器环境使用明确记录大小/三角面数/纹理的测试 GLB，记录首次预览耗时 P75、下载请求数和关闭后的资源；不把测试夹具指标当作 ultra/8K 或真实供应商性能。
- 真实接入验收需要在契约核实且用户批准付费联调后，以受控次数验证：单图 GLB、多图 GLB、非 GLB 压缩包，以及未被前述样本覆盖的 8K/新增精度能力。可合并样本，不自动重试；其余格式的真实证据边界必须列明。
- 无真实调用条件时，模拟验证可完成但真实检查项保持未通过；规格审批不等于授权无限次付费请求。

## 实施状态

规格已获用户批准。生成节点、输出节点、文件存储和查看器已按更正后的飞书 3.0 文档实现。本地验证详情见 [verification.md](verification.md)。尚未调用付费生成接口或部署；真实方舟与 TOS 验证单列在验收清单中。
