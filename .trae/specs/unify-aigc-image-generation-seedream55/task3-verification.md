# 任务3离线验证证据

验证日期：2026-11-18。执行目录：`/Users/bytedance/AD-Creativity`。

## 实现结果

- Gateway 将冻结的有效 `operation`、`generation_mode`、格式贯通生成服务和真实/Mock Provider；兼容历史缺少模式、操作的冻结参数。
- 5.5 basic 使用 `opaque`；RGBA 使用 `transparent` 并归一 PNG；不自动升级模型。非法模型/模式、任务类型/操作及背景冲突在 Provider 前拒绝。
- 文生图请求拒绝 source 和任何 reference；图生图首张 source 加剩余 references 保序，接受普通 JPEG 参考图，不要求输入 Alpha。
- 旧项目参考图引导生图在服务边界映射为图生图请求，保留既有供应商图片输入内容与顺序，不修改历史冻结记录。
- 转存检查通过独立的 `inspect_image_transparency` 开关启用，不强化图层共用的旧校验器。完整解码、读取尺寸及 Alpha/透明像素，原始字节不重编码。
- 结果资产元数据包含 `model`、`operation`、`generation_mode`、`background`、`format`、`has_alpha`、`has_transparency`。可解码但没有 Alpha/透明像素时仍可用，提示字段精确为 `result.assets[].metadata.warning = "rgba_transparency_unverified"`；不重试、不本地抠图。
- 原图读取、现有内容代理预览、下载均保持 PNG 字节及 Alpha。此次未新增缩略图系统，未修改预览或下载编码。
- JSON/TLS 安全白名单增加模式、背景、格式、Alpha/透明度及 warning。Provider 日志带任务关联；stdout 不泄露提示词、签名 URL 或原文，受控 TLS 机制保持原样。
- 损坏输出在上传前失败；数据库及输出关系写入失败清理对象/资产/任务引用，向调用方返回安全错误。

## SDK 决策与真实序列化

当前 SDK 为 `byteplussdkarkruntime 3.0.58`，未升级依赖。

- 5.0 保留 `client.images.generate`，不新增 background，保留 SDK 原来的组图/搜索字段 `null` 序列化及 `stream=False`。
- 5.0 文生图使用 `byteplussdkarkruntime._types.NOT_GIVEN` 省略 `image`，不再默认发送 `image:null`。
- 当前 `images.generate` 不提供 background 具名参数，且无法完整省略复杂组图/搜索字段：将复杂 options 设为 `NOT_GIVEN` 会在内部 `model_dump()` 前处理时报错。
- 因此仅 5.5 使用同一 SDK 的 `client.post("/images/generations", cast_to=ImagesResponse, body=精确请求体, options={"extra_body": {"background": ...}})`；`ImagesResponse` 从当前包的 `byteplussdkarkruntime.types.images` 导入。
- 实际 POST 路径仍为 `/api/v3/images/generations`，背景通过 `extra_body` 顶层合并。5.5 不发送 layer_decomposition、组图、搜索字段；文生图不发送 image；`stream=False` 表示非流式请求，不是新增流式能力。
- 测试使用真实 SDK、真实 `ImagesResponse`/`cast_to` 和 `httpx.MockTransport` 捕获实际 HTTP JSON，而非仅捕获自制 images mock kwargs。矩阵覆盖 5.0 Pro/Flash、5.5 basic/RGBA、0/1/10 张图片输入。

## 回归命令与结果

```bash
.venv/bin/python -m pytest \
  backend/tests/test_aigc_image_generation_gateway.py \
  backend/tests/test_image_generation.py \
  backend/tests/test_aigc_gateway.py \
  backend/tests/test_assets.py \
  backend/tests/test_image_layers.py \
  backend/tests/test_modelark.py \
  backend/tests/test_structured_logging.py \
  backend/tests/test_tls_logging.py \
  backend/tests/test_aigc_image_generation_contract.py \
  backend/tests/test_aigc_image_generation_executor.py \
  backend/tests/test_aigc_dag.py -q --tb=short
```

结果：**606 passed, 9 warnings**，24.11 秒。警告为现有 FastAPI/Starlette 废弃提示。

新增 Gateway 生图测试覆盖 SDK 请求体、RGBA 普通参考图、模式切换、RGBA + JPEG 归一、透明/半透明 0/128/255 像素、palette tRNS、原图/代理预览/下载字节保真、无 Alpha/全不透明 warning、损坏 PNG、数据库/输出关系失败清理、非法配置和真实 SDK 失败脱敏。

```bash
.venv/bin/python -m ruff check \
  backend/app/services/aigc_gateway.py backend/app/services/generation.py \
  backend/app/services/modelark.py backend/app/services/assets.py \
  backend/app/core/logging.py backend/tests/test_aigc_image_generation_gateway.py \
  --select E9,F63,F7,F82

.venv/bin/python -m compileall -q \
  backend/app/services/aigc_gateway.py backend/app/services/generation.py \
  backend/app/services/modelark.py backend/app/services/assets.py \
  backend/app/core/logging.py

git diff --check
```

以上检查均通过。额外全量 Ruff 风格检查报告 144 条问题，包含未修改提示词区的 `ISC004`、既有导入排序及未使用导入；未跨域重排或修改无关代码，不声称全量 Ruff 通过。

## 边界

- 只执行离线 MockTransport/测试 Provider，没有真实模型调用或计费。
- 不代表真实 Seedream 5.5 生成质量、账号可用性或真实 TOS/TLS 服务已验证。
- 浏览器多视口与真实模型验收属于后续任务，不在本证据范围。
- 未修改 schemas、executor/DAG、命名或提示词优化 agent 的文件；未 commit、push 或回退任何改动。
