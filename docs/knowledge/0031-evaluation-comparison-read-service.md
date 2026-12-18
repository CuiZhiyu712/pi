# 0031：E1 只读比较读取服务

状态：完成（source-only 只读编排；尚未接入产品 HTTP/UI，E1 尚未完成）。  
完成日期：2026-12-06  
前置知识：[0018](0018-opik-evaluation-snapshot.md)、[0024](0024-experiment-preparation.md)、[0029](0029-evaluation-comparison-projection.md)。  
范围：按本地 run ID 读取已固定的 snapshot 与 remote intent，通过受限 Opik GET 校验父 experiment 和比较分页，再用最新本地 run record 构造完整矩阵。

## 解决的问题

[0029](0029-evaluation-comparison-projection.md) 的 `buildEvaluationComparison()` 是纯投影：它能验证已经取得的远端关联页并补齐完整 snapshot 行，但不负责读取 run、experiment 或比较页。此服务把这些步骤编排起来，让调用方拿到单个或成对 run 的矩阵，同时不添加 HTTP route 或 UI。

experiment 的 `reconcile()` 看起来适合复用，因为它只 GET Opik；但它还会创建或确认本地 write claim/confirmation marker。这是本地写入，不符合只读比较的边界。因此服务只调用 `EvaluationRemoteRunStore.readIntent()` 和受限 client 的 GET 方法；不会调用 `reconcile()`、创建 intent、获取 lease 或改变 claims。

## 核心概念与数据流

```text
服务端 target + unknown selection + caller signal
  → 规范化 target、严格解析 single/pair run ID
  → 读取 run；拒绝 missing、pending/running aggregate 或 lease
  → 读取 snapshot 与 immutable remote intent
  → 比对 target、snapshot、dataset/project/version、runner/evaluator 与 item 顺序
  → 按选择顺序 GET 每个父 experiment，并校验 identity、owned metadata 和 status
  → GET comparison page 1；检查 total 后连续串行读取剩余页
  → 再读本地 run；发现 lease 或 pending/running 时整次失败
  → 用末次 ready run、原 snapshot/intent 和完整远端页调用 buildEvaluationComparison()
  → 返回严格白名单的 matrix、parent observations 与 remoteCompletion:not_asserted
```

- **目标与选择由服务端约束**：target 在 `EvaluationComparisonReader` 构造时经 `normalizeEvaluationTarget()` 检查，只允许配置好的 loopback 目标/workspace。调用方只能提交一个本地 run ID 或两个有序的本地 run ID，不能传 Opik experiment ID、dataset ID 或任意 URL。成对 run 必须绑定同一个 snapshot，且 run 和 experiment 不得重复。
- **网络请求前先做本地预检**：`EvaluationRunStore.read()` 区分缺失、ready 和 recovery-required。没有 lease 的 completed、failed、cancelled、interrupted run 可以继续；pending/running aggregate 不能继续。snapshot 与 remote intent 缺失、target 不符或完整绑定不一致时，在发 GET 前拒绝。任何发现的 lease 都返回 `recovery_required`，错误不含本地 lease 路径。
- **Fresh parent 是观察，不是事务**：每个 intent 对应一次 `GET /experiments/{id}`。404 变成 `not_ready`；`assertExperimentMatches()` 校验 experiment ID/name、dataset/project/version 及 personal-agent owned metadata，并解析 running/completed/failed/cancelled status。合法 status 原样放入 `parents`，服务不 PATCH，也不把 remote status 当作本地 run 完成证据。
- **受限分页**：`getComparison()` 固定使用 snapshot dataset ID、所选 experiment IDs、`size=25`，不传 version selector。第 1 页的 `total` 必须是安全整数，且满足 `0 ≤ total ≤ snapshot.itemsTotal ≤ 200`；服务据此串行请求最多 8 页。后续页必须有连续 page、size 25、稳定 total 和正确行数，最终页集交给纯投影验证每条关联 ID。总请求上限是最多 2 个父 GET + 8 个比较页 GET = 10 次。
- **全程预算与取消**：`compare()` 在入口建立 60 秒总 deadline，并将 caller signal 与 timeout signal 合并；每次成功 await 后检查取消和墙钟 deadline。底层 client 仍限制每个请求 5 秒、每个响应 4 MiB。取消或超时不返回部分矩阵，也不会开始下一页。
- **返回值隔离**：矩阵行和分数来自末次读取的本地 run record，远端数据只提供 association 证据。结果只有 `kind: "comparison"`、投影矩阵、所选父 experiment 当前 status 观察和固定 `remoteCompletion: "not_asserted"`；不会透传 wire metadata、feedback、comments、credentials 或 lease path。

末次读取会拒绝新出现的 lease 或变为 pending/running 的 run，并再次验证最新 run 与原 immutable snapshot/remote intent 的身份。若 run 在远端读取期间合法地从一个终态更新为另一个终态且最终没有 lease，矩阵使用末次本地结果。父 status、各分页响应和末次本地状态来自不同读取时刻；没有跨进程或跨平台事务，不保证它们在同一时刻，也不确认 experiment 终结状态或分数作者。

failed、cancelled、interrupted 和本地未决 item 状态可形成如实的部分矩阵；只有 aggregate pending/running 不允许开始或返回。`remoteCompletion` 始终为 `not_asserted`，不依据父 status 推断终结、不核验远端分数作者。

## 设计取舍

- **复用现有读接口，不扩展 transport**：`OpikEvaluationWriteClient` 名称含 write，但本服务只调用 `getExperiment()` 和 `getComparison()`。它们复用已有 loopback 校验、5 秒单请求 timeout、4 MiB 响应限制、redirect 禁止和 credential omission。此 slice 不改 client 的请求类型或 faux adapters。
- **纯绑定校验与网络编排分开**：`comparison.ts` 导出 `assertEvaluationComparisonBindings()`，让 service 在网络前和使用最新本地记录投影时共用已有规则；`buildEvaluationComparison()` 仍负责完整矩阵及页关联校验。`experiment-preparation.ts` 的 `assertExperimentMatches()` 只增加 export 和文档注释，原逻辑不变。
- **不以写锁换取只读显示**：服务不 acquire lease。它在进入和返回前两次检查 run lease/state，并再次核验 immutable identity；这能拒绝观测到的并发执行，但不声称冻结远端或本地数据。GET 分页也不是事务。
- **失败时丢弃整份结果**：不返回已取到的父 status 或部分 pages。total、page、row count、关联 ID 或身份不一致时，整个调用拒绝。

## 真实源码路径与关键符号

- [比较读取服务](../../packages/personal-web/src/evaluation/comparison-service.ts)：`EvaluationComparisonReader`、`compare()`、`readContext()`、`readLatestContext()`、`assertComparisonPageEnvelope()`、`EvaluationComparisonReadError`。这是本片新增的只读编排入口。
- [纯比较投影](../../packages/personal-web/src/evaluation/comparison.ts)：`assertEvaluationComparisonBindings()`、`buildEvaluationComparison()`、`parseEvaluationComparisonSelection()`。绑定 helper 是从原投影入口抽出的共享检查。
- [实验身份校验](../../packages/personal-web/src/evaluation/experiment-preparation.ts)：`assertExperimentMatches()` 现在可由 reader 复用；它只检查 experiment identity、owned metadata 和合法 status，不写 claim。
- [remote intent store](../../packages/personal-web/src/evaluation/remote-run-store.ts)：`EvaluationRemoteRunStore.readIntent()` 读取并验证 immutable intent；service 不调用 `createIntent()`。
- [run store](../../packages/personal-web/src/evaluation/run-store.ts)：`EvaluationRunStore.read()` 读取记录并检查 lease；service 不向结果暴露 `leasePath`。
- [snapshot store](../../packages/personal-web/src/evaluation/snapshot-store.ts)：`EvaluationSnapshotStore.read()` 读取固定 snapshot。
- [Opik evaluation client](../../packages/personal-web/src/platforms/opik-evaluation-write.ts)：`OpikEvaluationWriteClient.getExperiment()` 与 `getComparison()` 是本片实际调用的 GET 方法。
- [只读服务 loopback 测试](../../packages/personal-web/test/evaluation-comparison-service.test.ts)：真实本地 stores、随机 loopback faux server、随机 TEMP；覆盖请求顺序、single/pair、0/25/26/200 行、total/关联校验、状态、lease、latest local record、取消、deadline、响应大小和本地文件不变。
- [实施计划](../superpowers/plans/2026-12-06-evaluation-comparison-read-service.md)：记录本片边界、验收和后续集成。

## 最终验证与冻结记录（2026-12-06）

- 首个新增 service 测试在实现前按预期以缺少 `comparison-service.ts` 的 `ERR_MODULE_NOT_FOUND` RED。初版 A service 测试 13/13；独立 SPEC 指出成功分页 25/26 边界与无 lease pending aggregate 的验证缺口后，补充真实 loopback 用例，最终 A service suite 14/14。
- 既有 comparison 与 experiment-preparation 定向回归 31/31 通过；当时 root A + 既有回归合计 44/44（A 为 13）。这 31 个旧用例没有在最后仅改测试的两项覆盖后重跑。root 最终新 A+B suite 为 19/19，其中 A 为 14。
- 独立 SOURCE SPEC 与 QUALITY 最终双 PASS，无剩余问题。root 最终完整 `npm run check` session 65656：EXIT 0，Biome 检查 2,889 个文件、37 秒、No fixes applied；只保留既有 npm 配置 warnings。
- root 较早的 check 3551 安全格式化了整批 4 个文件，包含本片 service、preparer、测试及并行 B 的测试；本片 comparison.ts 未因此改变。以下是最终 SHA。格式化前 `comparison-service.ts` 的 `C987A586...C5C421` 与 `experiment-preparation.ts` 的 `5EDE034B...6C686B16` 是历史值，不是最终冻结版本。
- 四个源码/测试文件 SHA-256：
  - `packages/personal-web/src/evaluation/comparison-service.ts`：`F39EFAB7E977D4FA193EE8D1843EF8CAD04EBB56BC1963458E2C09FDDA42660A`
  - `packages/personal-web/test/evaluation-comparison-service.test.ts`：`403B65AA3673DC06B2E3D38B7DECBAA268F717BE7E8A0FB562C454FF60021966`
  - `packages/personal-web/src/evaluation/comparison.ts`：`F89C604CA9EF859EF2366C66B6071B93F3EB6CE2CB10D5FEC140855B5CCD11C5`
  - `packages/personal-web/src/evaluation/experiment-preparation.ts`：`A1CD7DC4C7E4ABEBC4DBD89247EF287A72E3E05D588C5FCE493D574868039462`
- 只有准备 faux test 时创建本地 snapshot/run/intent fixture；比较服务本身未写本地文件或远端资源。未访问真实 Opik、provider、profile 或密钥；未构建 `dist/`、未添加 HTTP/UI、未提交代码。本片不是完整 E1，也没有证明真实 Opik 事务或完整 Web 集成。

## 常见失败模式

- **调用 reconcile 作为 GET helper**：它可能创建或更新本地 claim/confirmation marker。只读查询必须使用 `readIntent()` 和 client GET 方法。
- **相信第 1 页 total 等于 snapshot 条数**：Opik 只返回有至少一个所选 experiment item 关联的行。矩阵行数由 snapshot 决定；remote total 为 0 或子集时本地其他行仍显示为 missing。
- **从远端 feedback 值计算 accuracy**：顶层 score 可能是多作者平均。数值只来自本地 scored item，错误不进分母，0 是有效分数。
- **用父 status 推断本地 run 或终结事实**：parent、比较页和本地 run 的读取时刻不同。只记录 status observation，并返回 `remoteCompletion: "not_asserted"`。
- **忽略末次 lease/state 检查**：读取父 experiment 与多个分页期间可能有 run 接手。开始和返回前都应检查 lease、aggregate state 和完整身份；不要把 lease path 返回给调用方。
- **分页发并发请求或在取消后继续发页**：页顺序连续、每页 25 项，total 必须稳定；每个 await 后检查总 deadline 与 caller signal。
- **过早删除取消测试 fixture**：取消后先等待 fetch/body 与 loopback 请求真正收敛，关闭自有 server/controller 资源，再验证测试创建的绝对临时目录仍位于预期父目录且匹配本次随机前缀后清理；归属校验失败时必须保留目录，不能清理旧 TEMP。
- **把关联验证说成分数作者或终结验证**：intent ID/trace 匹配只证明预期远端关联存在，不证明 feedback 作者或 experiment 终态已确认。

## 可学习点与可选练习

可学习纯投影函数和异步服务编排的边界、未知 wire DTO 的验证时机、只读请求预算、AbortSignal 传播、持久化 lease 检查，以及“观察到 status”与“确认事务结果”的区别。

可选练习：在本地 faux fixture 中将某一父 experiment 的 metadata 改错，确认服务在请求比较页前拒绝；再分别观察 25 行和 26 行如何产生 1 页与 2 页，或在分页屏障中建立 lease 后确认结果被拒绝。不要连接真实 Opik；练习不构成工程验收或学习日课。
