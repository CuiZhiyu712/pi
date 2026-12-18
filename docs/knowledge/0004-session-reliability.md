# 0004：会话恢复、取消与分支可靠性

更新：2026-12-12（Asia/Shanghai）。状态：后端/API实现并通过定向验收；当前批准构建的Pi SDK + faux chat浏览器子路径已验收；分支/压缩等完整GUI与完整M4仍待。完整完成日期：—。前置：0001、0009、0011、Promise/状态转换、JSONL。

## 问题与具体行为

原工作台只有内存 busy；重启新建会话，不能解释上次任务是否中断。旧实现也缺少准备/压缩/停止期间的明确状态。现在保留一条运行锁：同步进入 preparing → 原生开始时 running → 取消请求进入 cancelling → 等待实际操作结束，再发布 succeeded/failed/cancelled；重启发现未完成记录则 interrupted，不自动续跑模型。

例如第一条正在流式输出，连续两次停止共用同一次停止等待；结束后才能发送下一条。若 Pi 已发出结束事件，仅剩本地记录保存，迟到的停止不会把真实成功改为取消。

## 核心概念和数据流

原生 Pi JSONL 是消息与分支的事实来源；sidecar 是单独的小型恢复元数据。当前格式v2保存工作区、sessionId、leafId、entryCount和运行状态，不复制聊天，也不保存密钥。路径为 `<agent-dir>/workbench/<SHA256(解析后的cwd)>.json`。临时文件以独占创建写入后rename替换，避免写到一半的JSON成为正常恢复记录；这不是硬断电持久性的承诺。未知/旧sidecar版本降级提示，不改原生JSONL。

命令 → WorkbenchService同步占用run → 保存恢复意图 → Pi SDK → Projection事件 → 原生终态 → reconcile → 保存终态 → 解除busy → 版本化snapshot。每次运行捕获所属session与run对象，旧实例订阅不会更改新session。nativeSettled标记专门区分执行完成与本地收尾。

重启 → 校验sidecar → 仅在当前工作区已列举会话中定位ID → 读取原生JSONL → 恢复分支和模型 → 展示。未完成run有新增JSONL时保留新事实；没有新增时按运行前保存的leaf恢复，避免从选中的A跳到文件中较晚的旧分支B。entryCount记录运行前已存在条目数，不能仅看JSONL文件末尾。已完成或主动选择的历史分支也按保存leaf恢复。损坏/缺失记录显示警告，可手动选择原会话；不会删除或改写原消息。

## 设计取舍

会话替换遵循官方runtime构建新session、清理旧session、重新订阅的模式，不重写agent loop。分支操作保留选中条目本身；原生navigateTree对用户消息会退到parent并返回编辑文本，故不直接拿它做Web只读分支选择。仅metadata尚无消息的分支，在SDK构造前显式提供已记录模型/思考级别，避免SDK按“无对话”采用默认模型；有消息时仍沿用SDK的完整恢复逻辑，包括虚拟模型选择。fork通过独立manager复制历史，不覆盖源会话。压缩显式确认后调用模型，运行期间可取消；只读工具allowlist与扩展自动发现边界未扩大。

恢复文件属于信任边界：拒绝错误schema、foreign workspace、数组kind和非法ID类型；返回DTO仅重建白名单字段，错误脱敏。文件额外字段不透传。保存失败可见，但不把成功推理改称失败。多进程同时写同一会话仍不支持；TUI/Web避免同时编辑同一会话。

## 真实路径与关键符号

| 文件 | 关键符号 |
| --- | --- |
| packages/personal-web/src/service.ts | ActiveRun、WorkbenchService.startRun/abort/open/branch/fork/compact/saveRecovery/create |
| packages/personal-web/src/session-recovery.ts | RecoveryRecord、SessionRecovery.read/write、validRecord |
| packages/personal-web/src/shared.ts | RunState、WorkbenchSnapshot.run/isMutating/recoveryWarning/projectionVersion/branch |
| packages/personal-web/src/server.ts | /api/branch、/api/fork、/api/compact；既有HTTP/SSE边界 |
| packages/personal-web/src/client-helpers.ts | runPresentation、projectionChange、settleDraft、selectSnapshot |
| packages/personal-web/src/client.ts | 停止入口、分支dialog、压缩确认、同session投影变化时清理旧DOM |
| packages/coding-agent/src/core/agent-session-runtime.ts | 上游会话替换/fork模式参考 |
| packages/personal-web/test/reliability-http.test.ts | HTTP/SSE重连、重复取消、重启与再次成功请求的跨层回归 |

## 已执行验证与结果

- 服务16项通过：准备期取消不发送请求；重复取消；流式与压缩取消后能继续；provider失败后成功；自动恢复ID/leaf；branch/fork/实际faux压缩；未完成恢复不推理；损坏及写失败提示；压缩不继承旧错误；正常完成后的迟到取消；未新增JSONL的历史分支恢复；无消息分支的模型恢复；替换会话期间关闭会清理最终实例。
- 两项迟到取消用例在修改前实测2失败（实际cancelled，预期succeeded），加入nativeSettled边界后当时13项全部通过；最终服务测试扩展至16项。
- recovery文件验证通过，包括数组kind拒绝、额外字段剔除、错误脱敏。HTTP/SSE回归先在旧实现失败，再实际通过完整重连→取消→重启→续发路径。
- 前端16项、projection12项、服务16项、HTTP边界2项、恢复1项、跨层1项，Web合计48项；加原启动器9项共57项全部通过，无跳过。
- 使用临时profile与本地faux HTTP provider，不读用户密钥、不发真实模型请求。模拟未完成sidecar恢复，不宣称做过整机断电测试。
- 2026-12-01实现阶段：前端规格/质量及projection规格/质量已审查；旧错误覆盖权威成功的问题修复复审通过；新操作按钮字号修为14px。当时实际浏览器连接不可用，未执行截图、点击、剪贴板和响应式验收；后续聊天子路径记录见下方2026-12-12增补。
- 后端规格复审发现“未完成任务跳到旧分支”与“metadata-only分支丢模型”，均新增测试实测失败→通过，复审确认关闭。原实现者因调用额度中断，最后修复与集成测试由主执行者接手；不将未返回的审查当作通过。
- 后端质量审查发现关闭期间的session替换未被等待；新增真实SDK门控用例观察RED→GREEN。现在mutation在emit前登记Promise，dispose阻止新命令后等待现有run和mutation，再清理最终session；独立质量复审确认关闭并重跑16项通过。
- Web workspace构建通过；构建产物实际GET首页、CSS、JS和状态均200，包含新dialog/14px操作标签/扩展snapshot。完整check检查2812文件、无格式修复；上游npm min-release-age提示保留，不将其当作依赖发布时间政策生效。

- 2026-12-12 当前批准构建下的实际浏览器子路径：Stop中断挂起的模型SSE，provider确认断开；之后另一条prompt运行read工具并成功，耗时6ms、tokens未知（—）。这是顺序发生的两条操作，不能称Stop取消了read工具。受控400后新prompt成功；刷新和host进程重启（PID 24220→16892）后仍恢复同一session及agent directory，provider计数恢复前后均为5，故恢复时没有自动模型请求；后续第6次请求成功。
- 该证据验证的是Pi SDK + faux provider的chat取消、继续与恢复子路径；没有验证断电、压缩/分支恢复、真实provider/platform、用户service或完整M4。细节与原始字节清单见[当前dist聊天回归归档](../validation/2026-12-12-current-dist-chat/README.md)。本轮未重跑check/build。

## 失败模式与剩余范围

取消请求不等于工具已经取消：无已记录结果的工具显示interrupted；模型自身aborted消息可显示cancelled。仅按旧assistant错误判断压缩会错误继承历史失败，已改为按本次操作结算。空会话未落盘仍无法保证恢复。sidecar不是备份系统，不支持多writer或外部同时修改；历史分页、TUI /trace、完整评测平台及写入审批不属于本切片。

## 可学习点和可选练习

追踪一次取消：按钮→HTTP→run.cancelled→SDK abort→终态→sidecar→SSE；再比较“准备期取消”和“已经执行完后的停止”。可选练习：用本地faux门控制响应，解释为何固定sleep无法可靠测试该边界。练习不阻塞工程。
