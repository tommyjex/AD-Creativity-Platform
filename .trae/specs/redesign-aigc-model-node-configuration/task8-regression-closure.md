# 任务 8.1／8.2 回归闭环

## 范围与计划

- 8.1：每次运行及更新读取实际最新 revision；模型切换只修改最新定义的模型配置，保留自动承接节点；验证缓存结果、任务次数和分支隔离。
- 8.2：用实际 SQL 和强制重叠读取复现旧 SQLite fixture 丢失更新；仅修正测试事务配置，不为 SQLite 替身改写生产仓储。
- 在现有仓储测试中验证事务读取互斥、并发重复承接、并发编辑与承接、失败回滚后的编辑保留；继续验证任务 1／3 的契约、序列化及快照。
- 运行定向及相关完整回归、Ruff 致命检查、编译和 diff check，完整日志写入 `/tmp/task8-regression*.log`。
- 不修改任务 8.3 的 API／图层专项测试，不提交、不调用真实 Provider、不修改生产数据库。

## 修复前证据

`/tmp/task8-regression-sqlite-before.log` 使用原始 fixture 相同的引擎配置和真实仓储方法，在 `_lock_aigc_pipeline` 返回后用 Barrier 强制两个线程同时读完再写：

- SQLite 实际编译 SQL 不含 `FOR UPDATE`；MySQL 编译保留该语句。
- 两个线程均读取 revision 0，DBAPI `in_transaction=false`。
- 两次 UPDATE 均仅按 Pipeline ID 写入；最终 revision 1，第二个节点名称丢失，断言失败。
- 这证明 SQLite 替身没有实现生产读改写所依赖的锁定事务，不证明原生 MySQL 存在同样缺陷。

采用测试引擎专属 `isolation_level=None`，显式仓储事务经 `SQLiteRepositorySession.get_bind` 使用稳定的 writer engine，SQLAlchemy `begin` 事件发出 `BEGIN IMMEDIATE`，在读取前获取 SQLite 写事务锁。自动开始的只读事务发出 `BEGIN`，允许写事务中的嵌套资产读取；不在同一事务内切换 engine，避免重复获取写锁。该数据库级串行化比 MySQL 行锁更粗，仅验证事务行为，不验证原生行锁粒度、隔离或死锁。

## 原生 MySQL 边界

只读检查发现 `/opt/homebrew/bin/mysql` 和 `mysqld`，客户端版本 9.0.1；`command -v docker` 无结果，3306 无监听，进程列表无 MySQL 服务。未启动或初始化服务，未访问任何生产连接。原生 MySQL 并发与行锁仍未实测。

## 验证进度

- [x] 读取规格、历史完整日志并强制复现 SQLite 丢失更新。
- [x] 修正 revision 测试与 SQLite fixture。
- [x] 验证并发、最新编辑保留及原子回滚。
- [x] 完成相关完整回归和工程检查，按实际证据更新 8.1／8.2。

## 最终验证

- `/tmp/model-node-resume-backend-focused.log`：357 项通过，包含 Seedance 缓存、仓储并发／回滚，以及此前被 fixture 锁影响的字幕服务。
- `/tmp/model-node-resume-backend-final.log`：1358 项通过，覆盖全部 `test_aigc*.py`、Seedance Flash、字幕渲染、权限、资产、认证、schema、workspace 和日志相关测试。保留 3 个已有 Starlette 弃用警告。
- `/tmp/model-node-resume-ruff.log`、`/tmp/model-node-resume-compile.log`、`/tmp/model-node-resume-diff.log`：致命 Ruff、编译及 diff check 通过。
- 六类模型 API 与图层边界矩阵：`backend/tests/test_aigc_model_configuration_acceptance.py` 独立 52 项通过，已包含于最终 1358 项；测试计数不相加。
- 先前的 SQLite 锁失败日志保留为历史证据，以上述最终结果为准。未访问真实 MySQL 或计费 Provider。
