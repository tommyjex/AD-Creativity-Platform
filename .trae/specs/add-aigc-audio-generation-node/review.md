# 音频生成节点特性 — 独立只读最终评审

- 评审日期：R1 2026-11-30；R2 2026-12-01（北京时间）
- 评审范围：`add-aigc-audio-generation-node` 规格（spec.md）、任务（tasks.md）、验收清单（checklist.md，共 36 项）对应的前后端全部变更
- 评审方式：新鲜上下文独立审查；源码逐文件复核 + 证据文件交叉验证 + 只读命令/定向测试复验。未修改任何产品代码、`.env`、spec/tasks/checklist，未调用 openspeech，未读取或输出任何密钥值，未删除文件
- 最新总体结论：**Pass（R2）**。36/36 项验收点已具备通过证据；R1 的纯文本保存闭环与图片参考两项缺口已由新授权下的真实联调和新鲜上下文独立复核关闭。保留本报告注明的模拟、SQLite、TestClient、TLS 发送侧及单样本质量边界。
- 历史口径纠正：前轮三次请求是当时执行预算，不能当作用户明确规定的总付费额度；前轮纯文本保存失败的根因未唯一证明，本轮成功也不证明此前是 TOS 瞬时故障。

## Review History

| 轮次 | 评审者 | 范围 | 结论 |
| --- | --- | --- | --- |
| R1（历史） | 独立只读评审代理 | 规格符合性、前后端实现、后端/前端/浏览器证据真实性、失败项归因独立性 | Blocked：实现与模拟证据通过，真实付费联调 2 项待授权复验 |
| R2（最新，2026-12-01） | 新鲜上下文独立只读评审代理 | 两项真实联调缺口、文件/数据库/报告一致性、TLS 口径、最终移动证据 | Pass：缺口闭合，无新增产品阻断项；文档历史口径已纠正 |

### R2 独立复核证据

- **Result**：`pass`，沿用 R1 已通过的其他检查点。本轮没有修改产品代码，也未在复核中再次发起付费请求。
- **Checks Performed**：核对规格与新旧 harness、脱敏报告及少量源码；独立计算 SHA-256、运行 FFprobe 和 FFmpeg 完整解码；以只读 immutable 方式检查三份 SQLite 完整性、外键、资产元数据及 Task/Run/Node/Pipeline 关联；确认真实 provider/TOS 未被 mock。
- **CP-R34 / TR-7.1（rule）**：`pass`。纯文本生成 11026.86ms、保存 2636.48ms；49363 bytes、3.030204 秒；生成留存、TOS 读回留存和归档文件哈希一致，数据库重开及产品媒体路由通过。
- **CP-R35（rule）**：`pass`。图片参考生成 13942.14ms、保存 315.75ms；53960 bytes、3.317551 秒；前轮音频参考 49363 bytes、3.030204 秒亦独立解码通过。三份样本追溯记录分别为 1/2/2 条，播放/下载 200、Range 206、未认证 401。
- **CP-TLS / TR-7.2（rule）**：`pass`，保留远端回读边界。每模式一次生成 POST，无自动重试；8 条 TLS 事件为两次生成及保存的开始/结束，日志投递重试/丢弃/待发均为 0。发送侧完成不等于已用 SearchLogs 查询到事件。
- **CP-Mobile（rule）**：`pass（模拟）`。最终 390×844 五套结果 20/20，通过汇总与原始结果/截图核对，无页面异常或横向溢出；真实供应商请求和 API 转发均为 0。下载使用页面 fetch 校验字节，不能称原生下载管理器落盘通过。
- **Findings**：无产品整改项。文档事项已关闭：纠正授权预算与历史根因表述、更新最新 Pass 状态并保留 R1 历史。其余 F2/F3/F4 仍为非阻断建议/既有基线。
- **Evidence**：`evidence/20261201/{live-report.json,prior-live-report.json,mobile-summary.json,mobile-offline-guard.json,text.mp3,image.mp3,verification.md}`。前四份 JSON 与 `/tmp` 原始文件逐字节一致。
- **Scope**：真实供应商 + TOS + 隔离 SQLite + TestClient 产品路由；seed Run/Task 为 queued，不代表后台 Runtime→浏览器或生产 MySQL 验证。单样本成功不代表声音质量、参考一致性或稳定性全面验证。

以下保留 R1 的详细检查、发现与历史结论；涉及未完成项时以 R2 最新记录为准。

### 本次独立复验执行的命令与结果（全部只读）

| 命令 | 结果 |
| --- | --- |
| `.venv/bin/python -m pytest backend/tests/test_volc_audio.py test_asset_generated_audio_storage.py test_aigc_audio_execution.py test_aigc_audio_generation_contract.py test_aigc_audio_repository.py -q` | 178 passed |
| `npx vitest run tests/aigc-audio-generation.test.tsx tests/aigc-audio-generation-contract.test.ts`（frontend） | 2 files / 52 passed（UI 文件 21 项，与采样率修复证据一致） |
| `npx vitest run tests/aigc-audio-player.test.tsx tests/aigc-download.test.ts tests/aigc-run-scope.test.ts` | 3 files / 28 passed |
| `npx vitest run tests/aigc-task5-output-sync.test.ts tests/aigc-flow-node.test.tsx` | 2 files / 69 passed |
| `npm run typecheck`（frontend） | exit 0 |
| `npm run lint`（`eslint . --max-warnings=0`） | exit 0 |
| `.venv/bin/ruff check --select E9,F63,F7,F82 backend/` | All checks passed（规格约定的致命错误门禁） |
| `.venv/bin/python -m py_compile`（5 个变更后端文件） | OK |
| `git diff --check` | clean |
| 源码密钥模式扫描 + `git ls-files`  env 跟踪核查 | 无硬编码密钥；仅 `.env.example` 被跟踪且值为空 |

## Checkpoint Results（rule/rubric）

评级口径：

- **PASS**：源码与自动化证据均满足规格，评审代理独立复核通过
- **PASS（模拟边界）**：功能逻辑通过，但证据来自 mock/内存仓储/SQLite/本地 FFprobe，不等同真实供应商或生产 MySQL 验证
- **BLOCKED（外部授权）**：产品代码路径已由模拟与部分真实证据覆盖，完整真实闭环受付费授权/供应商能力阻塞，非产品缺陷
- **INFO**：观察项，不影响验收

### 一、节点与输入（checklist #1–#10）

| # | 验收点（摘要） | 评级 | 独立复核证据与模拟边界 |
| --- | --- | --- | --- |
| 1 | 面板/右键添加「音频生成」，前后端类型、端口、默认配置一致 | PASS（UI 为模拟边界） | 后端注册 [aigc.py#L2743-L2758](file:///Users/bytedance/AD-Creativity/backend/app/schemas/aigc.py#L2743-L2758)（prompt 可选、reference_audios 多连上限 3、reference_images 单连、audio 输出、model 固定 seed-audio-1.0）；前端 [node-registry.ts#L180-L194](file:///Users/bytedance/AD-Creativity/frontend/lib/aigc/node-registry.ts#L180-L194) 同构；默认值契约 [aigc.py#L1389-L1438](file:///Users/bytedance/AD-Creativity/backend/app/schemas/aigc.py#L1389-L1438) 与 [audio-generation-contract.ts#L14-L21](file:///Users/bytedance/AD-Creativity/frontend/lib/aigc/audio-generation-contract.ts#L14-L21) 一致；Playwright 三视图口 `node_add` 均 PASS（`/tmp/aigc-audio-browser-final/*-core.json`，mock harness） |
| 2 | 无连线本地文本生成，空草稿可保存重开 | PASS（真实生成部分受阻，见 #34） | 保存期校验仅做结构校验、不做运行时限制（[aigc.py#L1429-L1438](file:///Users/bytedance/AD-Creativity/backend/app/schemas/aigc.py#L1429-L1438) 注释明确）；Playwright `empty_draft` 三视图口 PASS；执行期缺提示词报 `missing_prompt`（[aigc_executor.py#L1431-L1434](file:///Users/bytedance/AD-Creativity/backend/app/services/aigc_executor.py#L1431-L1434)） |
| 3 | 同端口上游优先、保留本地备用、断开恢复，上游失败不回退本地 | PASS | [aigc_dag.py#L138-L154](file:///Users/bytedance/AD-Creativity/backend/app/services/aigc_dag.py#L138-L154) 按 connected 端口遮蔽本地值；[aigc_executor.py#L1414-L1425](file:///Users/bytedance/AD-Creativity/backend/app/services/aigc_executor.py#L1414-L1425) 连线时整体改用上游；后端 `test_upstream_overrides_same_port_and_keeps_asset_version_hash`、Playwright `upstream_ports`（三视图口 PASS）；前端连线提示只读且保留备用文案见 [aigc-audio-generation-config.tsx#L221](file:///Users/bytedance/AD-Creativity/frontend/components/workspace/aigc/aigc-audio-generation-config.tsx#L221) |
| 4 | 统一上传/资产库入口，自动识别 MP3/WAV 或 JPEG/PNG/WebP | PASS（模拟边界） | 单入口 accept 串与自动识别 [audio-generation.ts#L77-L86](file:///Users/bytedance/AD-Creativity/frontend/lib/aigc/audio-generation.ts#L77-L86)；后端媒体检测仅放行 MP3/WAV（[media_inspector.py#L397-L408](file:///Users/bytedance/AD-Creativity/backend/app/services/media_inspector.py#L397-L408)）、图片 JPEG/PNG/WebP（[volc_audio.py#L307-L316](file:///Users/bytedance/AD-Creativity/backend/app/services/volc_audio.py#L307-L316)）；Playwright `unified_media` 三视图口 PASS（mock 上传） |
| 5 | 音频+音色共 3 有序槽位；图片最多 1 张且互斥；冲突不静默删素材 | PASS | 前端冲突提示且保留素材 [audio-generation.ts#L68-L75](file:///Users/bytedance/AD-Creativity/frontend/lib/aigc/audio-generation.ts#L68-L75)、添加拦截 [aigc-audio-generation-config.tsx#L126-L155](file:///Users/bytedance/AD-Creativity/frontend/components/workspace/aigc/aigc-audio-generation-config.tsx#L126-L155)；后端执行期 `mixed_references`/`too_many_references`（[aigc_executor.py#L1435-L1443](file:///Users/bytedance/AD-Creativity/backend/app/services/aigc_executor.py#L1435-L1443)、[volc_audio.py#L262-L271](file:///Users/bytedance/AD-Creativity/backend/app/services/volc_audio.py#L262-L271)）；DAG 保存豁免使冲突草稿可留存修复（[aigc_dag.py#L389-L392](file:///Users/bytedance/AD-Creativity/backend/app/services/aigc_dag.py#L389-L392)）；Playwright `slots_mutex` 三视图口 PASS |
| 6 | 普通/放大编辑器 `@音频N`、键盘选择、中文输入法 | PASS（模拟边界） | 复用 ProseMirror 引用编辑器 [aigc-audio-generation-config.tsx#L194-L206](file:///Users/bytedance/AD-Creativity/frontend/components/workspace/aigc/aigc-audio-generation-config.tsx#L194-L206)；IME composition 逃逸处理见同文件 L266-L270 与浮层 [aigc-model-config-floating.tsx#L169-L183](file:///Users/bytedance/AD-Creativity/frontend/components/workspace/aigc/aigc-model-config-floating.tsx#L169-L183)；Playwright `mentions` 三视图口 PASS（composition 为合成事件，非真实 OS 输入法，已在 harness REPORT 标注边界） |
| 7 | 结构化引用换序/删除/连线接管/断开/保存重开后稳定绑定，失效回退不误绑 | PASS（模拟边界） | 稳定身份 `local:{slot.id}`/`edge:{edge.id}` 与编号投影 [audio-generation.ts#L33-L66](file:///Users/bytedance/AD-Creativity/frontend/lib/aigc/audio-generation.ts#L33-L66)；后端同序编译 [aigc_dag.py#L179-L196](file:///Users/bytedance/AD-Creativity/backend/app/services/aigc_dag.py#L179-L196)；后端 `test_ordered_slots_compile_and_hash_effective_versions`、Playwright `stable_refs` 三视图口 PASS |
| 8 | 上游提示词与手输引用保持原文，HTTP references 顺序与有效编号一致 | PASS | 手输 `@音频N` 不转结构化（parts 不匹配时原样返回，[aigc_dag.py#L182-L185](file:///Users/bytedance/AD-Creativity/backend/app/services/aigc_dag.py#L182-L185)）；前端提示文案与 Playwright `raw_mention` 三视图口 PASS；网关按编译顺序构造引用 [aigc_gateway.py#L837-L869](file:///Users/bytedance/AD-Creativity/backend/app/services/aigc_gateway.py#L837-L869)，`test_volc_audio.py` 对请求体做精确断言 |
| 9 | MP3/WAV、采样率、语速/音量/音调按默认与范围序列化，无虚构 duration | PASS | 后端速率矩阵与范围 [volc_audio.py#L242-L261](file:///Users/bytedance/AD-Creativity/backend/app/services/volc_audio.py#L242-L261)；请求体仅 model/text_prompt/audio_config/enable_subtitle/references（[volc_audio.py#L322-L336](file:///Users/bytedance/AD-Creativity/backend/app/services/volc_audio.py#L322-L336)），全文件无 duration 请求字段；前端矩阵 [audio-generation-contract.ts#L9-L13](file:///Users/bytedance/AD-Creativity/frontend/lib/aigc/audio-generation-contract.ts#L9-L13)；Playwright `parameters.serialization_no_duration=true`、`legal_rate_retained_as_spec=true`（采样率保留修复端到端证实） |
| 10 | 官方限制执行时报具体错误，未知元数据先探测，无语义硬拦截/静默截断 | PASS | 3000 字符、3 槽、10MB、30 秒、互斥均在执行/适配器层校验（[aigc_executor.py#L1431-L1443](file:///Users/bytedance/AD-Creativity/backend/app/services/aigc_executor.py#L1431-L1443)、[volc_audio.py#L297-L316](file:///Users/bytedance/AD-Creativity/backend/app/services/volc_audio.py#L297-L316)）；时长缺失先 ffprobe 探测（[volc_audio.py#L141-L214](file:///Users/bytedance/AD-Creativity/backend/app/services/volc_audio.py#L141-L214)）；草稿期不拦截由 `test_official_limits_apply_at_execution_not_draft` 与 `test_excess_image_wires_are_repairable_drafts_and_fail_at_execution` 覆盖 |

### 二、服务端与资产（checklist #11–#22）

| # | 验收点（摘要） | 评级 | 独立复核证据与模拟边界 |
| --- | --- | --- | --- |
| 11 | 独立音频密钥与正确 HTTP 地址，密钥不入代码/前端/快照/夹具/日志 | PASS | 独立配置 `volc_audio_api_key: SecretStr(repr=False)`、超时默认 300 且 gt=0（[config.py#L161-L162](file:///Users/bytedance/AD-Creativity/backend/app/core/config.py#L161-L162)、环境载入 L392-L395）；端点唯一且正确（[volc_audio.py#L218](file:///Users/bytedance/AD-Creativity/backend/app/services/volc_audio.py#L218)）；`.env.example` 仅空值与说明；测试只用 `secrets.token_hex` 合成凭据并断言不外泄（[test_volc_audio.py#L47-L64](file:///Users/bytedance/AD-Creativity/backend/tests/test_volc_audio.py#L47-L64)、L516-L533）；独立扫描 560 文件 0 匹配（`/tmp/audio-independent-checkpoint.json`），评审代理复扫无硬编码；`git ls-files` 确认无 `.env` 跟踪 |
| 12 | 私有参考授权后读取，Base64/speaker 提交，不发不可访问本地 URL | PASS（真实私有项目场景未覆盖） | 网关先校验 PUBLIC/SUCCEEDED/类型/MIME 再读字节（[aigc_gateway.py#L848-L874](file:///Users/bytedance/AD-Creativity/backend/app/services/aigc_gateway.py#L848-L874)）；请求只含 `audio_data`/`image_data`/`speaker`（[volc_audio.py#L272-L321](file:///Users/bytedance/AD-Creativity/backend/app/services/volc_audio.py#L272-L321)），全链路无参考 URL 字段；`test_reference_authorization_precedes_read_and_provider_call` 参数化覆盖；真实音频参考样本经 TOS 读回 Base64 联调成功（report.json） |
| 13 | 默认 300 秒超时、后台 Task 执行、取消后不采纳迟到结果 | PASS（真实取消收费请求未验） | `asyncio.timeout(timeout)` + httpx 超时（[volc_audio.py#L376-L395](file:///Users/bytedance/AD-Creativity/backend/app/services/aigc_gateway.py)）；独立音频信号量与后台 worker（[aigc_executor.py#L293](file:///Users/bytedance/AD-Creativity/backend/app/services/aigc_executor.py#L293)、L2309-L2311）；fencing token 提交 + 迟到结果 `accepted=False` 清理（L2341-L2358、取消分支 L2367-L2390）；`test_canceled_late_result_is_cleaned_and_never_materialized` PASS；图片真实样本 300 秒超时实测命中（外部能力项，见 #35） |
| 14 | 成功可缺 code；鉴权/限流/业务错误/超时/空结果/无效 Base64/媒体均处理 | PASS | 仅在 8 位 4/5 开头码或非 200 时判失败（[volc_audio.py#L414-L427](file:///Users/bytedance/AD-Creativity/backend/app/services/volc_audio.py#L414-L427)）；`test_success_is_not_restricted_to_code_zero`（含 code=None/0/20000000）；错误映射 [volc_audio.py#L512-L522](file:///Users/bytedance/AD-Creativity/backend/app/services/volc_audio.py#L512-L522)；解码/探测/空结果分支均有测试，178 项定向全过 |
| 15 | 不透明自动重试生成 POST；取消/超时提示不承诺供应商停止计费 | PASS | 单次 POST、`follow_redirects=False`、无重试（[volc_audio.py#L377-L395](file:///Users/bytedance/AD-Creativity/backend/app/services/volc_audio.py#L377-L395)）；网关将 VolcAudioError 标 `retryable=False`（[aigc_gateway.py#L671-L678](file:///Users/bytedance/AD-Creativity/backend/app/services/aigc_gateway.py#L671-L678)）；执行器重试分支显式排除音频（[aigc_executor.py#L2425-L2428](file:///Users/bytedance/AD-Creativity/backend/app/services/aigc_executor.py#L2425-L2428)）；超时文案「provider outcome is unknown. Retry manually.」（volc_audio.py L463-L468）；`test_audio_worker_never_automatically_retries_retryable_errors` PASS；真实三次额度无重复请求（paid-attempts.lock=3） |
| 16 | 输出保存为 generated_audio，含实际 MIME/大小/格式/时长，临时 URL 不作最终地址 | PASS（文本样本真实闭环受阻，见 #34） | 优先 Base64 解码、无 audio 才下载 URL 且强制公网 HTTPS/重定向校验/大小上限（[assets.py#L1237-L1254](file:///Users/bytedance/AD-Creativity/backend/app/services/assets.py#L1237-L1254)、下载器 L214-L254）；ffprobe 实际容器决定 MIME/扩展名，duration 与 original_duration 分列（L1255-L1274）；类型显式 `GENERATED_AUDIO`（L1279-L1284）；真实音频参考样本 MP3 49363B、探测 3.03s、TOS+SQL+FFmpeg 完整解码通过（report.json，asset 摘要 91de52b11428） |
| 17 | 保存失败不误报成功/不自动重新生成，失败阶段可定位、临时对象清理 | PASS（真实失败对象 ID 不可核对，保留边界） | 持久化在资产+引用落库后才返回（[assets.py#L1309-L1321](file:///Users/bytedance/AD-Creativity/backend/app/services/assets.py#L1309-L1321)）；BaseException 回滚对象并包装为带 phase 的 VolcAudioError、明示未重试（L1322-L1341）；线程上传先 shield 等待再清理，防迟到对象（L1307-L1320）；`test_failure_cleans_objects_and_does_not_commit_success`、`test_upload_cancellation_waits_for_late_thread_then_cleans`、TLS `error_type` 三个测试 PASS；TOS 只读核查无孤儿对象（`/tmp/audio-backend-remediation/tos-readonly-*.log`） |
| 18 | 资产库/预览清单/同源播放/下载/删除保护/任务追溯支持生成音频 | PASS（前端预览清单为模拟边界） | 资产类型白名单含 generated_audio（[media-assets.ts#L6-L10](file:///Users/bytedance/AD-Creativity/frontend/lib/aigc/media-assets.ts#L6-L10)、[routes.py#L5588-L5589](file:///Users/bytedance/AD-Creativity/backend/app/api/routes.py#L5588-L5589)）；休眠本地资产保护 [aigc_asset_references.py#L25-L36](file:///Users/bytedance/AD-Creativity/backend/app/repositories/aigc_asset_references.py#L25-L36)；真实只读复验：播放 200/下载 200/Range 206/资产库 200、未登录 401（readonly-report.json）；输入+输出追溯各一条（report.json trace_refs=2）；播放/下载 Playwright `materialize_play` 三视图口 PASS（mock 媒体） |
| 19 | 可接音频节点/音频生成/视频参考/多轨，目标自身限制仍生效 | PASS（付费下游未真实联调） | 网关音频白名单含 GENERATED_AUDIO（[aigc_gateway.py#L849-L853](file:///Users/bytedance/AD-Creativity/backend/app/services/aigc_gateway.py#L849-L853)、L2021、多轨 L2362）；30 秒参考上限对生成音频同样生效、不裁切（[volc_audio.py#L300-L305](file:///Users/bytedance/AD-Creativity/backend/app/services/volc_audio.py#L300-L305)）；`test_generated_audio_is_accepted_by_existing_asset_filters` PASS；Playwright `downstream` 四类连线三视图口 PASS |
| 20 | 有效顺序/版本/音色 ID/提示词/参数进 Hash，被覆盖本地备用不影响缓存 | PASS | 连线资产按 ordinal 摘要、本地槽位仅在无连线时入 hash、speaker 以值摘要（[aigc_executor.py#L1504-L1553](file:///Users/bytedance/AD-Creativity/backend/app/services/aigc_executor.py#L1504-L1553)、L1604-L1647）；输出参数保留在 hashable config（L1564-L1571 仅剔除 local_*）；换序/资产版本/音色变化改 hash、上游接管后改本地备用 hash 不变，由两个 hash 专项测试证明 |
| 21 | 模板清除资产与自动来源，引用安全回退，保留非密钥音色 ID | PASS | 模板 canonicalization 弹出本地资产、仅保留 speaker 槽、失效引用转 text 名称、模态节点清 asset_id 与三个 generated 字段（[aigc_pipeline.py#L176-L217](file:///Users/bytedance/AD-Creativity/backend/app/services/aigc_pipeline.py#L176-L217)）；`test_template_clears_assets_and_retains_speaker_bindings` PASS；前端模板模式禁用素材编辑并提示音色可保留（[aigc-audio-generation-config.tsx#L238](file:///Users/bytedance/AD-Creativity/frontend/components/workspace/aigc/aigc-audio-generation-config.tsx#L238)） |
| 22 | TLS 关联 ID/provider logid/分阶段耗时，默认不记录提示词/载荷/凭据 | PASS（TLS 远端 SearchLogs 回读未验） | 上下文白名单字段制 + 敏感键脱敏 + URL 去 query（[logging.py#L36-L109](file:///Users/bytedance/AD-Creativity/backend/app/core/logging.py#L36-L109)、L208-L246）；mode/reference_count 转入安全 JSON summary（[volc_audio.py#L104-L114](file:///Users/bytedance/AD-Creativity/backend/app/services/volc_audio.py#L104-L114)）；logid 含密钥时丢弃（volc_audio.py L399-L400）；生成/输入解析/持久化三类事件与两阶段耗时；真实 harness 10 事件 dropped=0 且无提示词/密钥/URL（report.json tls 段） |

### 三、结果与画布（checklist #23–#29）

| # | 验收点（摘要） | 评级 | 独立复核证据与模拟边界 |
| --- | --- | --- | --- |
| 23 | 符合条件创建一个音频输出节点，已有手工下游不重复创建 | PASS | 主结果映射含 audio_generation→audio（[aigc.py#L146-L156](file:///Users/bytedance/AD-Creativity/backend/app/schemas/aigc.py#L146-L156)）；已存在手工连线时返回 `already_connected`（[aigc_model_output.py#L237-L242](file:///Users/bytedance/AD-Creativity/backend/app/repositories/aigc_model_output.py#L237-L242)）；`test_audio_manual_consumer_prevents_duplicate_output` PASS |
| 24 | 重跑/缓存复用更新同一受管节点，保留布局/名称/额外连线 | PASS（UI 布局为模拟边界） | 受管节点仅更新 config 并保留 node id（[aigc_model_output.py#L199-L235](file:///Users/bytedance/AD-Creativity/backend/app/repositories/aigc_model_output.py#L199-L235)）；`test_audio_output_reuses_identity_preserves_edits_snapshots_and_detaches`、前端 30 项 task5 受管参数化测试 PASS |
| 25 | 删自动连线保留音频并解除关系，后续运行不重新接管 | PASS | 后端 detach 清三来源字段、保留 asset_id（[aigc_model_output.py#L48-L105](file:///Users/bytedance/AD-Creativity/backend/app/repositories/aigc_model_output.py#L48-L105)）；前端 removeEdge 同语义（[editor-store.ts#L612-L654](file:///Users/bytedance/AD-Creativity/frontend/lib/aigc/editor-store.ts#L612-L654)）；后端仓储 detach 专项测试与 Playwright `detach_merge` 三视图口 PASS |
| 26 | 当前 Run 立即显示，历史 Run 不串结果，snapshot 不回写 | PASS（模拟边界） | run guard 拒绝 stale/canceled/未提交结果（[aigc_model_output.py#L108-L146](file:///Users/bytedance/AD-Creativity/backend/app/repositories/aigc_model_output.py#L108-L146)）；前端按来源 run 投影（result-projection/run-scope）；Playwright `history` 三视图口 PASS |
| 27 | 自动保存并发不丢节点/改动，物化失败不回滚成功媒体任务 | PASS（前端三方合并为模拟边界） | 物化异常仅记 TLS 后返回、任务成功为准（[aigc_executor.py#L664-L685](file:///Users/bytedance/AD-Creativity/backend/app/services/aigc_executor.py#L664-L685)）；仓储 revision 锁内替换并可回滚引用（[memory.py#L587-L668](file:///Users/bytedance/AD-Creativity/backend/app/repositories/memory.py#L587-L668)）；Playwright `detach_merge` 含 409 冲突提示，三视图口 PASS |
| 28 | 音频模态节点隐藏标题、播放器/进度条可用、4px 阈值与 nodrag 有效 | PASS（模拟边界） | 4px 常量 [aigc-node-gesture.ts#L11](file:///Users/bytedance/AD-Creativity/frontend/components/workspace/aigc/aigc-node-gesture.ts#L11) 且 nodeDragThreshold/nodeClickDistance 均采用；播放器 `nodrag nowheel`（aigc-audio-player.tsx L66-L70）；模型节点保留标题、模态节点无标题行由 Playwright `materialize_play` 断言；`gestures` 三视图口 PASS（含真实原生播放点击与下载字节校验） |
| 29 | viewer 可查看授权结果，前后端禁止未授权编辑/上传/运行 | PASS | 后端所有 AIGC 路由挂 `require_business_access`，非 GET 仅 ADMIN/CREATOR（[dependencies.py#L104-L115](file:///Users/bytedance/AD-Creativity/backend/app/api/dependencies.py#L104-L115)，路由挂载 [aigc_routes.py#L84](file:///Users/bytedance/AD-Creativity/backend/app/api/aigc_routes.py#L84)）；真实只读复验 viewer 播放/下载/筛选 200、编辑/删除/上传/运行 403（readonly-report.json）；前端 `canWrite` 门控拖拽/连线/面板/执行，Playwright `viewer_readonly` 三视图口 PASS |

### 四、验证证据（checklist #30–#36）

| # | 验收点（摘要） | 评级 | 独立复核证据与模拟边界 |
| --- | --- | --- | --- |
| 30 | 相关后端 pytest 与前端定向测试通过 | PASS | 评审代理亲跑后端 5 个音频测试文件 178 passed；前端音频/播放器/下载/run-scope/物化/节点共 149 项亲跑通过；独立全后端 3288 passed/1 付费 skip（`/tmp/audio-independent-pytest-isolated.log`，skip 为既有付费视频 smoke，与本特性无关）；前端 19 文件 366 项通过（`/tmp/aigc-audio-frontend-directed-tests-final.log`） |
| 31 | TS/ESLint/构建、Ruff 致命检查、编译、git diff --check 通过 | PASS（含 INFO 项） | 评审代理亲跑 typecheck exit 0、lint `--max-warnings=0` exit 0、py_compile OK、致命 Ruff exit 0、diff --check clean；构建成功见 `/tmp/aigc-audio-frontend-build-final.log`。注意：Ruff 默认规则全集在历史文件上存在既有风格基线（见 Findings F3），非本次门禁 |
| 32 | 三视口 Playwright 覆盖创建/素材/引用/参数/状态/播放/下载/重开且无水平溢出 | PASS（模拟边界） | 1440×900、834×1112、390×844 各 5 个 JSON 套件；core 8 案例全视口 PASS；layout 实测 docScrollWidth=innerWidth（390/834/1440 各视口 JSON）；79 张真实截图；供应商全部由 fixture mock，offline-guard 证明 0 真实供应商请求 |
| 33 | Playwright 覆盖取消/失败/只读/历史隔离并注明模拟 | PASS（含 1 个 harness 缺陷，非产品问题） | `run_states`/`history`/`viewer_readonly` 全视口 PASS；唯一 FAIL 项 `run_status_labels` 经独立归因确认为 harness mock 违反后端枚举契约（详见 Findings F2），不是产品缺陷；模拟边界已在 harness REPORT 与 offline-guard.json 明确标注 |
| 34 | 真实短文本生成可解码/播放/下载/持久化，脱敏响应契约证据 | **BLOCKED（外部授权）** | 首次真实请求 HTTP 200 且返回可用 Base64（duration/original_duration=3.0），持久化阶段 `audio_persist_failed`；三次付费额度已用尽、原始响应未保留，无法在不新增授权下复验。只读核查显示 SQLite 完整回滚、TOS 无孤儿、同路径后续持久化成功，高置信度为 TOS 瞬时故障而非确定性产品缺陷，但根因未被唯一证明。属外部授权阻塞，记 blocked 不记 fail |
| 35 | 真实音频参考与图片参考各一次短样本联调 | **部分 PASS / BLOCKED（外部授权）** | 音频参考：真实 provider→TOS→SQL→FFmpeg 解码→播放/下载/Range/只读权限完整闭环 PASS（report.json）；图片参考：300 秒 `generation_timeout`，供应商结果与计费状态未知，需追加授权并先确认账号图片能力与超时策略。单次音频成功不 extrapolate 为质量全面验收 |
| 36 | 现有图片/视频生成及上传音频定向回归通过 | PASS（保留偶发记录） | 独立全后端 3288 项通过涵盖既有图像/视频/媒体上传；第二轮全测曾出现 1 个旧图生图用例等待终态超时，169 项定向复验与无联调并行全测均通过，证据不足以归因音频变更；前端 3 个旧图片测试失败为 HEAD 既有漂移（见 Findings F4），与音频变更文件无交集 |

## Findings

### F1（低危，工程卫生，已修复）：临时构建目录路径残留在前端配置文件

- 修复状态：Master 已按评审建议将 `frontend/next-env.d.ts` 与 `frontend/tsconfig.json` 恢复到 HEAD，`git diff --check` 通过；当前工作区不再包含 `/tmp/audio-samplerate-build` 残留。
- 原始问题：
  - [next-env.d.ts#L4-L5](file:///Users/bytedance/AD-Creativity/frontend/next-env.d.ts#L4-L5)：`import ".//tmp/audio-samplerate-build/types/routes.d.ts"` 与 `root-params.d.ts`
  - [tsconfig.json#L53-L54](file:///Users/bytedance/AD-Creativity/frontend/tsconfig.json#L53-L54)：exclude 增加 `/tmp/audio-samplerate-build/types/**/*.ts`、`/tmp/audio-samplerate-build/dev/types/**/*.ts`
- 复现：`git diff -- frontend/next-env.d.ts frontend/tsconfig.json`；`ls /tmp/audio-samplerate-build` 确认该目录已不存在
- 影响：采样率修复验证使用 `NEXT_DIST_DIR=/tmp/audio-samplerate-build` 构建后，Next 自动改写的路径未回滚（前端报告称已清理 `.next-audio-build` 路径，但遗漏了后续这次构建的路径）。当前本机 `tsc --noEmit` 仍 exit 0（评审代理亲测），tsconfig 的 exclude 通配无匹配亦无害；但携带机器特定 tmp 路径提交会污染仓库，且在其他机器/CI 上 next-env.d.ts 的三斜线引用可能触发类型解析错误。Next 下次 dev/build 会自动再生成该文件，属可自愈卫生问题
- 严重级别：Low
- 建议修复：提交前执行 `git checkout -- frontend/next-env.d.ts frontend/tsconfig.json` 恢复 HEAD 版本（评审代理受只读约束未代执行），并将「隔离构建后回滚 Next 自动改写文件」纳入交付自检

### F2（低危，健壮性建议，非当前可触达缺陷）：运行级状态标签对未知状态无兜底

- 文件/行号：[aigc-editor.tsx#L4362-L4370](file:///Users/bytedance/AD-Creativity/frontend/components/workspace/aigc/aigc-editor.tsx#L4362-L4370) `runStatusLabel` 字典仅含后端 `AigcPipelineRunStatus` 五个枚举（queued/running/succeeded/failed/canceled），未知值返回 `undefined`，下拉选项会出现空标签
- 独立归因：Playwright `run_status_labels` FAIL 不是产品缺陷——后端运行级枚举本就没有 `timed_out`（[aigc.py#L182-L187](file:///Users/bytedance/AD-Creativity/backend/app/schemas/aigc.py#L182-L187)，`timed_out` 仅存在于节点/任务枚举 L197/L208，评审代理全仓 grep 确认无任何运行级 TIMED_OUT 写入路径）。browser-final fixture 注入了后端不可能产生的 run.status=timed_out 才导致空标签；后续 mobile-final fixture 已按真实契约修正为 run=failed + node=timed_out（fixture.py L411-L415 注释明确说明），节点级「超时」标签（nodeStatusLabel L4378-L4391）在 aria 快照中正确渲染。修正后的 mock 下该案例断言仍失败，是因为断言仍要求出现不存在的运行级「超时」「已完成」标签，属测试断言过期
- 严重级别：Low（当前后端契约下不可达）
- 建议修复：无需为本特性阻断；可顺手给 `runStatusLabel` 增加未知状态兜底（如「未知状态」），并修正 harness 断言为后端真实五枚举 + 节点级 timed_out 校验

### F3（INFO，既有基线）：Ruff 默认规则全集存在历史风格违规

- 证据：对 4 个历史修改文件跑默认规则集存在 I001/UP037/BLE001/S110 等违规，但 HEAD 版本同样存在同类同量级违规（对比 aigc.py HEAD 552 行输出 vs 当前 599 行，增量仅个位数同类项）；新增文件 [volc_audio.py](file:///Users/bytedance/AD-Creativity/backend/app/services/volc_audio.py) 与 4 个新测试文件默认规则集全清；规格约定的致命门禁 `E9,F63,F7,F82` 全仓通过
- 严重级别：Info（无新增致命问题，沿用项目既有门禁口径）
- 建议：后续单独立项治理风格基线，本特性不承担整改

### F4（INFO，既有测试债）：3 个旧图片编辑器测试在 HEAD 已失败

- 证据：`tests/aigc-editor.test.tsx` 两条 Task7 用例沿用旧 fireEvent.change 写法、一条拆图用例仍期望 5.0 Pro，而 HEAD 常量 `SEEDREAM_LAYER_DECOMPOSITION_DEFAULT_MODEL` 已是 5.5（[seedream-models.ts#L48](file:///Users/bytedance/AD-Creativity/frontend/lib/aigc/seedream-models.ts#L48)）；该测试文件与 image-reference-mentions.ts 均不在本次音频变更文件列表内，评审代理亲跑复现失败
- 严重级别：Info（与音频特性无因果）
- 建议：另行更新过时断言，不应计入本特性验收

## Evidence

### 后端（评审代理已独立复跑关键项）

- 适配器：[volc_audio.py](file:///Users/bytedance/AD-Creativity/backend/app/services/volc_audio.py)（单 POST、无重试、超时 300s、缺 code 成功、8 位错误码、Base64/大小校验、ffprobe、TLS 脱敏）
- 执行/资产：[aigc_gateway.py#L821-L928](file:///Users/bytedance/AD-Creativity/backend/app/services/aigc_gateway.py#L821-L928)、[assets.py#L1215-L1346](file:///Users/bytedance/AD-Creativity/backend/app/services/assets.py#L1215-L1346)
- DAG/Hash/物化/模板：[aigc_dag.py](file:///Users/bytedance/AD-Creativity/backend/app/services/aigc_dag.py)、[aigc_executor.py](file:///Users/bytedance/AD-Creativity/backend/app/services/aigc_executor.py)、[aigc_model_output.py](file:///Users/bytedance/AD-Creativity/backend/app/repositories/aigc_model_output.py)、[aigc_pipeline.py#L137-L247](file:///Users/bytedance/AD-Creativity/backend/app/services/aigc_pipeline.py#L137-L247)
- 无迁移证据：VARCHAR(16)/VARCHAR(32) 非原生枚举无约束，`test_existing_varchar_columns_do_not_require_enum_migration` PASS
- 报告：`/tmp/audio-independent-acceptance.md`、`/tmp/audio-independent-live/report.json`（脱敏）、`readonly-report.json`、`/tmp/audio-backend-remediation/`（pytest 165/109/20/294 passed、Ruff、TOS 只读核查）、`/tmp/audio-independent-pytest-isolated.log`（3288 passed）、`/tmp/audio-independent-checkpoint.json`（560 文件 0 密钥匹配）

### 前端（评审代理已独立复跑 typecheck/lint/149+ 项定向测试）

- 浮层与交互：[aigc-audio-generation-config.tsx](file:///Users/bytedance/AD-Creativity/frontend/components/workspace/aigc/aigc-audio-generation-config.tsx)、[aigc-model-config-floating.tsx](file:///Users/bytedance/AD-Creativity/frontend/components/workspace/aigc/aigc-model-config-floating.tsx)
- 采样率保留修复：[audio-generation.ts#L22-L31](file:///Users/bytedance/AD-Creativity/frontend/lib/aigc/audio-generation.ts#L22-L31)，Vitest 21 项 UI 用例与 Playwright `legal_rate_retained_as_spec=true` 双重证实
- 报告/日志：`/tmp/aigc-audio-frontend-report.md`、`aigc-audio-frontend-directed-tests-final.log`（19 文件 366）、`typecheck/lint/build/diff-check-final.log`

### Playwright（全 mock，离线 fail-closed）

- `/tmp/aigc-audio-browser-final/`：三视图口 × 5 套件 JSON + 79 张截图 + `offline-guard.json`（real_provider_requests=0）
- 除 `run_status_labels`（harness 缺陷，见 F2）外全部 PASS；390 视口在最终轮次 gestures/downstream/history 均 PASS 且无水平溢出，早期 `/tmp/aigc-audio-mobile-final/` 的 history 超时为 harness 浮层时序问题（最终轮已恢复），非产品缺陷

## R1 历史阻塞项（R2 已关闭）

| 项 | 阻塞性质 | 现有证据 | 解封条件（不得自动重试、不得删 paid-attempts.lock） |
| --- | --- | --- | --- |
| #34 真实纯文本持久化闭环 | 外部付费授权阻塞（非产品 fail） | HTTP 200 + 可用 Base64 已证实；失败仅在 persist 阶段；回滚/无孤儿/同路径后续成功；高置信度 TOS 瞬时故障 | 用户明确授权新的收费请求后补跑一次短文本，复验解码→TOS→SQL→播放/下载，并在 TLS 仅采集 error_type/阶段/关联 ID |
| #35 图片参考真实联调 | 外部付费授权 + 供应商能力待确认 | 音频参考完整闭环已过；图片样本 300s 超时、结果未知未重试 | 先确认账号图片参考能力与超时策略，再授权补跑；结果仍超时则作为供应商能力边界记录 |
| 补充边界 | 模拟边界（非阻塞） | 浏览器播放为 mock 媒体 + 原生控件真实点击；未等待供应商 URL 2 小时过期；未做生产 MySQL 与真实后台 Runtime 端到端；TLS 未做 SearchLogs 远端回读；真实 OS 输入法未覆盖 | 运维侧上线后在生产环境补充观测，不影响当前代码验收 |

## Recommended Issues

1. **（已完成）** 回滚 [next-env.d.ts](file:///Users/bytedance/AD-Creativity/frontend/next-env.d.ts) 与 [tsconfig.json](file:///Users/bytedance/AD-Creativity/frontend/tsconfig.json) 中的 `/tmp/audio-samplerate-build` 残留（F1，Low）
2. **（可选）** `runStatusLabel` 增加未知状态兜底，并修正 browser harness 的 run 状态断言为后端真实枚举（F2，Low；当前后端契约下不可达）
3. **（后续独立任务）** 更新 3 个 HEAD 已漂移的旧图片编辑器测试（F4，Info）；规划 Ruff 风格基线治理（F3，Info）
4. **（R2 已完成）** 新授权下完成两次付费复验，checklist #34/#35 已通过，最新总体结论为 **Pass**。

## R1 历史结论（已由 R2 Pass 取代）

音频生成节点的节点契约、独立 VolcAudioClient 适配器、generated_audio 持久化、DAG/Hash/物化、模板与权限、浮层交互、采样率保留、密钥与 TLS 脱敏均有源码与自动化证据支撑，评审代理独立复跑的后端 178 项、前端 149 项定向测试及 typecheck/lint/致命 Ruff/编译/diff 检查全部通过；Playwright 唯一 FAIL 经独立归因确认为 harness mock 契约错误而非产品缺陷。未发现阻断级产品问题。因真实纯文本持久化复验与图片参考联调受外部付费授权阻塞（checklist #34、#35），总体结论为 **Blocked（非 Fail）**；授权解封并完成复验后可转 Pass。
