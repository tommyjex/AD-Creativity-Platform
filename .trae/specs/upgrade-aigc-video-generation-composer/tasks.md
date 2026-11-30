# 视频生成浮层实施任务

- [x] 任务 1：接入宽浮层和底部配置。修改 `frontend/components/workspace/aigc/aigc-model-config-floating.tsx`、`aigc-editor.tsx`，让视频使用图片的定位策略并保留原参数、运行和只读控制。用 `frontend/tests/aigc-model-config-floating.test.tsx` 验证居中、边缘回退和其他模型布局。
- [x] 任务 2：实现有效素材清单与引用持久化。以 `frontend/lib/aigc/video-generation.ts`、`image-reference-mentions.ts` 和 `backend/app/services/aigc_dag.py` 的既有输入规则为基础，在视频节点前后端类型和解析中增加可选引用片段与本地槽位标识，连线按边标识；渲染、优化和执行统一使用当前有效端口及顺序。执行前仅将结构化片段投影为对应的 Seedance 引用文本，沿用现有请求格式；覆盖旧稿、换序、同一资产重复添加、删除、连线覆盖与恢复、模式切换、模板清理和运行快照。相关验证放入 `frontend/tests/aigc-video-generation.test.ts`、`backend/tests/test_aigc_dag.py` 和 `backend/tests/test_aigc_executor.py`。
- [x] 任务 3：接入素材和 `@` 编辑交互。修改 `frontend/components/workspace/aigc/aigc-model-local-inputs.tsx`，复用 `aigc-image-reference-prompt.tsx` 的通用编辑交互，增加视频的图片、视频和音频标签、缩略卡、本地上传和资产库入口；覆盖有线只读、失效提醒、输入法和键盘操作。用 `frontend/tests/aigc-model-local-inputs-ui.test.tsx` 验证。
- [x] 任务 4：从当前视频节点调用优化。复用 `frontend/components/workspace/aigc/aigc-prompt-editor.tsx` 的视频请求构造和 `apiClient.optimizeAigcPrompt`；在 `backend/app/schemas/aigc.py` 的现有引用摘要中兼容本地来源，无需伪造上游节点，也无需把媒体文件提交给优化模型。按请求时的素材清单恢复引用，校验过期结果，保留取消、失败反馈和撤销；测试本地与连线混合上下文、迟到响应及文本节点回归，涉及后端契约时运行 `backend/tests/test_prompt_optimization.py`。
- [x] 任务 5：执行回归验收。在 `frontend/` 运行 `npm run typecheck`、`npm run lint` 和相关 Vitest；在仓库根目录运行涉及的后端定向 pytest、Ruff 致命错误检查和 `git diff --check`。用 Playwright 在 `1440×900`、`834×1112`、`390×844` 验证位置、素材添加、引用和优化全流程，使用模拟优化与生成响应，不发起真实计费调用。
- [x] 任务 6：修复验收发现的边界问题。用素材名称保存优化新增的引用，避免失效后退回旧编号；让优化的任务类型同实际执行一致；长度提示按实际提交给 Seedance 的提示词计算；修正中文组词期间的 Escape 行为并回归新版视频编辑器的提交路径。
- [x] 任务 7：验证并修复放大编辑器内的引用候选。确保实际浏览器下候选在弹窗的可访问范围内，鼠标和键盘可操作，Escape 先关闭候选。
- [x] 任务 8：按用户反馈合并参考素材入口。统一图片、视频和音频的素材区、本地混合上传与资产库；自动识别类型，保留类型编号、稳定槽位、连线优先、数量上限与迟到响应保护，完成定向测试及三档视口验收。
- [x] 任务 9：按追加反馈将视频节点浮层宽度上限增至 900px（比 680px 增加约 32%），保留水平居中、窄屏和边缘回退；验证定位测试及三档浏览器视口。

任务 1、2 可并行。任务 3、4 依赖任务 2，可分别负责编辑交互和优化请求，接入同一编辑组件时依次合并。任务 5 在功能接通后执行，受任务 6、7 影响的检查需重新验证。
