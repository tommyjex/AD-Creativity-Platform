# 音频保存失败修复

时间：2026-12-01，北京时间。

## 事件与根因

用户报告节点 `audio_generation-599386b5-b99a-4e55-a05f-1a580efc37db` 于 07:52:33–07:52:57 执行失败，错误码 `audio_persist_failed`。

TLS 回读确认同一任务先出现 `audio.generation` 成功（21600.7 ms），随后 `audio.persistence` 在 `persist` 阶段以 `ValueError` 失败（1230.1 ms）。外层任务记录的根异常类型为 `KeyError`。

正式 Gateway 始终传入 `AigcAssetNamingContext`，存储服务在上传对象前调用 `aigc_output_name_metadata`。其 MIME 映射遗漏 `audio/mpeg` 和 `audio/wav`，由此触发 KeyError 并包装为 ValueError，最终对外显示保存失败。独立真实联调未传入命名上下文；此前 Runtime 测试使用替代存储实现，因此没有覆盖该缺陷。

## 修复

在共用资产命名映射中补充 MP3/WAV 类型及音频生成节点中文名称。输出、生成资产名与下载文件名复用同一映射。保持生成请求不自动重试的行为。

## 验证

- 新增 6 项回归：MP3/WAV 命名；两种格式 × 内存/SQL 仓储完整 Runtime→Gateway→实际存储服务→输出节点链路。修复前六项全部失败，包含与本次日志相同的 `audio_persist_failed` 和 KeyError；修复后通过。
- 命名、音频执行、音频存储、音频仓储与既有资产测试共 121 项通过。
- 实际失败 Run 的快照只读回放到命名函数，MP3/WAV 两类均通过，不打印提示词或用户自定义名称。
- Ruff 致命错误检查、编译检查、`git diff --check` 通过。
- 本次供应商和对象存储回归使用模拟响应/存储，SQL 仓储使用隔离 SQLite；线上 MySQL 仅只读查询。没有重新发起付费生成请求，没有修改历史失败任务状态。

失败发生在原音频上传前；本次修复不恢复此前未保存的音频，也不将历史任务改写为成功。
