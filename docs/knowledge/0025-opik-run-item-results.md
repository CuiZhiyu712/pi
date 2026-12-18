# 0025：E1 Opik 单样本结果发布与只读核对

记录日期：2026-12-04（Asia/Shanghai）。**状态：完成（E1 Slice 3c-2b 单项 publisher 子模块；完整 Slice 3 与 E1 尚未完成）。SPEC 与 quality 最终 PASS。**  
完成日期：2026-12-04

本卡记录 E1 Slice 3c-2b 的单项结果发布组件，不代表完整 Slice 3 或 E1 已完成。前置知识：0020（Opik 写入客户端与永久 claim）、0022（样本开始时间）、0024（稳定远端身份与 experiment 准备），以及 run lease、AbortSignal 和 HTTP 读写的基本概念。

## 问题与具体轨迹

一次 POST 或 PUT 可能已被 Opik 接受，但响应在网络中丢失。重试时若把 GET 404 当成“第一次没写入”，客户端可能重复创建 Trace 或 ExperimentItem；score 又没有独立资源 ID，单看聚合分数可能把其他作者的值误认为本次写入。另一个边界是 singleton GET 返回 HTTP 200、JSON 正文为 null：它不能等同于真正的 404。

本片新增单项结果编排器，复用既有稳定 intent ID、永久 claim 和 REST client。每阶段都先读远端，再按拥有字段核对；只有从未 claim 的首次发布能发送一次 mutation。claim 后遇到超时、404 或无法确认时保留 unknown，只允许后续显式只读核对，不重发。publisher自身仍只处理一个已持久化终态，不启动runner或安排下一样本；后续3c-2c controller已接入该publisher，并在测试组合中等待confirmed后才调度下一项。

## 核心概念与数据流

1. **固定本地上下文。** 输入仅包括 run ID、sample ID、同一个 RunStore 实例签发的 lease、服务端配置的 target 和 AbortSignal。读取 owned run 与 snapshot 后，逐字段核对 target、snapshot/content hash、数据集版本、runner/evaluator 和样本顺序。随后复读 run，确认 lease 仍有效、选中 item 状态未变化。缺 intent 时返回等待显式准备，不发网络请求、不创建 ID 或 claim。
2. **结果资格。** pending/running 返回 not_terminal；cancelled/interrupted 返回 execution_unresolved；旧终态缺 startedAt 返回 missing_started_at。只有带原始 startedAt 的 scored、task_failed 或 infrastructure_failed 可进入发布路径。publish 要求 run 仍为 running 且原 deadline 未到；reconcile 可核对过期或终态 run，但不发送远端 mutation。
3. **先核父 experiment。** 复用 EvaluationExperimentPreparer.reconcile() 读取固定 experiment。它只做远端 GET 与本地确认，不创建 experiment。publish 要求父 experiment 已核对且为 running；reconcile 接受合法终态。父对象缺失或结果不明时停止后续阶段。
4. **Trace 阶段。** 使用 intent 中稳定 trace ID 和原始 startedAt；不从当前时间、duration 或 UUID 补造 end time。valid 样本 input 只包含实际 input 与 dataset item ID，scored output 只包含实际 prediction；错误结果只写错误类别。gold/expected_output 不作为导出来源。metadata 只写本组件拥有的 personal_agent namespace 和确有证据的字段：invalid_input 记录样本处理时间、agent_executed=false，不导出原始无效数据、duration 或 score；output_too_large 可标记执行证据；基础设施错误根据代码保守标记，不能凭 duration 推断 Pi 已执行。只有真实测得的 duration_ms 才记录，不填未知 token。
5. **Score 阶段。** 仅 scored 写 exact_match 的持久化 0/1、source=sdk 和确定的 reason。先从 trace 的 created_by 获得当前作者，再按 feedback_scores 中的 value_by_author[created_by] 精确核对 value/source/reason。聚合 value 或聚合 created_by 不能确认归属；score descriptor 的 payload hash 也绑定预期 author。缺本作者值且尚无 claim 时可首次 PUT 一次；已有 claim 后缺值或冲突保持 unknown，不覆盖。
6. **Experiment item 阶段。** 在 Trace 及 scored 样本所需 score 已核对后，使用 intent 的 experimentItemId 只发布一次；读回并逐字段核对 id、experiment_id、dataset_item_id、trace_id。
7. **取消与确认。** 每个异步 helper 返回调用者后同步检查 signal，避免取消在 helper 与调用者之间的微任务间隙被漏过；并重新读取 owned run、样本身份和状态。publish 还检查 run 与原 deadline。Trace claim 前取消会保持无 marker、无 POST，新的有效 signal 可首次发布；claim 后取消保留永久 marker 并保持 unknown，不重发。最终 item 确认返回前也检查 signal。成功响应不是业务确认，必须 GET 并核对拥有字段后才落本地 confirmation marker；marker 本身不证明远端内容正确。

公开 API 是 EvaluationRunItemResultPublisher.publish(input) 与 reconcile(input)。返回 confirmed 只表示本样本的远端结果已核对；3c-2c controller在source层用该结果门控下一项，但所有构造点仍仅在tests，没有产品integration/HTTP/UI。reconcile 只使用有限次 GET，不执行 POST、PUT、轮询或 sleep。

## 设计取舍与边界

- **稳定身份与发送许可分开。** intent 保存 run/item 到远端资源 ID 的不可变映射；write claim 记录一次性发送许可。操作 ID 相同不代表 target、resource ID 或 payload 相同；已有 claim 仍须核对完整 descriptor。首次 claim 后任何异常都不能释放许可。
- **拥有字段逐项比较。** Trace 的 input/output 与 personal_agent namespace 要完整匹配。固定 Opik 源中，providers 既可能是 Trace 顶层字段，也可能由服务端注入 metadata；当前 publisher 只精确比较 metadata.personal_agent，因此 namespace 外的 metadata.providers 和 Trace 顶层 providers 均允许，不参与拥有字段比较。Instant 比较保留纳秒精度，因此 .000Z 与 Z 可视为相同，而不同的非零纳秒不能被毫秒截断吞掉。
- **区分 singleton null 与 Trace 空分数。** write client 的 readSingleton 仅在精确 HTTP 404 时返回资源缺失；singleton 本身为 HTTP 200、JSON null 仍是协议错误。Opik 对没有 feedback score 的 Trace 会省略 feedback_scores 或返回 null，publisher 将这两种空表示视为空数组；数组内含无效项或字段为其他非数组值仍拒绝。不能把 singleton JSON null 当成资源缺失。
- **重复检查 claim 是有意行为。** 即使远端对象看起来匹配，也必须读取/核对已有 descriptor；远端匹配且从未 claim 时，可以落本地 claim 和 confirmation，但不会重发 mutation。
- 本卡仍只记录单项结果编排和 singleton null 校验；publisher自身不负责调度run，也不终结experiment或做comparison。3c-2c另行将它接入source层controller并通过faux组件验收，构造点仍仅在tests，没有产品HTTP/UI。没有新dist、真实provider或付费模型调用，也没有真实Opik写入。

## 真实源码路径与关键符号

- [run-item-results.ts](../../packages/personal-web/src/evaluation/run-item-results.ts)：EvaluationRunItemResultPublisher、publish()、reconcile()、readContext()、ensureTrace()、ensureScore()、ensureItem()；buildTracePayload() 构造拥有字段，assertTraceMatches()、readAuthorScore()、assertExperimentItemMatches() 负责读回核对，sameInstant() 保留 Instant 精度。
- [opik-evaluation-write.ts](../../packages/personal-web/src/platforms/opik-evaluation-write.ts)：OpikEvaluationWriteClient.readSingleton() 对 404/null 的 wire 语义；getTrace()、getExperimentItem() 与对应 mutation client。
- [evaluation-run-item-results.test.ts](../../packages/personal-web/test/evaluation-run-item-results.test.ts)：随机 loopback faux Opik 与临时 agentDir，覆盖资格、顺序、读回、claim、取消、并发、错误结果和未知响应。
- [opik-evaluation-write.test.ts](../../packages/personal-web/test/opik-evaluation-write.test.ts)：singleton 404 返回 null、200/null 拒绝及固定 HTTP wire 行为。
- 复用的 sibling：[experiment-preparation.ts](../../packages/personal-web/src/evaluation/experiment-preparation.ts)、[remote-run-store.ts](../../packages/personal-web/src/evaluation/remote-run-store.ts)、[write-claims.ts](../../packages/personal-web/src/evaluation/write-claims.ts)、[run-store.ts](../../packages/personal-web/src/evaluation/run-store.ts)、[snapshot-store.ts](../../packages/personal-web/src/evaluation/snapshot-store.ts)。
- 固定服务合同与实现计划：[Opik 2.3.9 源码审计](../research/2026-12-04-opik-sample-result-source-audit.md)、[E1 评测合同](../research/2026-12-03-opik-evaluation-contract.md)、[Slice 3c-2b 计划](../superpowers/plans/2026-12-04-opik-run-item-results.md)。

## 已执行验证与当前状态

- 实现者最终七文件组合 130/130：publisher 42、write client 12、experiment preparation 17、remote-run store 7、publication 32、publication store 7、claims 13。SPEC 最终 PASS（独立 130/130、exit 0、35.67 秒）；quality 首轮指出 1 个 Minor，内容涉及 4 处冗余比较条件；原作者删除这 4 处后，quality 对全文复核并最终 PASS。作者最终完整 `npm run check` exit 0、No fixes applied。
- 根独立复跑七文件组合两次均为 130/130、exit 0：session 48909 是四处冗余比较条件清理前的证据；session 67265（36.70 秒）是在清理后的最终源码上复跑，两次使用相同最终测试集（包含正式 target2 用例）。
- 根最终完整 `npm run check` session 21495 exit 0：Biome 检查 2,872 个文件、44 秒、No fixes applied；依赖、import、entry、install-lock、根及示例 TypeScript 和 browser smoke 检查全部结束。保留既有 npm 配置 warnings。
- 旧的 121/121 与 129/129 是修复前迭代证据；中间的三项代码问题均由最终 SPEC 复核确认关闭。此前根 check session 17740 是最终源码清理前证据，session 21495 为当前结果；这些历史记录不代表当前未修缺陷。
- 测试证据边界：正式 target2 覆盖 Trace claim 前取消，断言零 marker、零 POST；换用新的有效 signal 后首次发布成功且总计一次 POST。该用例在修复后第一次运行即 GREEN，不应描述成旧代码上的 RED。初始 faux gate 测试因 Trace fixture 更早失败、请求未到 gate 而挂起，不计为完整 RED；独立、可正常退出的 target RED 才是有效 RED 证据。target3 覆盖 claim 已落盘、Trace POST 前取消并保留永久 unknown。score fixture 将顶层 feedback_scores=null（合法空分数）与数组成员为 null（非法项）分开覆盖。
- 该3c-2b变更为 source-only；无 dist 构建、Opik 服务写入、HTTP/UI 接入或真实 provider 请求。本卡所述 publisher 后续由3c-2c source-only controller组件调用，相关构造点仍仅在tests；没有产品 integration/HTTP/UI。3c-2c验收与证据见[0026](0026-evaluation-controller-lifecycle.md)。本卡片编写没有运行测试或检查。

## 常见失败模式与复核边界

- 把 claim 后的 GET 404、timeout 或断连当作尚未发送，再重发；这些只说明结果未知，不证明服务端没有接受。
- 用 feedback score 的聚合值、同名 score 或 score 聚合 created_by 代替本作者的 value_by_author 项。
- 把 HTTP 201/204 当业务确认，或者把本地 confirmation marker 当作远端核验结果。
- 把 singleton HTTP 200/null 当成资源缺失；它仍是无效 wire 响应，须停止本阶段写入。不要将这一规则套到 Trace 的 feedback_scores：该字段缺省或为 null 表示空分数。
- 把 expected_output/gold、原始 invalid_input 数据、未存储 prediction、未知 duration/token 放入 Trace；或者用 duration 推导 Opik end_time。
- 把 duration-bearing provider_failed/cleanup_failed 解释成 Pi 已成功执行；实现保留错误码和实际 duration，但不虚构 agent_executed=true。
- **已关闭：真实 Trace 空分数 wire 形状。** 固定 TraceDAO 对空 feedbackScores 返回 null；NON_NULL 序列化可省略该属性。修复后缺省/null 都解释为空列表，非数组仍拒绝；singleton 响应本身为 JSON null 仍拒绝。
- **已关闭：helper 返回后的取消微任务窗口。** SPEC 修前以双 queueMicrotask 复现 trace GET 2 次、POST 0 次却留下永久 claim，后续只能 unknown。修复后 caller 在每个 await 返回后同步检查 signal；Trace claim 前取消不留下 marker，使用新的有效 signal 可进行首次发布。claim 已存在时取消仍保留 unknown，不授权重复发送。
- **已关闭：最终 item 的取消返回窗口。** SPEC 修前复现 signal 已 aborted 仍返回 confirmed；修复后最终返回屏障也检查 signal。
- **已关闭：Trace preclaim 取消覆盖。** 最终 SPEC 确认 target2 覆盖 claim 前取消后的零 marker/零 POST，以及新 signal 首次发布成功；target3 单独覆盖 claim 后取消的永久 unknown。target2 首次在修复后运行即 GREEN，不作为旧实现 RED 证据。
- 历史 121/121、129/129 和旧 check 记录只说明迭代阶段；当前结论以最终 SPEC、quality、根七文件复跑和根完整 check 为准。

## 可学习点与可选练习

可学习永久 claim 如何限制重复副作用、未知结果为何只能通过读回恢复、trace 作者如何约束 score 的归属、拥有字段与服务器派生字段如何区分，以及墙上时钟 Instant 与 duration/token 证据的边界。

可选练习：阅读 ensureTrace() 的正常发布与 response-loss 路径，画出 GET、claim、POST、GET、confirm 顺序；再沿 ensureScore() 找出作者从 trace.created_by 到 value_by_author[author] 的验证路径；最后在本地 faux 中比较 404 与 200/null 的结果。练习供需要时自选，不是日课或工程验收条件。

相关背景卡：[0020 写入 claim](0020-opik-evaluation-claims.md)、[0022 开始时间](0022-evaluation-execution-timing.md)、[0024 experiment 准备](0024-experiment-preparation.md)。

