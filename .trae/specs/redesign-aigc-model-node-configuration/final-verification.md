# 模型节点交互改版最终验收

日期：2026-11-23（北京时间）。实现及验收完成，未提交 Git、未部署生产。

## 实现结果

- 六类模型及历史文生图节点单击打开配置浮层，支持适用的提示词、素材和参数；点击外部关闭，配置继续自动保存。
- 桌面配置跟随节点，手机使用底部浮层；手机底部通过 CSS 固定留出 12px，避免内容高度取整和切换视口造成溢出。
- 模型可直接使用本地输入，按端口采用有效连线优先、本地输入回退；执行前保存最新草稿。
- 成功或缓存复用自动在模型右侧承接文本、图片、视频或字幕节点并连线；重跑复用同一受管节点，保留其他下游。
- LLM、字幕纳入统一结果刷新。合并服务端新增输出时，先安装合并后的编辑状态，再发布已保存 revision，保护未保存编辑及输出节点。
- 字幕支持可读预览、原始 SRT 下载及多轨剪辑字幕端口。图片保持原始比例，视频保留原生播放器控件。
- 移除遗留 localhost 调试请求，模型原文与 TLS 日志约束保持不变。

## 工程验证

| 检查 | 结果 | 完整证据 |
| --- | --- | --- |
| 前端全量 Vitest | 97 个文件、1452 项通过（同步修复后） | `/tmp/model-node-final-sync-vitest.log` |
| 手机定位修复后的浮层回归 | 10 项通过，包含跨断点底部锚定 | `/tmp/model-node-resume-floating-tests.log` |
| 最终 TypeScript | 通过 | `/tmp/model-node-completed-typecheck.log` |
| 最终全量 ESLint | 通过，无警告 | `/tmp/model-node-completed-eslint.log` |
| 最终 production build | Webpack 生产构建、类型检查及页面生成通过 | `/tmp/model-node-resume-build-final.log` |
| 后端最终相关回归 | 1358 项通过，3 个已有 Starlette 弃用警告 | `/tmp/model-node-resume-backend-final.log` |
| 后端事务／缓存定向回归 | 357 项通过 | `/tmp/model-node-resume-backend-focused.log` |
| Ruff 致命检查、编译 | 通过 | `/tmp/model-node-resume-ruff.log`、`/tmp/model-node-resume-compile.log` |
| 严格 revision／网络 Guard 自测 | 通过；冲突返回 409 且不修改受管输出 | `/tmp/model-node-completed-guard.log` |
| 最终 diff check | 通过 | `/tmp/model-node-completed-diff.log` |

计数存在重叠，不相加。全量前端测试后只新增手机锚定修复，并通过受影响浮层回归、最终类型检查、lint 和生产构建。

生产构建输出位于 `/tmp/model-node-build-root/output`，使用父目录的依赖符号链接解析外部生成类型。Turbopack 不允许输出路径离开项目，初次外部构建失败；外部 Webpack 构建最初也因生成类型无法找到依赖失败。解决临时输出目录的依赖解析后，最终构建完整通过，未关闭类型检查。构建自动修改的 `tsconfig.json` 和 `next-env.d.ts` 已恢复原内容。

## 浏览器验收

真实编辑器 UI 使用受控 Mock API；视口为 `1440x900`、`834x1112`、`390x844`。

- 最终主验收：**39 个场景、276 个检查全部通过**。覆盖七种直接模型节点（包含历史文生图）、连线输入、已有下游、生成、即时展示、重跑、刷新恢复、素材上传、权限及浮层交互。
- 最终报告：`/tmp/model-node-browser/completed/report.json`，日志：`/tmp/model-node-browser-completed.log`。
- 该结果为可追溯的失败项重试汇总，不是一次从头运行的结果。38 个已通过场景保留 `carriedFrom` 指向原报告，其余场景重新执行。实现代码在这些报告之间相同；后续仅修正脚本的无效可选值比较、播放器缩放坐标、节点选择／焦点与等待画布稳定等验收方式。
- 原始失败日志、截图及 trace 保留在 `/tmp/model-node-browser/final`；后续完整运行和重试证据依次位于 `resume-full`、`resume-retry`、`resume-final`、`completed`，未覆盖原始失败证据。
- 完整运行中的一次代理 `ECONNRESET` 已在重新执行同一生图链路后消失；没有过滤错误或放行未知流量。所有通过场景的控制台、页面异常、未知 API 和代理错误检查均通过。

补充验收使用真实 UI 操作和有效的本地视频字节：

| 范围 | 三种视口结果 | 证据 |
| --- | --- | --- |
| 原生视频播放、时间推进、暂停、控件命中与 contain | 通过 | `resume-interactions` 各 `video` 报告 |
| 3px 点击、超过 4px 拖拽、添加不自动打开配置 | 通过 | `resume-interactions` 各 `drag` 报告；主验收也通过 |
| 自身点击、切换模型、原生 Select、素材 Dialog、详情入口 | 通过 | `resume-interactions` 各 `ownership` 报告 |
| 底部边距、缩放、平移、边缘避让、离屏关闭、跨断点恢复 | 通过 | 桌面／平板：`resume-interactions`；手机：`resume-mobile-geometry` |
| 字幕预览、精确原始 SRT 字节、真实拖线至多轨字幕端口 | 通过 | `resume-interactions` 各 `routes-subtitle` 报告 |
| 图片等比展示、放大、精确字节下载 | 通过 | 主验收与 `resume-interactions` 各 `image` 报告 |

上述补充目录均位于 `/tmp/model-node-browser/`。`resume-interactions/report.json` 中保留一次手机断点检查的脚本目标被工具栏遮挡失败；改为先将实际节点平移至可达位置后，`resume-mobile-geometry/report.json` 的全部六项通过。未将原失败报告改写为通过。

## 证据边界

- API、浏览器运行和素材均为 Mock；未调用计费 Provider，不证明真实生成或字幕识别质量。
- `MySQLRepository` 的持久化、并发与回滚测试运行于 SQLite。测试 fixture 对显式事务使用 `BEGIN IMMEDIATE`，只读事务使用 `BEGIN`，避免丢失更新并允许嵌套读取。真实 MySQL 行锁、隔离、死锁和生产连接未实测。
- 当前模型表单没有独立 Popover 触发入口。真实浏览器覆盖了 Select、素材 Dialog 和提示词编辑 Dialog；通用 React Portal 的归属与 Escape 行为由组件测试覆盖，不声称真实 Popover 菜单已验收。
- 生产环境未渲染受控编辑器；本地生产 URL 返回 HTTP 200 的登录壳，响应包含 Next 的 404 fallback。不能据此声称 HTTP 状态 404 验证通过，主报告保留该专项 `NOT_RUN`。不影响已批准的画布交互验收。
- 保留用户已有修改；仅恢复构建过程生成的配置变化。未提交、未部署或发送对外消息。

## 复验入口

在仓库根目录使用 `PYTHONPATH=.` 与 `.venv/bin/python` 运行上述后端测试；前端使用 `/opt/homebrew/opt/node@22/bin` 的 Node 22。

```bash
# frontend 目录，已启动 HTTPS 开发服务
PLAYWRIGHT_ARTIFACTS_PATH=/tmp/model-node-browser-new \
  node scripts/verify-aigc-model-configuration.mjs --run --implementation-ready
PLAYWRIGHT_ARTIFACTS_PATH=/tmp/model-node-interactions-new \
  node scripts/verify-aigc-model-config-interactions.mjs
```

两个脚本均使用受控网络 Guard，避免调用真实业务 API。主脚本的 `--retry-from=<report.json>` 保留已通过场景的原始证据，只重新执行失败场景。
