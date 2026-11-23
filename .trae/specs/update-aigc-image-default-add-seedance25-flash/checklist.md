# 验收清单

- [x] 所有图片节点新增入口默认 5.5、文生图、基础生图、2K、PNG，原默认画幅保持。
- [x] 旧节点/模板的已存模型和缺模型历史语义保持，历史任务不改写。
- [x] 图片编辑和拆分回退到支持该操作的 5.0 Pro，显示说明并保留提示词与连线。
- [x] 视频列表包含 `doubao-seedance-2-5-flash-261115`，视频默认模型仍为标准 2.5。
- [x] Flash 前后端能力一致：图片/视频/音频 10/5/5，合计 20；端口、DAG 和 Provider 使用同一语义。
- [x] Flash 输出分辨率只有 480p/720p，非法 1080p/4k 后端拒绝；UI 切换恢复 720p且显示说明。
- [x] Flash 输出时长支持 4–30/-1；合法 30 秒和自动时长不会在模型切换中丢失。
- [x] Flash 支持纯音频参考及合法 16–30 秒输入，不继承 2.0 限制。
- [x] 编辑视频输入每个 4–30 秒、非编辑每个 2–30 秒；视频与音频分别合计最多 30 秒。
- [x] Flash 的输出分辨率限制不错误限制合法的高分辨率参考素材。
- [x] 超限连线保留并可定位提示，不静默截断素材、换模型或自动运行。
- [x] 首帧/首尾帧、全模态、编辑/延长、声音与尾帧能力沿用当前链路，不发送 Flash 不支持的样片参数。
- [x] SDK 捕获验证精确模型、输出参数及参考素材角色/顺序，真实与 Mock Provider 元数据一致。
- [x] 创建、自动/手动重试使用冻结模型与参数；模式/模型仅使相关节点及下游缓存失效。
- [x] 旧画布、模板、保存恢复、分支隔离及共享工具调用无相关回归，无数据库或全局缓存版本升级。
- [x] JSON/TLS 使用安全字段，不在本地输出凭据、提示词、签名 URL 或模型原文。
- [x] 相关 pytest、Vitest、TypeScript、ESLint、致命 Ruff、编译、构建与差异检查通过。
- [x] Playwright 三档视口验证新默认、Flash 能力、连线与保存恢复，关键控件可达且无页面横向溢出。
- [x] 验收说明区分离线请求/像素与真实调用；真实模型未获授权或未开通时明确说明，不声称真实质量已验证。

全部实施与离线验收完成（2026-11-19）。

证据对应：

- 图片新建/兼容/回退：`frontend/tests/aigc-image-defaults.test.ts`、图片契约与 UI 回归；新建入口及显示说明同时经浏览器验证。
- 能力一致性与模型参数：`frontend/tests/seedance-capabilities.test.ts`、`backend/tests/test_seedance_capabilities.py`；Flash UI 与连线保护：`frontend/tests/aigc-seedance-flash-ui.test.tsx`。
- 输入、DAG、Gateway、SDK 与安全日志：`backend/tests/test_seedance_flash_gateway.py`、`backend/tests/test_seedance_flash_provider.py`；冻结、重试、缓存与分支：`backend/tests/test_seedance_flash_executor.py`。
- 最终后端 2911 项通过、1 项真实调用授权测试跳过；前端 1326 项通过。TypeScript、严格 ESLint、致命 Ruff、编译、隔离构建及差异检查通过。
- 浏览器报告：`/tmp/aigc-default-flash/report.json`；1440x900、834x1112、390x844 六个场景 PASS，每档九项检查，21 张截图，零生成请求、零转发后端 API 请求、零运行时错误。
- SDK 使用真实客户端配合受控 transport；浏览器保存恢复使用受控 API。两者均为离线验收，不证明真实模型质量或账号模型可用性。本轮未获真实生成授权，因此未进行付费调用；该条件验收项因已明确记录边界而完成。
