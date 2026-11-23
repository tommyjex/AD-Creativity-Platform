# 底部脚注右对齐 Implementation Plan

> 当前会话内联执行；用户已批准规格及继续实施。保留现有工作，不创建提交。

**Goal:** 底部脚注自动右对齐，右侧留白 1%。

**Architecture:** 普通文字及混合字体共享对齐解析，保留人工覆盖；水平安全区域左侧 4%、右侧 1%，保留邻居约束。以新包和排版版本让平台新排版生效。

**Tech Stack:** Python、Pillow、pytest、MediaKit 文字契约、固定版本 wheel。

## 1. 回归与共享实现

- [x] 在 `standalone/video-subtitle-grounding/tests/test_footnote_readability.py` 添加自动/人工对齐、不同画面宽度、PNG 实际字形右边界、混合字体及 Text 回退检查；将安全区域断言更新为 1920px 下的 `[77, 1900]`、宽 1823px。
- [x] 运行 `PYTHONPATH=standalone/video-subtitle-grounding/src .venv/bin/python -m pytest -q standalone/video-subtitle-grounding/tests/test_footnote_readability.py`，确认新行为测试失败。
- [x] 在 `layout.py` 引入右侧 `0.01` 边距和共享 `_resolve_alignment(segment, style, box, height, warnings)`；底部脚注自动 `right`、有效人工设置优先，其余沿用现有规则。`product_layout.py` 复用解析函数。
- [x] 重跑脚注和共享包测试，覆盖完整单行、14px 下限与邻居避让。

## 2. 发布及平台生效

- [x] 包版本更新为 0.3.11，布局版本为 `single-line-footnote14-right1-v10`；更新 README、平台版本断言、`requirements.txt` 和发布验证脚本。
- [x] 从 `/tmp` 干净源码快照构建 sdist，再从 sdist 构建 wheel，发布至 `vendor/` 和 `exports/`，保留旧产物，安装本地 `.venv`。
- [x] 执行发布一致性检查与平台字幕回归；验证 PNG 失败时的 Text 回退仍右对齐。
- [x] Ruff 致命检查、编译和两个仓库的 `git diff --check` 通过。

## 3. 本地结果验证

- [x] 真实字体生成可审阅的底部脚注右对齐 PNG，核对画面宽度 99% 右边界和文字完整性。
- [x] 检查本地后端状态，仅在无活动任务且启动方式确定时重载并确认 health。
- [x] 汇报版本、测试结果、重新压制的适用范围和供应商真实成片未验收的边界。

## 已验证结果

- 共享包全量 1007 项通过，其中脚注实际字体覆盖 105 项，包含 PNG 物化失败后的原生 Text 右对齐。
- 平台字幕提取、翻译、排版、压制与 MediaKit 回归 646 项通过。
- 本地安装及隔离安装各通过 529 项实际字体策略检查；源码、wheel、sdist、源码导出及安装包的 23 个 Python 模块一致。
- 从干净源码快照先构建 sdist，再由 sdist 构建 wheel；相对 0.3.10 仅版本、普通排版及混合字体排版三个模块变化；保留 39 个既有包产物。
- 实际工作区 39 条有效字幕只读重放，5 条脚注均右对齐、文字与时间完整。三条 237 字符脚注为 15px，36 字符与 142 字符脚注为 24px；右边界均为 x=1900。
- 本地实际字体对比图：`exports/subtitle-footnote-right-align-comparison.png`。居中行是人工居中对照，右对齐行是新自动规则，均按同一版本度量。
- 前端两处文案同步修改：自动选项为“自动 · 按字幕位置”；无效对齐不再提示必定居中。120 项相关 Vitest、TypeScript 和改动文件 ESLint 通过。
- Playwright 桌面 1440×900、平板 834×1112、手机 390×844，各 creator/viewer 共 6 场景通过，核对自动对齐选项、原生视频控件、无横向溢出、只读及忙碌保护。业务 API 使用离线 fixture。
- Ruff 致命检查、编译及两仓库差异检查通过；继续执行时再次核对发布产物 SHA256 和源码/安装内容一致。
- 本地临时验证文件在环境恢复后已清空，本记录保存已观察到的验收结果；用户交付的包及对比图仍保留。
- 本地后端原 PID 15041 重载前两次确认 tool/pipeline/generation 的 queued/running 均为 0，验证启动命令及工作目录后优雅停止。环境恢复后无 8000 端口服务，按保存命令重新启动 PID 43476；日志确认 `Application startup complete.`，`/health` 返回 HTTP 200 / ok。本地安装版本为 0.3.11；health 中 0.1.0 是独立的平台版本。
- 未执行真实模型或 MediaKit 调用；本地字体与接口契约验证不代表供应商有损编码成片验收。历史成片需重新排版、压制。未提交、推送或部署生产。
