# 图片生成浮层排版实施计划

依据已确认的 `design-review/image-node-floating-panel.html`，此变更只涉及前端布局和控件。

- [x] `aigc-model-config-floating.tsx`：仅图片生成采用 680 px 上限，`left = clamp(节点中心 − 画布起点 − 浮层宽度 / 2)`；保留现有垂直回退与移动端底部定位。
- [x] `aigc-editor.tsx` 与 `aigc-image-dimensions-field.tsx`：移除折叠项。底栏首排放模型、生图类型及输出格式，次排放尺寸模式、当前尺寸字段、执行按钮。按浮层宽度换行；图层拆分只显示适用参数。复用尺寸映射和 RGBA 格式锁定。
- [x] `aigc-model-config-floating.test.tsx`、`aigc-image-generation-ui.test.tsx`、`aigc-editor.test.tsx` 与浏览器验收脚本：验证居中及边缘回退，底栏模板互斥、兼容性和自动保存，三档视口模拟提交。
