# 0026：E1 评测控制器与远端生命周期

记录日期：2026-12-05（Asia/Shanghai）。**状态：完成**（E1 Slice 3c-2c controller 与远端生命周期 source-only 组件；完整 Slice 3 与 E1 尚未完成）。源码 SPEC 与 quality 最终复核均 PASS。完成日期：2026-12-05。  
前置知识：0018、0019、0020、0022、0024、0025；固定数据集快照、run/item tagged 状态、原始 deadline、同实例 lease、永久写入 claim、Opik preparation/publisher 与 AbortSignal。后续终结挂接见 0028。

本卡记录 controller 如何串起已验收的 preparer、runner、publisher 和本地 run store。3c-2c 验收时，该 source-only 组件尚未接 experiment finalizer；后续 3c-2e 已在源码层挂接 finalizer，并增加显式 `finalize()` 恢复入口，见[知识卡 0028](0028-controller-finalization-hooks.md)。本卡原验收时 lifecycle 构造调用点仅位于测试中。2026-12-07新增的 [EvaluationIntegration source composition](0035-evaluation-integration-facade.md) 现已组合 lifecycle、publication 与 comparison reader；它仍未挂接产品 HTTP/server/UI，完整 E1 仍未完成。

## 问题与具体轨迹

preparer 与单样本 publisher 已分别具备远端准备、写入和只读核对能力，但它们本身不会安排样本顺序。若样本 A 的本地状态已经是 `scored`，而 Opik 的 score/item 阶段仍未知，controller 继续启动样本 B 并写 aggregate `completed`，就会把“本地执行完”误当成“每个远端结果已核对”。

本模块增加一个显式生命周期编排：持久化 run 与原 deadline → prepare → 执行一个样本 → 持久化该样本终态 → publish 并核对 → 才推进下一样本。远端结果未知或等待显式恢复时，保留 item 的真实本地结果，把 run 标为 `remote_results_unresolved` 并停止调度。这个状态表示仍有远端阶段未确认；它不声称请求一定已经发出。

## 核心概念与数据流

- **Tagged lifecycle。** `EvaluationRunLifecycle` 用 `{ kind: "local" }` 保留本地执行路径，或用 `{ kind: "opik", target, preparer, publisher, finalizer }` 显式提供远端 hooks。Opik finalizer 是后续 3c-2e 加入的必需依赖；controller 构造时必须传入一个完整变体，不使用 optional hook、空默认实现或布尔开关。
- **三种互不替代的状态。** process-wide gate 防止同一进程内并发启动不同 run；`EvaluationRunStore` 签发的 lease 只允许持有它的 store 实例使用 `readOwned()`/`update()` 等持有者接口操作 run，普通 `read()` 仍可向其他实例返回带 `recovery_required` 标记的记录；磁盘 JSON 保存可恢复的 run/item 状态。三者都不代表 Opik 已确认业务结果：preparer/publisher 读回确认远端 experiment 准备与逐项结果；3c-2e 接入的 finalizer 再确认 experiment 终态，见[0028](0028-controller-finalization-hooks.md)。
- **Aggregate 未决与 item 事实分离。** `remote_results_unresolved` 只允许作为 run aggregate 的 interruption reason；item 的 `interrupted` reason 仍只有 `process_restarted` 与 `deadline_exceeded`。aggregate 可覆盖 pending、已有终态、旧中断或其混合，但要求原 deadline 存在且没有 `running` item。已记录的 prediction、score、错误和开始时间保持原样，供显式恢复和审查。
- **新 run 与样本顺序。** `create()` 绑定已验证快照的 target、dataset/version、hash 与样本顺序，初始 run 为 pending 且无 deadline。`start()` 在进程 gate 与 run lease 下先持久化 running 和十分钟原 deadline，再调用 Opik prepare。prepare 返回后由 caller 重新检查取消与 deadline；unknown 会持久化 aggregate 未决，不调用 runner。空快照仍经过 prepare。
- 对每个有效输入，先把 item 写成 `running` 并记录 `startedAt`，再调用 runner；结果转换为 scored/task failure/infrastructure failure 后先持久化，再调用 publisher。publisher 必须返回 `confirmed` 才能继续。invalid input 不调用 runner，但先持久化 `task_failed/invalid_input` 再发布。基础设施错误结果也发布，之后停止后续样本。`outcome_unknown`、等待显式发布、不可发布旧结果或 abort 中的远端异常都会阻止推进。
- **Active resume。** `resume()` 不重跑之前的 `running` item，而是把它记录为 `process_restarted` 并保留原 `startedAt`；run 状态恢复为 running 后先 prepare，再对已持久化且可发布的旧终态调用 `publisher.publish()`，逐项确认后才运行 pending item。这里使用 publish 是为了允许补齐尚未创建的阶段；只读 reconcile 无法完成首次发布。cancelled/interrupted item 不被重跑或冒充已确认。每次 resume 都保守看作旧远端生命周期尚未重新核对；在首个 hook 前取消也必须保留 aggregate 未决。
- **Expired resume。** 若恢复入口发现 deadline 已过，或 active-resume 的状态写入期间跨过 deadline，原 deadline 不续期；遗留 running item 变为 `interrupted/deadline_exceeded`，再持久化未决 aggregate。随后只用 `preparer.reconcile()` 与 `publisher.reconcile()` 做只读核对，不调用 prepare、publish 或 runner。父 experiment 或任何旧结果无法确认时保留 `remote_results_unresolved`；确认所有需要的结果后才按本地 item 事实得到相应终态。这里的 run `completed` 仅代表本次本地调度和所需逐项结果已核对，不表示 Opik experiment 已终结。
- **取消与 hook 收敛。** cancel/settle 先 abort 当前信号，再等待 runner 或远端 hook 真正 settle，不用 `Promise.race` 脱离后台副作用。若已调用的 Opik hook 在 abort 后抛错，controller 不推断远端是否收到请求；先持久化 `remote_results_unresolved`，成功后才释放 lease。非 abort hook 异常或任何必要的本地持久化失败会拒绝 completion、保留 lease，并清掉进程 gate，使之后可走显式恢复路径。

## 设计取舍与边界

- `remote_results_unresolved` 作为 aggregate 状态，可以表达“阶段尚待确认”而不篡改 item 的执行记录。run-store 校验先检查 deadline 与 running item，再接受这个 aggregate 分支，避免历史 item 的 process-restarted、infrastructure-failed、cancelled 或 pending 优先级把合法未决记录误判为损坏。它不会扩展 item schema，也不会把未发送的请求写成已发送。
- Active 与 expired resume 使用不同远端操作：active 可 prepare 并 publish；expired 只能 reconcile。前者恢复调度，后者只核对既有证据。两者共享 run gate、lease 和原始 deadline，避免过期后重跑模型或刷新操作期限。
- 远端未知不是普通取消。尤其在 hook 已开始时，AbortSignal 说明本地取消意图，不能证明远端没有副作用。持久化未决状态后释放 lease 可以显式恢复；durable write 失败时必须保留 lease，避免丢失恢复边界。
- 已确认的每项发布本身不 PATCH experiment 终态。3c-2c 验收时 controller 尚未接 finalizer；3c-2e 后正常终态会在源码层调用 finalizer，仍不接产品 HTTP/UI。comparison 只完成 source-only 投影（0029），controller 未编排 comparison，也未引入真实 provider/真实 Opik 请求；组件组合测试使用 loopback faux Opik 和 Pi faux fixture。
- 文件解析仍在 `run-store.ts` 的 wire trust boundary 做严格字段与状态验证；record 仍保留 snapshot identity 和 item 顺序，不能用未校验 JSON 直接恢复执行。

## 真实源码路径与关键符号

- [run-controller.ts](../../packages/personal-web/src/evaluation/run-controller.ts)：`LocalRunController.create/start/resume/finalize/cancel/get/list/settle()`、`launch()`、`initialize()`、`executeLocal()`、`executeOpik()`、`executeExpiredResume()`、`executeFinalize()`、`reconcileAndFinalize()`、`reconcileExistingFinalization()`、`persistRemoteUnresolved()`、`persistFinalState()`、`stopForCancellation()`；helper `replaceRunningItems()`、`replaceResumedRunningItemsWithDeadline()`、`finalRunState()`、`isPublishableTerminal()`、`assertSnapshotBinding()`、`assertFinalizationEligible()`。
- [run-lifecycle.ts](../../packages/personal-web/src/evaluation/run-lifecycle.ts)：`EvaluationRunLifecycle` 的 `{ kind: "local" } | { kind: "opik", ... }` 两个显式变体。
- [types.ts](../../packages/personal-web/src/evaluation/types.ts)：`EvaluationRunState` 含 aggregate `remote_results_unresolved`；`EvaluationRunItemState` 不含该 reason；`EvaluationRunRecord` 固定 run 与 snapshot 身份。
- [run-store.ts](../../packages/personal-web/src/evaluation/run-store.ts)：`EvaluationRunStore.create/read/list/acquireLease/readOwned/update()`、`parseRunRecord()`、`parseRunState()`、`parseItemState()`、`validRunSemantics()`、`assertSameIdentity()`。`validRunSemantics()` 中 aggregate 未决分支位于 deadline、running-count 验证之后和历史 item 优先级归并之前。
- [evaluation-runs.test.ts](../../packages/personal-web/test/evaluation-runs.test.ts)：controller 行为测试及 faux lifecycle 屏障；包含顺序持久化、启动/取消/settle、active/expired 恢复、abort hook settle 与持久化失败。
- [evaluation-run-store.test.ts](../../packages/personal-web/test/evaluation-run-store.test.ts)：run-store schema、lease 与 aggregate/item reason 验证。
- [evaluation-lifecycle-integration.test.ts](../../packages/personal-web/test/evaluation-lifecycle-integration.test.ts)：真实源码 preparer、publisher 和 Pi SDK faux runner 通过随机 loopback HTTP 组合，检查第一样本的 item readback 先于第二次 runner 调用。
- 相邻已验模块：[0024 experiment preparation](0024-experiment-preparation.md)、[0025 item result publisher](0025-opik-run-item-results.md)；实施范围见[3c-2c 计划](../superpowers/plans/2026-12-05-evaluation-controller-lifecycle.md)，当前复核证据见[controller 复核续接记录](../validation/2026-12-05-controller-review-handoff.md)。

## 已执行验证与当前状态

以下为本次实现、复核与最终验证的工程证据，不是本卡编写过程中执行的测试或检查：

- run-store 对新增 aggregate reason 的迭代曾在旧实现上 19/21 通过、2 项失败，修复后 21/21 通过。两个 expired resume 屏障也有正式 RED 证据：在远端核对前先写 completed 会令核对失败后的恢复失去原路径；最小修复只改 controller 的两个入口。
- 新增的“publish 中取消并等待 abort throw”及 settle 等待 prepare/publish 两 hook 的三项覆盖首次运行即 GREEN；它们补足覆盖，不作为旧实现 RED。active resume 在状态写入 await 期间越过 deadline 的用例当前通过，但原作者没有留存首次失败输出，不记录成有保存证据的 RED。
- cleanup 前的三定向文件组合为 69/69：`evaluation-runs.test.ts` 47 项（45 个静态 test 声明加两个参数化 settle case）、`evaluation-run-store.test.ts` 21 项、loopback integration 1 项。根独立 10 文件组合为 200/200、0 fail/skip、session 54533、exit 0、38.09 秒；这组证据和 session 35446 的根完整 check 都在 fixture 清理前，组成是本模块三文件 69 项加七个前置文件 131 项，不能把 200 说成全部为本模块新增或视作清理后的根复跑。
- 源码 SPEC 最终 PASS：审查完整目标 7 文件及兄弟实现，三文件回归 69/69、exit 0、16.67 秒；未发现缺陷或阻断验收缺口。初次 quality 最终 PASS，三文件回归 69/69、exit 0、16.05 秒；唯一 Minor 是 integration 测试 fixture setup 清理，没有生产代码缺陷。原作者完成清理后，quality 对最终文件作原位只读复核并 PASS，没有重复运行 69 项。
- fixture 清理后的作者最终回归为 69/69，完整 `npm run check` exit 0（2,874 个文件）；Biome 修复了 1 个文件，原作者全文复读该文件后重跑了 1/69，既有 `min-release-age` warnings 保留。root 又全文复读 fixture、核对 7 个文件最终 hash，并在最终源码上独立运行 loopback integration 1/1、exit 0（3.61 秒，case 993.7ms）。这几项证据分别来自作者和 root，不将清理前 root 的 200/200 或 check session 35446 写成清理后的结果。
- fixture 清理仅改变 integration test setup：扩展 server/setup 与 owned-directory 清理；在 `rm` 前直接断言目录 `dirname`/`basename` 归属，断言失败时不执行删除；外层 finally 仍关闭 server。中间修订 `A670` 曾绕过删除 guard，已纠正，不作为最终证据。
- 以下 SHA-256 是 3c-2c 双审及最终 fixture 复核时的文件快照；`run-controller.ts` 后续在 3c-2e 再有修改。当前 3c-2e 五个目标文件 SHA-256 见[知识卡 0028](0028-controller-finalization-hooks.md)。当时六个非 integration 目标文件与清理前 hash 相同，integration 测试使用清理后的 hash：

  | 文件 | SHA-256 |
  | --- | --- |
  | `src/evaluation/run-controller.ts` | `9ACB98CDCC6A710361B29DDF1F8616F1CE56AF7F0D2CBB721A8A9E106503FBA9` |
  | `src/evaluation/run-lifecycle.ts` | `501ECF7D70AC4436DB4D309803D2791117BB07D0D4522ED5E1EB02B0A55406C1` |
  | `src/evaluation/types.ts` | `E0F9D5E2637413A9FF85821CC8CE617E38C24858EC047C8A71ED94ED87804302` |
  | `src/evaluation/run-store.ts` | `3F0CCD3FF145D5232B51FA393EAEF352844DD3F1399039FC07477A910E4D7A8A` |
  | `test/evaluation-runs.test.ts` | `BA821C223B85866F4CA8738B6449E2E34590942D7686828DD4BFBEC174FC6C9A` |
  | `test/evaluation-run-store.test.ts` | `CF6E554523E32E90A85B747EE12730AE284315BCFDF59E65B397210DDABE56B7` |
  | `test/evaluation-lifecycle-integration.test.ts` | `47319FF3F5696A3C0FC1F2615C5EF1E1B95AC3AE8C6AD12EF32FA180D6A78172` |

- 3c-2c 当时是 source-only 组件验收：未调用真实 Opik/provider、未读取 profile 或 secrets、未做 build/dist、未接产品 HTTP/UI，也未终结 experiment。3c-2e 后 finalizer 已在 controller 源码挂接；截至本卡2026-12-07后续记录，lifecycle 已由 [0035 EvaluationIntegration](0035-evaluation-integration-facade.md) 在源码层组合，产品 server/HTTP/UI route 仍未挂接。0029 完成的是 source-only comparison 投影，0035后 facade 已委托 comparison reader，但不等于产品 comparison endpoint。上述历史验收不代表真实平台、Slice 4 或完整 Slice 3/E1 已完成。

## 常见失败模式

- 在第一项远端尚未 confirmed 时继续运行下一项或写 completed。应保留本地 item 事实并将 aggregate 标为未决，直到显式恢复完成所需核对。
- 把 `remote_results_unresolved` 填进 item interruption reason，或因 aggregate 新 reason 改写 scored/cancelled 等 item 历史。该 reason 只属于 run aggregate，且不能接受缺 deadline 或仍有 running item 的记录。
- Active resume 只调用只读 reconcile，导致从未 claim 的缺失写入永远不能首次发布；或者 expired resume 调用 prepare/publish，越过原 deadline 发起新副作用。按 deadline 区分 active publish 与 expired reconcile。
- 把取消信号或 hook 抛错当成“远端肯定没收到请求”。远端阶段可能未知；应等待 hook settle，并先把 aggregate 未决写入成功再释放 lease。
- item/aggregate 持久化失败后仍发布或释放 lease。应让 completion 失败并保留恢复所需 lease；runner 的 terminal item 若未落盘，不应出现 publisher 调用。
- 把本地 run `completed` 说成真实 Opik experiment 已终结。3c-2e 已让 controller 调用 finalizer 并在 faux 环境验证；真实 Opik 终态写入与产品 HTTP/UI 仍未验。
- 把随机 loopback faux integration 说成真实服务联调，或把根 200 项误读为本模块新增 200 项。当前 200 项由本模块 69 项与前置回归 131 项组成。

## 可学习点与可选练习

可以沿 `initialize()` → `executeOpik()` → `persistRemoteUnresolved()` 追一遍一次 start，观察进程 gate、lease、JSON 状态与远端 confirmation 分别解决什么问题；再对比 active resume 的 `publisher.publish()` 和 expired resume 的 `publisher.reconcile()`。另可阅读 `validRunSemantics()`，理解 aggregate reason 如何容纳多种 item 历史而不放宽 item parser。

可选练习：只在已有 faux 测试中，画出两样本正常路径与“第一项 publish unknown”路径的事件顺序；再用 deferred 屏障定位 cancel 到达 prepare/publish await 前后时 runner、publisher、durable aggregate 与 lease 各自的状态。无需真实 API，也不是日课或工程验收条件。

## 2026-12-07 后续 source composition

本卡的 3c-2c / 3c-2e 验收结论和 SHA 表仍是对应历史切片的记录。后续 facade 新增 `EvaluationIntegration` source composition；详细模块、边界、测试证据见[0035](0035-evaluation-integration-facade.md)。该模块没有改写 controller 的 gate、deadline 或 lease 调度。

为使 facade 复用既有绑定规则，`run-controller.ts` 后续将 `assertSnapshotBinding()` 导出；比较字段和 ordered sample ID 的实现没有改变。controller 另外新增 `EvaluationRunBusyError` 与 `EvaluationRunNotActiveError`，只替换 launch busy 与 cancel 非活动分支的普通错误，使 facade 能按类型映射状态，不按错误文本猜测。facade 的 acquisition 窗口取消修复位于 facade 层：owner controller 已登记活动 run、但其 `acquireLease()` 尚未返回 lease 句柄时，cancel 仍交给 controller 的 owner 判断；未知 lease 和非 owner 的拒绝保护保留。

这些后续源码变化不把本卡的 3c-2c 验收扩为产品接入。`server.ts`、HTTP route、client 与 UI 尚未连接 facade；完整 E1 与真实平台操作也未验收。
