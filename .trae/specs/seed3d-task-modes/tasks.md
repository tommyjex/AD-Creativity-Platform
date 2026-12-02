# 实施计划

1. 对齐前后端模式字段、默认兼容、有效参数投影、目标面数及格式约束，补齐三类请求映射测试。
2. 增加贴纹理资产端口及单选来源，接入依赖规划、签名、资产权限、GLB 验证、输入追溯和版本缓存。
3. 在现有浮层加入模式下拉、条件配置、高级设置和模式草稿恢复；补齐资产选择与画布串联。
4. 扩展持久化元数据和 3D 预览的白模封面资格，验证无纹理 GLB 像素和材质渲染，保留非 GLB 下载。
5. 运行全量后端回归和前端定向、lint、多视口浏览器验收，汇总结果。任何后续付费联调独立授权。

- `schemas/seed3d.py` 和 `model3d-generation-contract.ts` 定义模式、档位和字段边界；`test_seed3d.py` 核对送往方舟的 JSON。
- `aigc_run_scope.py`、`aigc_dag.py` 和 `aigc_executor.py` 排除停用的 GLB 连线，在贴纹理时解析单一来源并将内容版本纳入缓存；`test_aigc_seed3d_execution.py` 验证运行和追溯。
- `aigc_gateway.py`、`model3d_assets.py` 和 `assets.py` 检查、签名 GLB，持久化输出模式与结构信息；在现有 3D 浮层、资产选择器和查看器完成交互。
- 使用 `.venv/bin/python -m pytest backend/tests`、前端 Vitest／Lint／TypeScript 和 `frontend/scripts/verify-aigc-seed3d.mjs` 检查契约与浏览器行为。
