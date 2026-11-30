# 验收清单

最终验收及逐项证据范围见 [final-verification.md](final-verification.md)。39 个浏览器场景通过，为原始通过场景加失败项重试的可追溯汇总；后端最终相关测试 1358 项通过。MySQL 仓储测试使用 SQLite，不代表真实 MySQL 行锁已验证；Mock 不代表真实模型质量。当前表单无独立 Popover 入口，该归属能力以通用 Portal 组件测试验证。

- [x] 六类模型单击后打开配置浮层，历史文生图节点同样支持
- [x] 添加节点、选择通知、运行刷新和超过 4px 的拖拽不误触打开
- [x] 同时最多一个模型浮层，切换模型保留各自配置
- [x] 桌面优先定位节点下方，缩放和平移时正常跟随且表单尺寸稳定
- [x] 边缘位置能避让或滚动，手机底部浮层及执行命令可达
- [x] 点击其他区域关闭浮层且原区域动作正常执行
- [x] 模型自身、表单、Select、Popover、素材 Dialog 和提示词放大编辑器操作不会误关闭
- [x] Escape 按辅助弹层到配置浮层的顺序关闭
- [x] 表单滚动与 Delete／Backspace 不触发画布缩放或节点删除
- [x] 关闭重开、切换节点和断点变化不丢失已填写内容
- [x] 模型本地提示词和素材可用于独立节点执行，无需手工创建上游输入
- [x] 素材支持已有选择与上传流程，有序分端口存储，移除引用不删除原始资产
- [x] 各端口连线优先，无连线使用本地输入，不隐式混合
- [x] 已连接输入显示真实来源，旧 bbox 提示词与多模态连线流程无回归
- [x] 参数按模型能力与模式显示，工具没有虚假提示词、版本或分辨率选项
- [x] 本地配置变更进入自动保存，UI 显隐不写入 definition
- [x] 生成前 flush 最新配置，冲突／保存失败保留草稿及原有执行保护
- [x] 节点生成不执行无关分支，运行中关闭浮层不取消任务、不重复提交
- [x] 运行中编辑仅影响下一次提交，Run snapshot 保持不可变
- [x] 模板可编辑但不可执行；只读用户不能编辑、上传或生成
- [x] LLM 成功自动创建文本节点并以正确文本端口连线
- [x] 生图成功自动创建图片节点，生视频／画质增强／人脸打码成功自动创建视频节点
- [x] 字幕识别成功自动创建字幕节点，支持 SRT 预览、原始下载和多轨剪辑连接
- [x] 图层专用操作保留现有流程，仅有效主图片输出触发承接
- [x] 主输出承接位于模型右侧，无碰撞且不移动现有节点
- [x] 其他下游存在时仍保证受管输出，手工节点及既有出边不被接管或删除
- [x] 重跑更新同一受管节点，保留 ID、位置、尺寸、名称及其他连线
- [x] 每个模型与主输出 Handle 受管来源唯一，文本模型来源与解析器来源互斥
- [x] 多图仅承接主图片，视频尾帧不额外创建节点
- [x] 缓存复用可承接；失败、取消与不可用结果不创建或更新输出
- [x] 删除受管入边可保留内容并解除关系，后续生成可新建承接
- [x] 本地素材引用受到资产保护，修改有效输入会正确影响缓存与运行摘要
- [x] 节点、连线与 revision 原子持久化，刷新后存在，无部分提交或孤立连线
- [x] 本地 dirty 编辑与服务端新增输出安全合并，保持浮层、选择和 viewport
- [x] 当前 Run 即时显示输出，历史 Run 隔离，旧运行不覆盖较新成功结果
- [x] 物化降级保留模型成功状态，脱敏日志沿用 TLS，模型原文不进入本地控制台
- [x] 输出图片与视频保持原始比例，放大、下载及视频原生控件正常
- [x] 模型详情入口复用浮层，无重复可编辑表单；非模型及结果／运行入口可用
- [x] 前后端定向回归与 Memory/MySQL 并发、回滚、序列化测试通过
- [x] 前端 TypeScript、ESLint、production build 及后端 Ruff 致命、编译检查通过
- [x] Mock 六类模型全链路通过，未将 Mock 结果报告为真实模型识别质量
- [x] Playwright 在桌面、平板、手机三个指定视口通过，无水平溢出或新增控制台错误
- [x] git diff --check 通过，用户已有修改未被覆盖

## 历史后端独立验证记录（已由最终验收补齐）

- Independent evidence and remaining backend items: [backend-verification.md](backend-verification.md).
- Independent completed suites: 332 contract/local-input/DAG/permission/logging tests passed; 63 stable materialization/helper/executor/repository tests passed.
- Released Task3 evidence inspected: `/tmp/task3-final-regression.log`, 896 AIGC tests passed. These counts overlap and must not be added.
- 当时额外的 Seedance Flash 缓存回归失败：`/tmp/model-node-final-backend-seedance-check.log`。已修正旧 revision 测试假设并在最终 1358 项回归中通过，见 [task8-regression-closure.md](task8-regression-closure.md)。
- `mysql_repository` / `mysql_client` use a SQLite database in `backend/tests/conftest.py`. SQL persistence, rollback and serialization evidence is NOT live MySQL row-locking or concurrent-transaction proof. Native MySQL concurrency remains unverified.
- 当时观察到 SQLite 并发名称更新丢失。最终修正测试事务配置，并验证显式锁定读取、并发编辑／承接和回滚；不能将其外推为真实 MySQL 行锁证明。
- 上方最终勾选以最终报告的证据范围为准；本段保留历史失败，不替代最终验收或扩大真实 Provider／数据库的验证范围。
