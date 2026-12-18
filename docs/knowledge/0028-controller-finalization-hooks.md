# 0028：E1 控制器终结挂接与显式恢复

状态：完成（Slice 3c-2e source-only 组件；产品 HTTP/UI、comparison 与完整 Slice 3/E1 未完成）。  
完成日期：2026-12-06  
前置知识：0024、0025、0026、0027；run/item 状态、原始 deadline、run lease、永久写入 claim、Opik 读回与 AbortSignal。  
范围：将已验收的 experiment finalizer 接入 `LocalRunController`，并为“样本已终态、finalization intent 尚不存在”的记录提供显式恢复入口。

## 解决的问题与具体轨迹

3c-2c controller 能逐样本执行并核对远端结果，3c-2d finalizer 能将 Opik experiment 终结；两者未连接时会留下一个恢复缺口：

1. 最后一项结果已发布并读回。
2. controller 将本地 run 的 aggregate `completed` 持久化。
3. 进程在 finalizer 创建 intent 前退出，Opik experiment 仍为 `running`。
4. 先关闭所有 workbench 实例，再由用户手动清理提示的精确遗留 lease 后，旧 `start(completed)` 只返回已有记录，`resume(completed)` 拒绝；只读 `reconcile()` 也不会替调用者猜测目标 status 或创建首次写入 intent。程序不自动接管未知 owner 的 lease。

本片让正常 `start`/`resume` 在所有 item 结果已确认后自动进入终结；同时新增 `finalize(runId)`，专门恢复本地已完成执行而终结 intent 缺失或已有 intent 未确认的情况。它不重跑样本，也不改变旧的 completed `start`/`resume` 规则。

## 核心概念

- **显式的 Opik 依赖。** `EvaluationRunLifecycle` 的 Opik 分支现在必须提供 `finalizer`，包含 `finalize` 与 `reconcile`。local 分支保持本地行为，不提供静默成功的默认 finalizer。
- **独立的终结入口。** `LocalRunController.finalize()` 只接受 Opik lifecycle。它校验 snapshot 身份、原 deadline、aggregate 与 item 状态；先取得 run lease，再通过 `readOwned()` 重读并复验。pending/running item、pending run、缺原始 deadline 或未知 lease 都会在远端 hook 前拒绝。
- **gate 按操作类型隔离。** process-wide gate 在首次 await 前同步占用。同一 run 的 finalize 重复调用共享同一启动 promise；start/resume 与 finalize 不会被合并。旧 start/resume 相互合并的行为保留。
- **先查 intent，再决定是否首次写入。** 正常终态收尾和显式 finalize 都先调用 finalizer `reconcile()`。已有 intent 只读核对；confirmed 必须与 item 推导出的 run 状态匹配，unknown/not-ready 会持久化 `remote_results_unresolved`，不会再发第二个 PATCH。只有返回 `awaiting_explicit_finalize`、item 事实可归约为终态、signal 有效且原 deadline 未到时，才调用首次 `finalize()`。
- **本地状态与远端 status 绑定。** finalizer confirmed 后，controller 重新按 item 事实归约状态并要求 status 精确一致；`failed.code` 来自第一个 `infrastructure_failed` item，不从远端或异常文本推测。冲突会拒绝 completion 并保留 lease。
- **取消等待 hook 收敛。** `cancel()`/`settle()` abort 同一 signal 后等待 hook 和必要的本地写入实际结束。unknown 或取消会先成功持久化未决 aggregate 再释放 lease；持久化、finalizer 或 lease release 出错不会被吞掉。
- **过期入口只做读取。** 原 deadline 到期后，`finalize()` 可以用未取消的 signal GET 核对已有 intent；没有 intent 时保持未决，不新建 intent、不发 PATCH，也不刷新 deadline。

## 数据流

正常 Opik 执行：

```text
持久化 run/deadline
  → prepare
  → 每项：持久化 running → runner → 持久化 item 终态 → publish/读回确认
  → 持久化 item 推导的 aggregate 终态
  → finalizer.reconcile()
      ├─ 已有 intent：只读核对 → 确认并持久化，或保存 remote_results_unresolved
      └─ awaiting_explicit_finalize：deadline/signal 仍有效时 finalize → PATCH/GET → 持久化确认或未决
  → release lease
```

明确恢复入口：

```text
finalize(runId)
  → process gate → 读 run/snapshot → acquire lease → readOwned 并复验
  → finalizer.reconcile()
      ├─ 已有 intent：只读核对；不 prepare/publish/runner、不重复 finalize
      └─ 无 intent：校验完整 item 终态、持久化 item 推导的 aggregate
          ├─ 原 deadline 有效：finalizer.finalize()
          └─ 已过期：保存 remote_results_unresolved，不创建 intent/PATCH
  → 持久化结果 → release lease
```

## 设计取舍

- 保留 completed `start` 幂等返回、completed `resume` 拒绝。`start` 是新 pending run 的入口，`resume` 是继续执行未完成样本的入口；让它们对 completed run 隐式发首次 PATCH，会把样本恢复和远端终态写入混成同一操作。本地已完成但没有 intent 的窄窗口因此由 `finalize()` 明确处理。
- 新入口复用既有 process gate、run lease、finalizer intent/claim；不改 run schema、原 deadline、永久 claim、HTTP 路由或 UI。
- finalizer 不从 read-only reconcile 猜测 status。只有显式 finalize 路径才能创建首次 intent；已 claim 或已存在 intent 的操作继续只读核对，避免重发。
- 正常执行结束后先写 item 推导的 terminal aggregate，再终结 Opik。这会保留“terminal 已落盘、intent 尚未创建”的崩溃边界，但有专用入口恢复，不把本地 `completed` 当成远端完成证明。

## 真实源码路径与关键符号

- [run-controller.ts](../../packages/personal-web/src/evaluation/run-controller.ts)：`LocalRunController.finalize()`、`launch()`、`initialize()`、`executeFinalize()`、`executeOpik()`、`executeExpiredResume()`、`reconcileExistingFinalization()`、`reconcileAndFinalize()`、`settleFinalizationResult()`、`persistRemoteUnresolved()`、`assertFinalizationEligible()`、`assertFinalizationStatus()`、`finalRunState()`。
- [run-lifecycle.ts](../../packages/personal-web/src/evaluation/run-lifecycle.ts)：`EvaluationRunLifecycle` 的 `{ kind: "local" } | { kind: "opik", target, preparer, publisher, finalizer }` tagged union。
- [evaluation-controller-finalization.test.ts](../../packages/personal-web/test/evaluation-controller-finalization.test.ts)：24 项覆盖显式入口、旧 guard、终态写入顺序、已有/未知 intent、item/status 冲突、lease、gate、resume、过期只读路径、取消、deadline、持久化失败与重建 controller 恢复。
- [evaluation-runs.test.ts](../../packages/personal-web/test/evaluation-runs.test.ts)：Opik 测试 fixture 的 `withTestFinalizer()` 从 lease-owned run 推导确认状态；既有串行调度、取消和恢复回归保留。
- [evaluation-lifecycle-integration.test.ts](../../packages/personal-web/test/evaluation-lifecycle-integration.test.ts)：真实 `EvaluationExperimentFinalizer` 与 preparer、publisher、Pi SDK faux runner、随机 loopback Opik fixture 组合；验证两项结果读回后只发一次 `completed` PATCH，并确认最终 experiment status。
- 前置组件：[0026 controller lifecycle](0026-evaluation-controller-lifecycle.md)、[0027 experiment finalization](0027-experiment-finalization.md)；范围和用例见[3c-2e计划](../superpowers/plans/2026-12-06-controller-finalization-hooks.md)。

## 验收与验证证据

以下为作者与 root 的本片工程记录；本知识整理没有运行测试、check、build 或平台调用。

- controller 源码 SPEC 与独立 QUALITY 最终均 PASS。QUALITY 初次发现的唯一 P3 是新测试对类型已保证为函数的 `finalize` 方法再做 `typeof` 检查；作者只删除该冗余断言，保留行为断言。修改后的新增 controller 测试为 24/24。
- P3 删除前的组合 72/72 是历史值：新增 controller 测试 24 项、旧 `evaluation-runs.test.ts` 47 项、loopback integration 1 项。该组合不是 P3 修复后的最终总数。
- root 在最终 lint 清理后独立运行 controller 新测试与独立 A 比较投影测试，共 37/37（controller 24 项）；另对 B 的两个测试文件独立运行 15/15。A/B 是并行的独立模块，不属于本卡的验收范围。
- 根完整 `npm run check` session 96224 exit 0，Biome 检查 2,886 个文件、无格式修复，依赖/import/entry/install-lock/TypeScript/examples/browser smoke 后续检查通过；保留既有 npm 配置 warnings。B 补充身份测试并经 SPEC 复核后，最新整批 check session 94110 也 exit 0（2,886 files，37s，No fixes applied）。因此 94110 是该批次最新全局 check。更早 session 88105 因 A/B lint 诊断 exit 1 并格式化了 5 个文件；这是并行文件 lint 阶段的历史失败，不是 controller 测试失败，也不作为最终检查结果。
- P3 修复后新增 controller 测试 SHA-256 为 `676A688A74CA2CF32443BE7C04898335BBF055CC5538F1B8EAEEA8E3BC3E4CA1`。另外四个冻结文件的最终磁盘 SHA-256：

  | 文件 | SHA-256 |
  | --- | --- |
  | `run-controller.ts` | `6EF268581619844FAE2C106208181052CABA3E9D0735A9509627E8B8D0CEF260` |
  | `run-lifecycle.ts` | `3C330637DE2A792FC1367B80CE59FB589FF235285736DBF63E8BBC01DF3231A1` |
  | `evaluation-runs.test.ts` | `16F764F0B9E52DAC74E8DC80DD3F169923672D5536B85A6914C6C8A7A81F3204` |
  | `evaluation-lifecycle-integration.test.ts` | `B08183AA3B3E38AFC1F23A1C3E203CCFBC0C826B8540E52C4F276A9ADF196129` |

- 本片为 personal-web source-only controller 组合验收：未改 Pi 或 Opik 上游、固定 Pi SHA、依赖或远端 fork；未接产品 HTTP/UI，未真实写 Opik，未调用真实或付费 provider，未创建 `dist/`，未 commit/push。持久记录和重建 controller 的测试模拟恢复边界，不等同于真实 OS kill、宿主断电或 fsync 持久性验证。
- 并行 A/B 的代码验收和知识卡由其作者分别负责；本卡不替它们登记完成，也不提前占用后续编号。

## 常见失败模式

- 让 completed `start` 或 `resume` 自动创建 finalization intent/PATCH。这样调用者无法区分“重跑评测”与“终结远端 experiment”；使用显式 `finalize()`。
- 把 run aggregate `completed` 当成 Opik experiment 已终态。先对账 intent，再按明确入口创建首次终结请求。
- 对已存在 intent/claim 再调用 `finalize()`。先 `reconcile()`；unknown 必须保持未决并只读恢复。
- item 仍 pending/running 时终结 experiment，或在过期后用新 PATCH 延长原操作。必须拒绝不完整 item；deadline 过期仅允许核对已存在 intent。
- 根据远端 status、异常文本或 item 顺序错误推测 aggregate。只接受与本地 item 事实一致的 completed/failed/cancelled；冲突时保留 lease。
- cancellation 发生后用 `Promise.race` 放弃尚在运行的 hook，或写入未决状态失败仍释放 lease。等待 hook settle，持久化成功后再释放。
- 把 loopback faux Opik、Pi faux runner 组合测试说成真实平台写入或宿主断电恢复。它们验证协议顺序与本地持久状态，不验证生产网络和操作系统崩溃。

## 可学习点与可选练习

- 从 `LocalRunController.launch()` 开始，追踪 mode 如何占 process gate；再沿 `initialize()` 看 lease 获取、`readOwned()` 复核以及失败时保留 lease 的条件。
- 对比没有 intent 时的 `awaiting_explicit_finalize` 与已有 intent 的 confirmed/unknown：前者可由显式操作创建一次 intent，后两者都不能重发 PATCH。
- 练习：在本地 faux 测试中画出“terminal 写入后、intent 前退出”和“PATCH 已发但 GET 未确认”两种事件轨迹，列出每条轨迹允许的恢复入口及 runner/prepare/publish/PATCH 计数。练习是可选的，不是开发前置任务。
