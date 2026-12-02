# Seed3D 3.0 验证记录

本次按[更正后的飞书参数说明](https://bytedance.larkoffice.com/wiki/I2TGwtVv4iILRPkq0XBcS0Mgnue)实现。下表为开发阶段的本地验证：生成请求由测试替身拦截。受控方舟调用单列在文末。

| 验证范围 | 结果 | 本机证据 |
| --- | --- | --- |
| 配置、模拟生成、下载、刷新、历史、跨页选图 | 桌面 1440×900、平板 834×1112、手机 390×844 均通过。历史中可切换 GLB 与最新结果；跨页选中的参考图顺序一致，超限仍可保存草稿。 | `/tmp/seed3d-verified-workflow/report.json` |
| 二十个已带封面节点、视口外模型、只读、STL 与错误场景 | 三视口均通过。每档 20 个节点首次只发 1 次元数据请求、0 次资产详情和 GLB 请求、0 个 WebGL 上下文。视口外缺封面模型未下载；只读用户可预览下载。 | `/tmp/seed3d-qa-2026-12-02T10-38-58-928Z/report.json` 中对应通过的场景 |
| 自动封面、WebGL 不可用回退 | 三视口复验通过。封面请求串行，峰值 1 个上下文；无 WebGL 时保留下载和预览重试。 | `/tmp/seed3d-resumed-auto/report.json`、`/tmp/seed3d-resumed-no-webgl/report.json` |
| GLB 交互与资源释放 | 三视口通过像素、旋转、缩放、平移、重置和各 10 次开关检查；关闭后活动上下文均为 0，峰值 1。独立查看器另覆盖触控手势、Escape 焦点恢复、纹理与缓冲释放。 | `/tmp/seed3d-resumed-viewer/report.json`、`/tmp/model3d-viewer-evidence/results.json` |
| 画布操作 | 三视口均验证小于 4px 的移位不拖节点，正常拖动后不误触预览，右键菜单可添加生成节点。 | `/tmp/seed3d-canvas-actions{,-tablet,-phone}/report.json` |
| 后端封面持久化、鉴权与迁移 | 64 项通过，含两个存储服务竞争提交同一封面、回滚、内存和 SQL 仓储、真实本地会话鉴权。SQL 测试使用 SQLite，未连接线上 MySQL。 | `/tmp/seed3d-resumed-backend-focused.log` |
| 后端全量回归 | 3,518 项通过，1 项跳过；Ruff 致命错误检查、编译和 `git diff --check` 均通过。 | `/tmp/seed3d-final-backend.log` |
| 前端回归 | 49 项 3D 用例通过；类型检查、Lint、生产构建均通过。完整测试 1,652 项通过，4 项 Seedream 用例失败已在未改动的 `9aeb1d704ce5225f1638606013d6c92ea9bcf863` 上同样复现：2 项测试还用 `change` 事件编辑 contenteditable，2 项期望旧版默认模型。 | `/tmp/seed3d-final-frontend-suite.log`、`/tmp/seed3d-baseline-tests.log` |

首次打开交互预览到出现模型像素，12 次新页面采样的 P75 为 **1.35 秒**。夹具为 6,416 字节、24 顶点、12 三角面、内嵌 64×32 PNG 的 GLB；环境为 macOS arm64、Chromium 151、ANGLE SwiftShader，包含浏览器像素采样开销。该指标不代表真实方舟生成时延，也不代表 8K 或高面数模型的预览表现。

## 受控方舟联调（2026-12-02，北京时间）

用户已授权使用上传的两张木桌图发起付费测试，并复用项目服务端 Ark API Key。通过真实 Pipeline → Run → Task 路径提交；数据库仅使用独立 SQLite，真实 TOS 对象使用独立测试前缀。每组仅一次创建；状态轮询使用 GET，无自动付费重试。

两张 1536×1536 PNG 的 TOS 签名读取均返回与原图一致的内容，匿名读取均返回 403。图像顺序为侧视图（`front_view`）在前、俯视图（`top_view`）在后。两张图用于验证多图协议，不用于评定同一实物的重建精度。

| 样本 | 请求 | 真实结果 |
| --- | --- | --- |
| 单图 GLB | `medium`、`4k`、`texture=true` | 通过创建、轮询、TOS 保存/读回、SQLite 重开和产物节点物化；262.7 秒到任务成功，方舟回传 42,000 tokens（几何 18,000、纹理 24,000）。GLB 26,293,636 字节，501,248 个三角面、两张内嵌 4096×4096 PNG，无必需扩展；原始 ZIP 21,224,924 字节。 |
| 双图 GLB | `high`、`8k`、`texture=true` | 通过创建、轮询、TOS 保存/读回、SQLite 重开和产物节点物化；492.1 秒到任务成功，方舟回传 70,000 tokens（几何 34,000、纹理 36,000）。GLB 74,347,664 字节，1,510,028 个三角面、两张内嵌 8192×8192 PNG，无必需扩展；原始 ZIP 59,136,988 字节。 |
| 单图 OBJ | `medium`、`4k`、`texture=true` | 方舟生成成功，回传 42,000 tokens（几何 18,000、纹理 24,000）；应用首次保存失败，随后修复识别并用同一 ZIP 成功重走保存和下载。ZIP 28,909,394 字节，含 OBJ、MTL 和三张 4096×4096 PNG，材质引用均可解析，CRC 和 SHA-256 通过。|

三组共提交 **3 次**创建，无自动付费重试，方舟回传用量合计 **154,000 tokens**；未查财务账单。OBJ 的本地任务曾在提交前停于队列，经确认无供应商任务 ID、未发请求，恢复同一待提交任务后才完成其唯一创建。两张临时参考图均已从 TOS 删除。

OBJ 首次在格式识别阶段报 `format_mismatch`：供应商 ZIP 内的 `model.obj` 为 50,125,185 字节，第一行面定义位于第 19,574,494 字节，超出原识别的 1 MiB 前缀。已修复为在既有文件大小上限内逐行识别晚出现的面定义，保持 ZIP 安全检查不变。修复后使用已下载的原始 ZIP，在另一隔离 SQLite 上调用实际资产持久化服务；TOS 读回及登录下载的 SHA-256 一致，匿名下载返回 401。原始 Pipeline Run 保留失败记录，补验没有再调用方舟生成；OBJ 按设计只下载。

修复后后端全量回归 3,520 项通过、1 项跳过；包含新增的晚出现面定义与长注释误判回归用例。Ruff 致命错误检查、编译与 `git diff --check` 通过。[完整回归日志](../../artifacts/seed3d-live-20261202/backend-post-obj.log)。

两组 GLB 的产品下载接口在隔离应用内验证：登录后 GLB 与原始 ZIP 均为 HTTP 200、文件扩展名正确、SHA-256 匹配、私有缓存；匿名请求均为 HTTP 401。接口验证未启动应用后台工作进程。

两份真实 GLB 都在画布查看器中通过桌面 1440×900、平板 834×1112 和手机 390×844 三档视口的木纹像素渲染、拖动旋转、下载字节一致性和 WebGL 释放验证。浏览器使用本地受控接口服务真实文件；这些视口在同一台 macOS/Chromium SwiftShader 上运行，不代表三台真实设备。示例模型出现了多于参考图的桌腿，本次仅验证生成链路和查看能力，未对重建准确性作通过判定。

上述三个视口各测一次，从打开查看器到首批非均匀模型像素：4K 分别为 5.94、2.13、2.07 秒；8K 分别为 7.68、4.32、4.31 秒。包含本地受控接口和像素采样开销，不能用于估计线上 P75。

通过 [TLS SearchLogs](https://www.volcengine.com/docs/6470/112195) 查询三组任务，分别有 36、82、41 条事件同时匹配本地和供应商任务 ID，均包括两条 `model3d.persistence` 事件；OBJ 日志确认首次失败码为 `format_mismatch`。证据只保留计数和脱敏的结构化状态。

真实模型范围限于单图 4K GLB、双图 8K GLB 和单图 4K OBJ，以及 `medium/high`。其他格式与 `low/xhigh/ultra` 仍以契约及模拟测试为限。本次未访问生产数据库，也未部署。

证据：[方舟和存储报告](../../artifacts/seed3d-live-20261202/report.json)、[GLB 下载验证](../../artifacts/seed3d-live-20261202/downloads.json)、[4K 浏览器报告](../../artifacts/seed3d-live-20261202/single-4k-browser.json)、[4K 预览图](../../artifacts/seed3d-live-20261202/single-4k-preview.png)、[8K 浏览器报告](../../artifacts/seed3d-live-20261202/multi-8k-browser.json)、[8K 预览图](../../artifacts/seed3d-live-20261202/multi-8k-preview.png)、[OBJ 诊断](../../artifacts/seed3d-live-20261202/obj-diagnostic.json)、[OBJ 补验](../../artifacts/seed3d-live-20261202/obj-recovery.json)、[TLS 检索汇总](../../artifacts/seed3d-live-20261202/tls-verification.json)。
