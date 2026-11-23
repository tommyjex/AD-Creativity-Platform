# 脚注 14px 下限与整行安全区域 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 底部脚注采用左右各 4% 的安全区域，保持单行完整文本，最终字号不低于 14px。

**Architecture:** 普通文字、PNG 和产品混合字体复用脚注字号与安全区域规则。目标字号仍为 24px；低于下限的人工字号归一为 14px，并使用已有最小字号说明。保留相邻字幕的时空避让；安全空间不足以容纳 14px 时使用已有可定位的 `text_cannot_fit_at_minimum_font` 错误，不裁切、不改变文本或时间。底部区域按原文字框中心位于画面最后 15% 判断，其他位置的文字保持其空间语义。

**Tech Stack:** Python、Pillow/FreeType、pytest、固定版本 wheel、既有字幕工作区与 MediaKit 契约。

用户已明确批准“14px 下限＋左右各留 4%”。本会话内联执行，不提交、推送或调用真实模型/MediaKit。

## 1. 共享排版与测试

文件：`standalone/video-subtitle-grounding/src/video_subtitle_grounding/layout.py`、`product_layout.py`，新增 `tests/test_footnote_readability.py`。

- [x] 实际字体测试左右/居中对齐、原框贴边、14px 临界值、人工字号、混合字体、PNG/Text 一致性、邻居避让及超长文本失败。
- [x] 提供共享规则：`FOOTNOTE_MIN_FONT_SIZE = 14`、`FOOTNOTE_HORIZONTAL_MARGIN_RATIO = 0.04`，底部脚注整行区域为 `ceil(width * 0.04)` 至 `width - ceil(width * 0.04)`。
- [x] `layout._horizontal_limits(entries, width, height)` 保留同时间、同纵向区间的邻居边界；纵向扩框根据新的脚注安全区域重新计算邻居关系。
- [x] 普通与混合字体拟合后均检查 14px 下限。保持单行、完整星号/标点、原时间与 JSON 字段。
- [x] 排版版本改为 `single-line-footnote14-fullwidth-v9`，只影响新计算/新压制身份。

运行：`PYTHONPATH=standalone/video-subtitle-grounding/src .venv/bin/python -m pytest -q standalone/video-subtitle-grounding/tests`。期望：实际度量、图层完整性及旧渲染契约通过。

## 2. 平台与版本发布

文件：共享 `pyproject.toml`、`__init__.py`、README，平台 `requirements.txt`、`scripts/verify-subtitle-product-release.py`、`vendor/README.md`、相关版本断言与提示说明。

- [x] 包版本改为 0.3.10，更新固定依赖与排版版本断言；调整扩框说明，使其明确原识别坐标保留、脚注渲染区域可以重排。
- [x] 从 `/tmp` 源码快照先构建 sdist，再由 sdist 构建 wheel；保留旧发布产物，避免源仓库 egg-info 构建副作用。
- [x] 发布 wheel/sdist 至 `vendor/`，源码归档至 `exports/`；校验源模块、安装模块和归档字节一致，记录 SHA256。

运行：`python -m build --no-isolation --outdir /tmp/subtitle-footnote14-release/dist /tmp/subtitle-footnote14-release/source`；安装使用 `.venv/bin/python -m pip install --no-deps --no-compile vendor/video_subtitle_grounding-0.3.10-py3-none-any.whl`。

## 3. 验证与本地生效

- [x] 安装包后运行共享测试及平台字幕提取/翻译/排版/压制回归，Ruff 致命规则、编译与差异检查。
- [x] 前端提示变更运行相关 Vitest、TypeScript 与 ESLint。
- [x] 使用此次 237 字符脚注和真实字体受控重放，核对实际字号、左右边界、完整文字、PNG/Text 和混合字体的一致性，生成本地 PNG 对比。
- [x] 确认无活动工具/画布/生成任务后重载本地后端，并检查 health；不发起计费任务。
- [x] 记录测试证据与真实供应商成片尚未验证的边界。

## 当前验证证据

- 新增 22 项真实字体测试；实施前 11 项按预期失败，实施后共享包全量 924 项通过，包含全部真实字体用例。
- 前端字幕交互、渲染模式与提示相关 125 项 Vitest 通过。
- Ruff 致命规则及平台差异检查通过。
- 安装 0.3.10 后平台字幕回归 694 项通过；TypeScript 和改动文件 ESLint 通过。
- 发布检查确认 23 个 Python 模块的源码、wheel、安装内容与 sdist 一致；源码归档和 sdist 字节一致。SHA256 记录于 `vendor/README.md`，完整结果在 `/tmp/subtitle-footnote14-release/verification/release-installed.json`。
- 只读重放工作区 `edbba876-0230-4bb3-8b5e-46b05253ba33` 全部 39 条有效字幕，5 条脚注。三条 237 字符脚注 PNG/Text 均从 10/10/8px 提升至 14px，宽度约 1699.22px，安全区域 x=77..1843、宽 1766px；142 字符混合字体脚注从 18px 提升至 24px，宽度 1718px；36 字符脚注保持 24px。文字与时间完整，工作区未写入。元数据结果：`/tmp/subtitle-footnote14-release/replay-{before,after}.json`。
- 对比图：`exports/subtitle-footnote14-comparison.png`，使用真实字体在本地生成；不代表真实视频背景或 MediaKit 成片。
- 浏览器分类验收：1440x900、834x1112、390x844，各 creator/viewer 共 6 场景通过，包含原生播放控件、无水平溢出、PNG 失败回退和只读/忙碌保护。旧脚本的 CSS 底板与失败文字断言按现有接口默认回退行为修正；未改 UI 逻辑。证据在 `/tmp/subtitle-footnote14-release/browser-category/`，临时服务已停止，Next 自动生成的配置改动已清理。
- 重载前 tool/pipeline/generation 的 queued/running 均为 0；验证旧 PID 和启动参数后优雅终止，按原参数启动后端 PID 15041；`/health` 返回 200/ok。
- 未调用真实模型或 MediaKit；旧成片需要重新计算排版并重新压制才能体现修改。未提交、推送或部署生产。
