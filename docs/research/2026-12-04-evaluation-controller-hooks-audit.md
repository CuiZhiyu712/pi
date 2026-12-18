# E1 Slice 3c-2c：controller hooks 接入盘点

日期：2026-12-04（Asia/Shanghai）。**原状态：只读设计审查；当时未改源码或测试，未运行测试、check、build 或 provider；另执行了一次随机端口 loopback 探针。** 本记录避开正在修改的 3c-2b publisher/test 文件，只按已冻结计划中的公开 API 评估接入点。3c-2a 的 `EvaluationExperimentPreparer` 已验收，但尚未连接 `LocalRunController`；逐项结果与 controller 挂接仍待实施。[E1 总计划](../superpowers/plans/2026-12-03-agent-evaluation.md#L155-L157)、[3c-2a 知识卡](../knowledge/0024-experiment-preparation.md)

状态更新（2026-12-05，preparer取消修复复验）：下文探针记录的是修复前的取消间隙，已由 personal-web preparer 的三个 caller guard 修复并通过最终双审、131 项根回归与完整 check。当时controller hooks仍未接入；不要把preparer修复本身说成controller integration完成。


当前状态（2026-12-05，3c-2c验收）：controller lifecycle source-only组件已完成验收。源码SPEC三文件69/69 PASS；初次quality三文件69/69 PASS，随后对fixture清理后的最终文件原位只读复核PASS（未重复69项）；作者最终三文件69/69和完整check exit 0，root对清理后integration独立复跑1/1 exit 0。唯一Minor fixture setup清理已关闭，最终integration hash为`47319FF3F5696A3C0FC1F2615C5EF1E1B95AC3AE8C6AD12EF32FA180D6A78172`，其余六个目标hash保持不变。source层已将preparer与publisher接入controller，但所有lifecycle构造点仍只在测试中，没有产品integration/HTTP/UI；experiment终态、comparison和完整E1仍未完成。下文接入顺序、`remote_outcome_unknown` 状态建议和37项旧测试盘点均为实施前审查记录；最终实现采用aggregate `remote_results_unresolved`，准确状态与证据见[知识卡0026](../knowledge/0026-evaluation-controller-lifecycle.md)。

## 现有生命周期

1. **同步进程 gate 先于异步初始化。** `start()`/`resume()` 进入 `launch()` 后，先同步设置模块级 `activeProcessRun`，再调用会 await 的 `initialize()`。同一 controller/run 的重复调用共享同一个启动 Promise；其他 run 或 controller 在 gate 占用时立即拒绝。随后 controller 读 run 与 snapshot、核对绑定、获取本地 lease，并以 `readOwned()` 再读。见 [`run-controller.ts`](../../packages/personal-web/src/evaluation/run-controller.ts#L140-L187)。
2. **同实例 lease 与进程 gate 各自负责一层。** `.lease` 通过 `wx` 独占创建；返回的 lease 对象还必须属于创建它的 store 实例，`readOwned()`/`update()` 会检查 capability 和 lease 文件。磁盘上已有但当前实例不拥有的 lease 会成为 `recovery_required`，程序不自动接管。见 [`run-store.ts`](../../packages/personal-web/src/evaluation/run-store.ts#L103-L151)。
3. **原 deadline 不续期。** `start()` 创建一次十分钟 deadline 并把 run 持久化为 `running`；`resume()` 使用原 deadline。执行期间 timer 通过同一个 `AbortController` 中止当前 operation。准备器也会把调用 signal 与原 deadline 合并；超时或恢复不能重新给 run 十分钟。[controller](../../packages/personal-web/src/evaluation/run-controller.ts#L213-L257)、[preparer](../../packages/personal-web/src/evaluation/experiment-preparation.ts#L64-L74)、[preparer context](../../packages/personal-web/src/evaluation/experiment-preparation.ts#L177-L201)。
4. **取消立即发出，完成仍等待收敛。** `cancel()`/`settle()` 先同步设置取消原因并 abort signal，然后等待初始化和 completion；`settle()` 还先拒绝新操作。不能用 `Promise.race()` 丢下仍可能写远端的 hook，再释放 lease/gate。[controller](../../packages/personal-web/src/evaluation/run-controller.ts#L91-L138)。
5. **样本状态先落盘，再推进。** `invalid_input` 不调用 runner，先保存 `task_failed`，再 `continue`。有效样本先保存 `running.startedAt`，再调用 runner；runner outcome 转成终态后先 `runStore.update()`，只有非 infrastructure failure/cancel 才继续下一项。`Pi SDK runner` 的 session/provider 清理在它返回 outcome 前完成，`cleanup_failed` 是一个独立的 infrastructure outcome。[controller execute](../../packages/personal-web/src/evaluation/run-controller.ts#L246-L300)、[runner outcome](../../packages/personal-web/src/evaluation/runner.ts#L4-L20)、[Pi cleanup](../../packages/personal-web/src/evaluation/pi-sdk-runner.ts#L127-L171)。
6. **终态、lease 与 gate 顺序是现有可靠性边界。** loop 结束后先持久化 aggregate run state；只有这次写入成功才设 `finalWriteCompleted`，`finally` 只在该标记为 true 时释放 lease。lease release 抛错时 completion 报错、lease 保留，但 `clearActive()` 仍运行，让进程 gate 不永久卡死。样本终态或 aggregate 写入失败时不会释放 lease，记录保持可见供显式恢复。[controller](../../packages/personal-web/src/evaluation/run-controller.ts#L294-L306)、[相关测试](../../packages/personal-web/test/evaluation-runs.test.ts#L447-L531)。

### 一个必须处理的恢复分支

`initialize()` 在 resume 时若没有 pending/running item，会先写 aggregate 状态、释放 lease 并清掉 gate，然后直接返回，不进入 `execute()`。[`run-controller.ts`](../../packages/personal-web/src/evaluation/run-controller.ts#L199-L211)。远端 lifecycle 必须在这些 early return / deadline return 前持有 gate 与 lease 并区分原 deadline：

- 原 deadline **仍有效**：`prepare()` 后，对先前已本地终态的可发布 item 调 `publish()`；未有 claim 的阶段仍可首次写。终态 item 永不重跑，再决定是否调度 pending。
- 原 deadline **已过期**：只能调 `EvaluationExperimentPreparer.reconcile()` 与结果发布器的 `reconcile()`；不调 `prepare()`、`publish()` 或 runner，不创建缺少的远端阶段，也不延长 deadline。`confirmed` 只确认读到的那个阶段；若所需 intent/resource/stage 缺失或仍 unknown，保持未完成/remote-unresolved，不能因其它阶段只读 confirmed 就标记完整成功。pending item 仍不执行。

本地-only lifecycle 保留当前快路径。expired reconciliation 需在 controller 原本 deadline 分支释放 lease 前发生，且仍受显式 signal 和 read operation 上限控制。

## 推荐挂接顺序

为同一个 run 生命周期定义**必需的、带 tag 的 lifecycle 依赖**，避免可选 hook 让调用方意外漏掉远端检查。明确区分现有本地路径和 Opik 路径；不要用布尔开关、可省略的 callback 或默认空实现选择行为。

```text
launch 同步占 gate
  → initialize 校验 run/snapshot、取得同实例 lease
  → 持久化 run.state = running 和原 deadline
  → Opik prepare hook（首次 runner 之前，仍持 gate/lease）
      ├─ prepared：继续
      └─ outcome_unknown：持久化 run.state = interrupted(remote_outcome_unknown)，不调用 runner
  → 对有序 items：
      ├─ pending：持久化 running → runner → 持久化本地终态
      └─ 已有可发布终态：resume 时先重核/补发布，绝不重跑该 item
      → item publish hook（本地终态写成功后、下一 item 前）
          ├─ confirmed：检查取消/deadline，再推进
          └─ outcome_unknown：持久化 interrupted(remote_outcome_unknown)，停止后续 runner/hook
  → 持久化最后的本地 aggregate 状态
  → 释放 lease
  → 清 gate
```

- `prepare` 应在 run 已持久化为 `running` 且 lease 已拿到后执行，不能塞进 runner wrapper：invalid input 和空 snapshot 都可能没有 runner 调用。传入原 `runId`、同实例 `lease`、服务端 target 与当前 `AbortSignal`；直接使用已定的 `EvaluationExperimentPreparer.prepare()`。每次 await 返回后由 controller 重新检查取消与 deadline。
- 每条**可发布的本地终态**必须在 `runStore.update()` 成功后立即进入 item hook，之后才允许下一 item；`invalid_input` 分支也要调用。已冻结的 3c-2b `publish(input)` 合约能首次写，也会按 claim 只读核对已有/unknown 对象；不能在运行时改用仅允许只读的 `reconcile()`，否则从未 claim 的首写不会发生。[3c-2b 稳定 API 与 unknown 合约](../superpowers/plans/2026-12-04-opik-run-item-results.md#L36-L56)、[逐项状态与 claim 顺序](../superpowers/plans/2026-12-04-opik-run-item-results.md#L62-L89)。
- active `resume()` 要先重核先前已经落成的、可发布 item，再调度 pending item。旧结果重核仍走稳定 ID/永久 claim；unknown 时只 GET，不重新 prompt。expired `resume()` 只重核现存资源，不补发缺少的 stage，也不运行任何模型。旧终态缺 `startedAt` 不补当前时间；`not_publishable` 不能当成 confirmed，也不能越过它开始后续模型。`cancelled`/`interrupted` item 按 3c-2b 合约不发布且不重跑，继续遵守本地 controller 对 pending work 的既有恢复策略。
- runner 返回 `infrastructure_failed` 也先持久化并交给 item hook，按 3c-2b 的 error-only trace 合同处理，然后保留当前策略停止调度。`runner_initialization_failed` 可证明未执行 Agent；`provider_failed` 与 `cleanup_failed` 的状态不足以证明 Agent 已执行，不得用 `startedAt`/`durationMs` 猜 `agent_executed`。这一点必须由结果发布器按持久化 outcome 编码，不是 controller 推断。[3c-2b 证据合同](../superpowers/plans/2026-12-04-opik-run-item-results.md#L67-L73)。
- 远端 `outcome_unknown` 不能覆盖 item 的 `scored`/`task_failed` 结果，否则会丢掉本地已知 output/score。建议只新增 aggregate `interrupted.reason = "remote_outcome_unknown"`，由现有 remote intent/write claim 保存准确的实验或 item 阶段。当前 `EvaluationRunState` 和 `validRunSemantics()` 不允许这个理由，需在 [`types.ts`](../../packages/personal-web/src/evaluation/types.ts#L113-L119) 与 [`run-store.ts`](../../packages/personal-web/src/evaluation/run-store.ts#L417-L453) 明确加入解析与语义规则：没有 `running` item 时可表示 prepare unknown（全部 pending）或 item unknown（item 已终态，可能仍有 pending）。这个 aggregate 原因必须优先于既有的 item-level interrupted / infrastructure summary 检查，但不能改写那些 item；否则“先前有 process_restarted item，后一个结果发布 unknown”会被 validator 拒绝。unknown 分支必须跳过通用 `finalRunState()`，否则它会覆盖该中断标记。保留每个 item 自己的 `process_restarted`/`deadline_exceeded` 状态，不把它伪装成远端阶段。
- hook 的 `throw` 和本地持久化失败沿现有 fail-closed 路径：拒绝 completion，不写成功终态，不释放 lease；保留远端永久 claim 与本地 record，等待精确 lease 人工恢复。只有明确 `outcome_unknown` 返回值写成 remote-interrupted 后才正常释放 lease。这样失败的 aggregate 更新不会丢掉“必须停止”的条件。
- 取消时 `AbortController.abort()` 必须在 `cancel()`/`settle()` 中同步发生；两个 hook 都消费同一 signal，底层 Opik 请求使用现有 bounded、可 abort 的 client。取消之后等待 hook 真正停止，再保存本地状态与释放 lease；不能让未完成请求脱离 gate。外层在 await hook 后也要检查 signal，因为 callee 内检查后到 caller 恢复之间仍有微任务边界。若 hook 已明确返回 `outcome_unknown`，即使取消同时发生也要保留该远端不确定状态；若只是取消前检查/只读步骤被 abort，则依照现有 cancelled/deadline 语义收敛。[preparer 的 signal/recheck 模式](../../packages/personal-web/src/evaluation/experiment-preparation.ts#L64-L129)、[3c-2b race 合同](../superpowers/plans/2026-12-04-opik-run-item-results.md#L17)。
- **修复前的 preparer 微任务间隙探针（历史）**：当时源码 SHA-256 为 `6CAE855EC71C7333C173BAAC474144D5F3EFFE568361C05DAFDBAC94676977F2`。探针在第 4 次 `readOwned()` 返回后（恰好一次 experiment GET 404、claim read 为 missing）排入双 `queueMicrotask` 中止；claim 边界 spy 只记录调用与 signal，不改变 claim 行为。结果：gate 触发；`claim()` 调用一次且入口处 signal 已 aborted；`prepare()` 返回 `outcome_unknown`；独立重读得到永久 `claimed_outcome_unknown`；experiment POST 计数为 0。JSON 结果及完整自包含探针保存在 `%TEMP%\e1-preclaim-repro-7d705528d1aa437494861f31d3339ddd\result.json` 和 `repro.ts`，标准输出/错误分别在同目录 `stdout.txt` / `stderr.txt`。运行入口是仓库根目录下 `node --experimental-strip-types "C:\Users\14290\AppData\Local\Temp\e1-preclaim-repro-7d705528d1aa437494861f31d3339ddd\repro.ts"`；通过 PowerShell `Start-Process` 启动，重定向输出并设 20 秒等待上限。Node 进程退出码为 0，整个命令在 2.1 秒内结束，探针记录 131 ms；wrapper 的 `Wait-Process` 输出值检查误把空输出标成 `TIMED_OUT=True`，但 PID 已退出、结果文件完整，未有进程被终止。这里确认的是所控 interleaving 下的可复现控制流风险，不代表随机生产时序发生率。源码和测试当时未改；未运行测试、check、build、provider 或外部服务。下方记录该问题的正式修复。

**后续修复与验证（2026-12-05）：**作者仅修改 [`experiment-preparation.ts`](../../packages/personal-web/src/evaluation/experiment-preparation.ts) 与对应 [`evaluation-experiment-preparation.test.ts`](../../packages/personal-web/test/evaluation-experiment-preparation.test.ts)，在三个 caller 的 helper await 返回后同步检查 active signal。首次 claim 前取消留下零 write claim、零 POST，保留原 remote intent；换用新 signal 可进行首次 POST 一次。claim 后取消仍保留永久 claim/unknown，不删除 claim，也不授权重发。confirmed 快路径已有直接 signal guard，无需新增独立用例。正式 RED→GREEN 为旧代码 231ms、修复后 238ms；首轮因测试计数断言错误所得结果不计有效 RED。SPEC 18/18 exit 0（3.975s）；quality 18/18 exit 0（3.79s，无发现）。根独立回归 131/131、session 16253 exit 0（29.91s）；根完整 `npm run check` session 20663 exit 0，Biome 2,872 files/43s/No fixes applied，完整检查链通过，保留既有 npm 配置 warnings。当前源码 SHA-256 `B43F3C256116571967C0C797AC001C1BDCDD19DFF606BB903CA291204139F5D8`，测试 SHA-256 `C2A72DAF54FA19FD7A7D47F1EEDBB1C3DB369FBFBDE681E2F908410F7F1D01BE`。本修复未改 `LocalRunController`，其 hooks 接入仍待实施。
- **本片不终结 Opik experiment。** 收齐本地 items 且逐项结果已确认后，本地 run 才能进入完成状态；Opik experiment 仍为 `running`。PATCH terminal status 与读回核对属于后续独立 finalization slice，不塞进调度 hook，也不在本片引入 finalizer 依赖。

## 生命周期依赖选项

| 选项 | 行为与代价 | 结论 |
| --- | --- | --- |
| 必需的 tagged lifecycle 依赖，接入现有 controller | `LocalRunController` 仍保留显式 local lifecycle；Opik lifecycle 必须提供两个方法对：`EvaluationExperimentPreparer.prepare/reconcile` 与 item publisher `publish/reconcile`。controller 按原 deadline 选择路径；两条路径复用同一个 process gate、lease、取消和持久化顺序，且不续期。 | **推荐。** active/expired 的写权限边界可用确定性 faux 测试验证；不让 expired run 因只提供写方法而无法恢复，也不让调用方漏 hook。 |
| 新 `OpikRunController` wrapper 组合现有 `LocalRunController` | wrapper 能包住 `start()`，但不能在内部每次终态写入之后、下一 item 之前插入 hook；runner decorator 又早于本地终态持久化。真正可行需要把内部 execute/gate/lease lifecycle 抽成共享引擎，超出最小挂接。 | 仅在之后需要第二套调度器或多个 lifecycle 实现时再考虑。 |
| 可选 hooks 或 `enableOpik: boolean` | 代码改动表面最小，但漏传 hook 就会在无准备/未核结果时继续模型执行；Boolean 也把两套行为藏在同一构造参数里。 | 不采用。 |

推荐项中的 local path 必须是显式的 tagged variant / 命名 factory，不可靠缺省 callback 表示。Opik lifecycle 应显式提供 `EvaluationExperimentPreparer.prepare()/reconcile()` 与 item publisher `publish()/reconcile()`，expired 路径只调两个 reconcile。`LocalRunController` 当前是有意提供的本地 run 功能，不能为接 Opik 删除它；package 内当前 controller 用例位于 `evaluation-runs.test.ts`，尚无产品 integration composition。未来 integration 应显式构造 Opik lifecycle；不得在 3c-2c 借机接 HTTP/UI。

## 定向 faux 测试与预期 trace

当前源码中 `evaluation-runs.test.ts` 有 20 项 controller 测试，`evaluation-run-store.test.ts` 有 17 项 store/状态测试（合计 37 项，按当前 `test()` 声明计数）；这是文件计数，不代表本次运行或通过。0019 知识卡记录的是当时的历史 18/15。新测试可沿用这两处 fixture；所有屏障用 deferred promise/signal，不用 sleep。下列是建议的未执行清单。

| 用例 | 具体 trace 与断言 |
| --- | --- |
| 准备顺序与 gate | `start(A)` 同步占 gate → run `running` 和 lease 可见 → prepare → runner。prepare 观察到 lease owned；等待期间 `start(B)` 仍被拒绝。prepare 之前 runner 次数为 0。 |
| prepare unknown | `prepare` 返回 unknown → run aggregate 持久化为 `interrupted/remote_outcome_unknown` → 无 runner 调用 → 确认状态写成功后 release。没有自动 retry/第二个 run。 |
| invalid_input 顺序 | item0 invalid → `task_failed.invalid_input` 已可由 `readOwned()` 看见 → item publish → 才启动 item1 runner。publish unknown 时 item1 runner 为 0。 |
| 正常与失败结果顺序 | item state 已落盘 → publish 返回 confirmed → 下一项开始。`output_too_large`、`runner_initialization_failed`、`provider_failed`、`cleanup_failed` 分别核对无 score/error-only 和 agent 执行证据；infra failure 在 hook 后仍停止下一项。 |
| item unknown 与恢复 | item0 scored 已落盘 → trace/score/item 任一阶段返回 unknown → aggregate interrupted durable → item1 runner 和后续 hook 为 0。显式 resume 不再调用 item0 runner；旧 claim 只 GET，unknown 时仍阻断 item1；读回匹配后才能继续 pending。 |
| 持久化失败 | item 终态 update 失败 → publisher 调用 0、record 保留原 `running`、lease 保留。unknown 的 aggregate update 失败 → publisher claim 仍在、lease 保留、无下一 runner。新生命周期不能自动清理旧 lease。 |
| hook 抛错 | prepare throw：0 runner；item hook throw：当前 item 终态保留、后续 item pending、aggregate 不写完成态、lease 保留。gate 在 completion reject 后释放；只允许按既有人工 lease 流程恢复。 |
| cancel/deadline | 在 prepare、publish 的确定性 barrier 发 `cancel()`/触发原 deadline；断言 signal 立即 aborted、没有后续 runner/hook、原 deadline 不变；hook settle 前 cancel/settle 不返回或释放 lease。远端 claim 不回滚。 |
| active / expired 无 pending resume | active：`prepare → publish`（允许尚未 claim 的首次 stage）→ 才能完成；expired：仅 `reconcile → reconcile`，runner 与所有 remote mutation 计数为 0。intent/resource/stage 缺失时保持 unresolved，不能仅凭其它对象 readback confirmed 标完整成功；两条路径都不改 deadline，local-only fast path 保持不变。 |
| cleanup 与 lease release | `cleanup_failed` outcome 已等 runner 清理后持久化，item hook 才开始；最终 aggregate 写入之后才 release。强制 release 失败：completion reject、lease 文件仍被识别、process gate 清掉；保留已有测试契约。 |
| 本地生命周期回归 | 原有 busy reject、同 run promise 共享、cancel/settle、deadline、恢复只跑 pending、跨 controller/root lease、run-store 语义和 Pi faux runner 测试均保留。 |

建议的最小代码文件范围：`run-controller.ts`（必需生命周期与顺序）、`types.ts`/`run-store.ts`（aggregate remote-interrupted 状态）、`evaluation-runs.test.ts`/`evaluation-run-store.test.ts`（保留旧契约并新增屏障测试）；如需隔离 API，再加一个窄的 `run-lifecycle.ts` 类型/适配文件。`integration.ts` 的产品组合、HTTP/UI、finalizer 均不属于这次挂接验收。该建议只用于后续 root 决定；本次审查未写这些文件、未运行测试或 check。
