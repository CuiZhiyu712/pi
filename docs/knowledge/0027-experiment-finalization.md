# 0027：Opik experiment 终结与只读恢复

状态：完成（E1 Slice 3c-2d source-only 终结组件；已由 3c-2e 在 controller 源码层挂接；产品 HTTP/UI 未接入）。  
完成日期：2026-12-06  
前置知识：0020、0024、0025、0026；永久写入 claim、run lease、AbortSignal 与 Opik 读回。  
范围：E1 Slice 3c-2d 的 source-only 终结组件。该组件在 3c-2d 验收时尚未接入 controller；后续 3c-2e 接入状态见下方更新与[知识卡 0028](0028-controller-finalization-hooks.md)。

状态更新（2026-12-06）：`EvaluationRunLifecycle` 的 Opik 变体现在要求 finalizer；controller 正常完成样本后自动核对/终结，并提供显式恢复入口。组合仍为 source-only，未接产品 HTTP/UI，也未进行真实 Opik 写入。

## 解决的问题

本地 run 到达终态，不代表 Opik experiment 已到相同终态。若 PATCH 已在远端生效但响应丢失，本地永久 claim 只能证明发送许可已被占用，不能还原原本要写的 `completed`、`failed` 或 `cancelled`。相反，如果取消或还有样本未完成时过早终结 experiment，后续显式恢复可能被远端终态挡住。

本组件把本地终态、experiment 目标状态和写入许可绑定起来：必要结果先只读核对；再保存不可变终结 intent；最后由唯一 claim 持有者最多发一次 PATCH，并通过 GET 确认。结果不确定时保留 intent/claim，以后只读核对，不重发 PATCH。

## 核心概念

- **终结 intent**：每个 run 一份本地不可变记录，先于永久写入 claim 保存目标 status。记录固定原 run 时间、deadline、snapshot/hash、Opik target 与 dataset/project/version/experiment ID；不保存样本内容或凭据。
- **永久 claim**：复用 `EvaluationWriteClaimStore` 的 `experiment_finalize` 写入描述符。payload hash 绑定 intent 身份和目标 status。claim 是唯一 PATCH 许可；已有 claim 不会产生第二次发送许可。
- **终态与逐样本结果**：run 必须为 completed/failed/cancelled，且没有 pending/running item。对 scored、task_failed、infrastructure_failed 样本，终结前必须由现有 publisher 确认结果。已取消或中断的样本不会被本片补造远端结果。
- **unknown 与 confirmed**：HTTP 204 不是确认。只有核对到相同 experiment 身份和目标 status，并成功写入本地确认 marker，才返回 confirmed。PATCH 丢响应、读回 404/running、取消或跨 deadline 都保留 unknown。
- **显式终结与只读恢复**：没有终结 intent 时，`reconcile()` 返回 `awaiting_explicit_finalize`，不猜 status、不写 intent、不发 PATCH。有 intent 时按持久化 status 做 GET 核对；旧 deadline 不阻断只读恢复。

## 数据流

```text
finalize(input)
  → 验证 signal、run lease、snapshot、target 和 remote-run intent
  → 检查 run/item 终态及原 deadline
  → preparer 只读核对父 experiment
  → publisher 逐项只读核对已产生结果
  → 再读 run，确认身份与终态未变
  → 原子保存不可变 finalization intent
  → 创建/核对永久 experiment_finalize claim
  → 首个 claim 持有者最多 PATCH 一次
  → GET 核对身份/status，写本地 confirmation marker

reconcile(input)
  → 读取现有 intent；没有 intent 就等待显式 finalize
  → GET 核对 experiment 与持久化目标 status
  → 只写/核对本地 claim 和 confirmation marker
  → 不发送 PATCH
```

await 返回后会重新检查 caller signal；写流程同时检查原 deadline。取消或过期发生在 intent、claim、GET 或本地确认等待期间时，不删除已经落盘的记录，也不报告 confirmed。恢复需要新的有效 signal，并重新 GET。

## 设计取舍

- `EvaluationFinalizationStore` 将 intent 写在 `platforms/opik/evaluations/finalizations/<runId>.json`。首次发布先用 `wx` 创建独占临时文件，再以 hard link 发布到最终路径；并发者不能覆盖赢家。读取时严格核对字段、尺寸、UUID、时间、hash，以及 run/snapshot/remote intent 身份绑定。
- intent 上限 16 KiB；POSIX 目录权限为 0700、文件为 0600。已存 intent 的 status 不从后续 aggregate 状态重新推算，因此远端写入未决后 run 可转为 interrupted 而仍保留原目标。
- finalizer 复用已验收的 preparer、publisher、run lease 和永久 claim 机制；不改 controller、run schema、共享 HTTP client 或产品 UI。
- PATCH 缺少 CAS，不能防止其他客户端并发改写 Opik experiment。若读回发现其他终态、身份不匹配或非法 wire 值，组件报冲突，不覆盖远端值。

## 源码与关键符号

- [intent store](../../packages/personal-web/src/evaluation/finalization-store.ts)：`EvaluationFinalizationStore.createIntent()`、`readIntent()`、`assertRunSnapshotRemoteBinding()`、`parseIntent()`、`publishImmutable()`。
- [finalizer](../../packages/personal-web/src/evaluation/experiment-finalization.ts)：`EvaluationExperimentFinalizer.finalize()`、`reconcile()`、`readContext()`、`confirmFinalizationClaim()`、`finalizationDescriptor()`。
- [store 测试](../../packages/personal-web/test/evaluation-finalization-store.test.ts)：3种终态读写、fresh store、并发同/异 status、绑定冲突、未终态/未完成样本、损坏/未知字段/超限和非文件路径。
- [faux finalizer 测试](../../packages/personal-web/test/evaluation-experiment-finalization.test.ts)：随机 loopback HTTP server 和仅供测试的临时 agentDir，覆盖发送/读回顺序、丢响应、并发 claim、取消/deadline 屏障和只读恢复。
- 设计来源：[3c-2d 实施计划](../superpowers/plans/2026-12-05-experiment-finalization.md)、[固定 Opik 合同](../research/2026-12-03-opik-evaluation-contract.md)、[前置 controller 生命周期组件 0026](0026-evaluation-controller-lifecycle.md)。

## 最终验收与验证记录（2026-12-06）

- 源码 SPEC 与独立 quality 复核最终均 PASS。SPEC 确认 confirmed claim 快路径必须先用当前 descriptor 核对绑定；取消与 preparer 本地错误同时发生时，原错误必须保留。两项正式 RED 后，仅调整 finalizer 与其测试。QUALITY 最终只发现一项 P3：`status` 已是受信任的 typed union，却又重复做运行时 union 检查。作者删去该行，保留文件/wire parse 边界校验；原 quality 只读复核关闭 P3。
- 初始实现的 store 定向测试 8/8、finalizer 定向测试 25/25；两项正式修复后 finalizer 27/27、两文件组合 35/35；修后首轮完整 `npm run check` exit 0（2,878 files），Biome 整理 2 个文件后又复跑组合测试 35/35。首次新模块 RED 的 `ERR_MODULE_NOT_FOUND` 只证明模块尚不存在，不是既有行为回归。最终质量清理后，作者再次运行组合测试 35/35 与完整 `npm run check`：exit 0，Biome 检查 2,878 个文件，No fixes applied。
- prep、publisher、remote-run store、write claims、write client 五个既有测试文件共 92/92、0 fail、16.6 秒，是两项正式修复前的快照；修后没有重跑，不能作为最终回归证据，也不能与 35/35 相加成一个总数。
- 两项正式 RED 分别覆盖：已有 confirmed claim 与当前预期 descriptor 不匹配却可能走快路径；preparer 本地读取抛错时若 signal 同时 abort，`readParentStatus()` 可能掩盖原错误。修复后先核对 descriptor；仅准确识别的取消和 experiment missing 转为流程控制结果，其余本地错误原样传播。此前并发同 status loser 对自己生成的 `createdAt` 作错误比较，也已改为核对不可变绑定。
- 四个最终冻结文件的 SHA-256（root 已核对）：
  - `finalization-store.ts`: `31F2AFE12DC8DBF569F9E817AAE81A72C5D4F68652288AB366A7398CF087D3FB`
  - `experiment-finalization.ts`: `C449AFDAE6C0A3C66FCD6409E074159EAE9F1AD9017A14D3C87513F5A72C5F24`
  - `evaluation-finalization-store.test.ts`: `FD16E2248EA7B292995216A2471511D87A914B0AC1D0AD2E0D78CBAB8F578F3D`
  - `evaluation-experiment-finalization.test.ts`: `6E75FF334A540BE6A10A21C4E9330F5AD7FB0108A8C441D165D4572007B7D0CB`

## 常见失败模式

- **run 终态但 item 仍 pending/running**：返回 `items_incomplete`；不创建 finalization intent/claim，也不发远端写请求。
- **父 experiment 或逐样本结果未确认**：返回 preparation/results 未确认；先解决读取或身份问题，不能以一次 PATCH 同时“修复”缺失结果。
- **PATCH 已接受但读回 404、仍 running 或网络中断**：返回 `outcome_unknown`。之后只 GET；即使读回仍是 404，也不能以另一个 PATCH 重试。
- **取消或 deadline 落在 intent/claim/确认边界**：保留已写 intent/claim。claim 后尚未 PATCH 也不能释放许可或重发；后续通过只读 reconcile 收敛。
- **已有 intent/claim 与当前 status 或身份不一致**：视为冲突并停止，不能覆盖旧状态或另建 ID。
- **已有 confirmed marker 对应的 descriptor 与当前 intent 不一致**：confirmed marker 不能跳过 descriptor 核对；必须报冲突，不能直接返回 confirmed。
- **取消和本地错误同时发生**：仅精确识别的取消或 experiment missing 可转换为流程结果；其他 preparer 本地错误应保留原错误，避免误报为取消或 unknown。
- **本地 claim 失败**：不得 PATCH。确认 marker 失败时不能返回成功；保留已存在 claim，后续仍需 fresh GET。

## 限制与未验范围

本片仅新增个人 `packages/personal-web` 的 source-only 组件，没有修改 Pi/Opik 上游、固定 SHA、依赖或远端 fork；没有新建 `dist/`、接入产品 HTTP/UI、真实 Opik 写入、真实 provider 调用、commit 或 push。测试使用 faux Opik 和临时文件，不证明真实服务行为、宿主崩溃/断电持久性或产品端到端流程。后续 3c-2e 已将 finalizer 挂接到 controller 源码，详见[知识卡 0028](0028-controller-finalization-hooks.md)；完整 Slice 3 与 E1、comparison 和 Slice 4 仍未完成。

## 可学习点与可选练习

- 说明为什么永久 claim 的 `payloadHash` 不能单独恢复目标 status，以及 intent 为什么必须先于 claim 落盘。
- 沿 `finalize()` 标出每个可能 yield 的 await，并解释其后 signal/deadline/run identity 检查分别保护什么。
- 用 faux 请求记录画出 PATCH 断线后两条恢复轨迹：远端已保存与未保存。两者都只能 GET，区别只在是否最终 confirmed。
- 练习：为额外的目标身份字段增加绑定测试，并确认 status 变化永远不能替换已发布 intent。
