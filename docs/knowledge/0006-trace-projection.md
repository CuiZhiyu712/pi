# 0006：轨迹投影与当前分支校准

更新：2026-12-12。状态：基础投影实现并验证；当前批准构建下Pi SDK chat工具轨迹显示子路径已验；完整M4持久化元数据、海量历史和TUI仍未完成，完整完成日期：—。前置：0004、0009、消息事件与工具关联。

## 问题、概念与数据流

只累积实时事件会在压缩、分支或恢复后留下不属于当前上下文的消息。`Projection.apply` 消费实时累计消息，`reconcile(nativeMessages)` 在操作结束后以Pi原生当前分支替换临时内容、清除active，并重新生成同源聊天与轨迹。客户端通过projectionVersion清理同会话的旧DOM缓存。

工具callId只在其assistant调用范围内关联。相同callId在后续assistant重用时，不能把结果写到第一条旧记录；现在逐assistant维护pendingTools，显示ID包含messageIndex/contentIndex/callId，避免重复DOM key。用户轮次仍以user消息划分，不把agent loop turn直接当用户轮次。

## 取舍

原生toolResult决定最终输出、成功/失败和已记录指标；实时事件仅提供正在执行、partial与可用测量。成功结果必须清掉旧实时error，否则界面虽显示succeeded仍优先展示旧失败。没有结果仅能确认未知/中断，run取消不是工具取消证据。

同一原生assistant对象可以保留事件测得的耗时/token；对象克隆或重启后不按timestamp/callId猜跨分支匹配，只使用原生已持久化字段。未知显示—，真实0不当作缺失。不将模型token分摊给工具；工具usage只有源实际记录时显示。

## 真实源码与验证

- `packages/personal-web/src/projection.ts`：Projection.apply/reconcile/rebuild/toolState。
- `packages/personal-web/test/projection.test.ts`：12项全部通过；新增6条核心回归及权威成功清旧error回归均观察到RED→GREEN。覆盖分支/压缩内容替换、active清理、同对象测量保留、重复ID、并行partial、未知终态、tool usage和error覆盖。
- 独立规格审查通过；质量审查发现旧error残留P2，最小修复后复审确认关闭。主执行者再次运行12项全部通过。

- 2026-12-12：实际CDP操作的chat轨迹显示了Pi SDK read工具的成功状态、输入路径trace-fixture.txt及fixture sentinel输出，已记录耗时6ms，token未知（—）。Stop中断的是前一条模型SSE；read工具在后续独立prompt中运行，不能归因于Stop取消。刷新/host重启后恢复的证据只覆盖当前session子路径，不证明压缩/分支后的完整轨迹回放或完整M4。逐项证据见[当前dist聊天回归归档](../validation/2026-12-12-current-dist-chat/README.md)；本轮未重跑check/build。

## 失败模式与限制

message索引是当前投影内标识，不是跨压缩/跨分支永久entryId；projectionVersion使界面重建，后续M4再做更完整原生来源关联。当前仅最近500条轨迹，聊天保留加载的当前分支。图像/附件和完整历史分页尚未实现；本卡不把基础校准称作完整回放平台。

## 可学习点与可选练习

比较事件事实、持久化事实和展示投影；构造两条assistant重用同callId，说明为何全局find会串结果。可选练习：在测试中把权威成功前加一条实时失败，解释为何只改status不够。无需先练习才开发。
