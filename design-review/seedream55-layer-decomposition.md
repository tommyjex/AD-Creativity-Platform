# 图层拆分默认使用 Seedream 5.5

最近一次本地拆分于北京时间 2026-11-24 16:49 失败。用其已保存任务参数重放网关校验，确认通用生图字段 `generation_mode` 被拆分网关拒绝；删除该字段即通过该阶段，原任务未到达方舟。

- 进入拆分模式默认使用 Seedream 5.5。已有显式选择的 5.0 Pro 可继续使用，历史任务按原模型重试。
- 新任务只交给拆分网关它需要的字段；网关兼容旧任务保存的 `generation_mode: basic`。5.5 调用发送 `layer_decomposition: true`，使用 `layer_decomposition_options.max_images: 17`，与现有底图加 16 层的画布契约一致。不引入富文本 OCR。
- 验证前端切换与保存、任务冻结、真实 SDK 序列化、底图与透明图层入库和下游读取；真实方舟调用单独验证。

依据：[火山方舟 Seedream 5.5 图层拆分](https://ark.volcengine.com/region:cn-beijing/docs/seedream-5-5#fine-layer-decomposition)。
