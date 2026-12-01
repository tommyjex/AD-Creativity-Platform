# 图片节点放大窗口 Implementation Plan

用户已批准 spec；按用户偏好在当前会话内联执行，不创建提交。

**Goal:** 图片全视口放大查看，浮显分辨率，右上角提供原图下载与关闭。

**Architecture:** `NodeImageMedia` 接收当前资产的下载信息；上游图片使用 `getAigcImageDownload`，本地资产使用 `getAssetDownloadUrl`。局部覆盖 Dialog 布局，保留隐藏标题与焦点管理，不改变公共 Dialog。

**Tech Stack:** Next.js、React、Radix Dialog、Tailwind、Vitest、Playwright。

## 1. 资产数据

文件：`frontend/components/workspace/aigc/aigc-flow-node.tsx`。

- [x] 引入 `getAssetDownloadUrl` 和 `AigcAssetDownload`，为两条 image media 分支提供 `download`。
- [x] 上游分支传入 `getAigcImageDownload(displayAsset, modalityTitle, definition)`；本地分支使用 `getAssetDownloadUrl(inputAsset)`，文件名沿用资产名称。
- [x] `NodeImageMedia` 增加可选 `download: AigcAssetDownload | null`，默认 null，不新增资产详情请求。

## 2. 布局与操作

文件：同上。

- [x] DialogContent 使用 `h-[100dvh] w-screen max-h-[100dvh] max-w-none`，并覆盖 `sm` 宽高限制、圆角与边框；舞台无 padding。
- [x] 原图使用 `absolute inset-0 h-full w-full object-contain`；隐藏标题使用 `<DialogTitle className="sr-only">查看原图</DialogTitle>`。
- [x] 分辨率绝对定位在左上角；下载链接用 `href={download.url}`、`download={download.filename}`，不可用时使用禁用按钮。
- [x] 下载和关闭使用 40px 圆形深色半透明按钮；保留棋盘格；关闭时通过预览入口 ref 恢复键盘焦点。

## 3. 验证

- [x] `cd frontend && npx vitest run tests/aigc-flow-node.test.tsx tests/aigc-flow-node-v2.test.tsx tests/aigc-download.test.ts`：64 项通过。
- [x] `cd frontend && npx eslint components/workspace/aigc/aigc-flow-node.tsx tests/aigc-flow-node.test.tsx tests/aigc-flow-node-v2.test.tsx --max-warnings=0`：无警告、错误。
- [x] `cd frontend && npm run typecheck`：最新全量检查通过。
- [x] 用临时 Playwright 脚本模拟图片资产，在 `1440×900`、`834×1112`、`390×844` 验证全视口、横竖图、分辨率、下载内容/名称、透明背景与焦点返回；只读账号另行验证。
- [x] `git diff --check`，将结果写入 checklist 与 spec。
