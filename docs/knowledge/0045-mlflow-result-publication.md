# 0045：MLflow 结果发布与只读历史核对

完成日期：2026-12-12（Asia/Shanghai，知识交接终核）。

**状态：完成（C3 source-only publisher；C、完整 E2 与产品 Web 接线仍未完成）。** 作者最终定向测试 30/30 EXIT0、完整 `npm run check` EXIT0；原 SOURCE SPEC 与独立 QUALITY 均对最终源码/test SHA 最终 PASS。实现者与完整原始阶段日志归档见[验证 README](../validation/2026-12-11-mlflow-result-publication/README.md)和[mapping manifest](../validation/2026-12-11-mlflow-result-publication/mapping-manifest.json)。本卡只说明本地代码和 loopback faux 已验证的行为，不表示真实 MLflow 调用或 UI 已接入。

前置：[0039 本地评测运行持久化](0039-ml-evaluation-persistence.md)、[0040 MLflow Tracking 客户端](0040-mlflow-tracking-client.md)、[0041 publication store](0041-mlflow-publication-store.md)、[0042 run preparation](0042-mlflow-run-preparation.md)、[0043 固定结果投影](0043-mlflow-result-projection.md)、[0044 本地结果 claim store](0044-mlflow-result-store.md)。合同见[C 固定发布设计](../superpowers/specs/2026-12-10-mlflow-result-publication-design.md)，实现步骤见[C3 计划](../superpowers/plans/2026-12-10-mlflow-result-publication.md)。协议依据[MLflow v3.18.0 边界研究](../research/2026-12-10-mlflow-result-publication-boundaries.md)，固定上游提交 `ba41106d110b67096384da12b6b85473457598db`。

## 解决的问题

LogBatch 是一次性写入许可，但请求失败不代表远端整批回滚。例如 accuracy 已写入、macro F1 写入前连接断开；如果再次发送整批，accuracy history 可能重复。GetRun 的最新 metric 只能显示当前值，不能证明 history 里只有一条。

C3 先以 C2 的永久 claim 获取唯一发送资格；只有 `first_claim` 调用一次 LogBatch。发送结果不确定时保留 claim，后续显式 `publish()` 或 `reconcile()` 只读检查，不重放。只有按远端 ID 重新读取身份、八个本模块 params 和两个 metric 的完整 history 并全部精确匹配后，才由 C2 保存本地 receipt。

## 核心概念

### 发送资格与确认分开

- C2 `missing` 表示本地还没有结果 claim；它不证明 MLflow 上没有值。
- C2 `first_claim` 是唯一一次发送许可；已存在的 `outcome_unknown` 或 `confirmed` 都不能再获发送资格。
- LogBatch 返回成功只表示收到可接受 ack。返回坏 ack、HTTP 503、单请求 timeout 或其它发送失败时，C3 返回 `outcome_unknown/write/write_unconfirmed`，保留 claim，不在本次调用核对或重发。
- C2 `confirmed` receipt 也不代表远端永久不变。每次对已有状态恢复时仍 fresh GetRun 并检查完整 history。

### 只读恢复与显式动作

`publish()` 和 `reconcile()` 都先调用 B `reconcile()`，不会隐式 `prepare()` 或创建 experiment/run。B 尚无必要关联时保留 `awaiting_explicit_prepare`；B unknown 保留 preparation reason。C2 缺少结果 claim 时，`reconcile()` 只返回 `awaiting_explicit_publish`，不 claim、不发送。

`publish()` 只有在 C2 missing 时可继续首次发送：本地 A/B/0039 绑定一致；fresh GetRun 身份完整且 lifecycle active；首次发送还必须是 RUNNING 且 end time 为 null；C2 八个 params 无冲突；两个 metric history 都完整且为空。任一预检不通过都不 claim。

### History 是追加事实

C1 固定产生两个 metrics 和八个 params。C3 逐字段比较 history tuple `(key, value, timestamp, step)` 并保留出现次数；不能先去重，也不能用 GetRun 最新 metric 替代 history。分页只有 `next_page_token === null` 才结束；空页带 token 时继续。每 key 每遍历最多 5 页；同一操作预读和读回共享 20 页、2000 条预算。重复 token、分页错误、坏 wire 或预算耗尽为 `incomplete_history`；缺失、重复、额外或错误 tuple，以及 params 缺项或不匹配为 `result_conflict`。

## 数据流

```text
publish / reconcile(input)
  → 同步捕获 evaluationId、baseUrl、原 AbortSignal；建立 30 秒总 deadline
  → B.reconcile（只读）
  → A 绑定 + 0039 winner + C1 固定 projection + C2 状态
  → 按已保存 remoteRunId fresh GetRun，核验完整身份与 lifecycle
  → [首次 publish] RUNNING/end=null + params 无冲突 + 两个完整空 history
  → C2.claim
  → [仅 first_claim] 一次 0040.logBatch(claim.projection.payload)
  → 成功 ack 后 fresh GetRun + 八 params + 两个完整精确 history
  → C2.confirm；父 await 后再检查取消/deadline
```

如果任一调用在本地 claim/receipt 已写入后被取消，C3 不假称回滚；公开结果仍优先反映 caller cancellation。首次发送直接以 claim 返回的固定 projection 构造调用，中间没有 await。重复或并发调用不能得到第二个 LogBatch 机会。

## 生命周期与错误边界

`MlflowResultPublisher(agentDir)` 构造无 I/O，公开 `publish(input)`、`reconcile(input)`、`settle()`。输入只有 `evaluationId`、`baseUrl`、必需的 caller `signal`。接受时同步捕获这些值；调用方随后修改输入对象不能改写已接受操作身份或取消信号。

每次操作创建 30 秒总 deadline，并把与 caller signal 合并后的 signal 交给 B；0040 仍为每个 HTTP 请求设置 5 秒单请求期限。caller cancellation 优先于总 deadline。publisher 的每个本地/网络 await 及父 helper 恢复都复核中断状态。`settle()` 关闭新请求并 drain 已接受操作，然后等待所持 B settle；不取消其它服务。

结果 tagged union 包含 `confirmed`、`awaiting_explicit_publish`、`awaiting_explicit_prepare`、`cancelled` 和分阶段的 `outcome_unknown`。只把 GetRun 上精确的 HTTP 404 + `RESOURCE_DOES_NOT_EXIST` 映射为 `remote_missing`；普通失败为 `remote_unavailable`。本地安全错误只公开固定状态码，不透出 URL、磁盘路径、异常 cause 或远端错误正文。关闭后入口以 503 拒绝新操作。

## 设计取舍

- C3 组合真实 0039/A/B/C1/C2/0040 模块，不复制 HTTP 客户端或 C2 持久化逻辑；测试使用自有临时目录和自有 loopback faux，正常路径先真实调用 B `prepare()` 建立关联，再清空 faux 请求计数。
- 首次发布只允许 active、RUNNING 且未结束的 run；已有 claim 的只读恢复可以接受 lifecycle active 的终态 run，不发送 `UpdateRun()`。
- `LogBatch` ack 与读回确认分开。读回验证八个 C params 和两个 key 的完整 history 后才调用 C2 `confirm()`；证据只代表本次有限观察。
- 遇确定 history/params 冲突可提前返回，不为消耗预算强行读取余页。外部写者并发期间没有 GetRun 与 history 的共同 snapshot，也没有全局原子保证。
- 组合 20 页/2000 条预算的累计越界分支受固定上游单页限制、两个 key 与每遍历页数约束，未被伪造输入命中。测试里的 101 条单页由 0040 的 100 条 wire 上限拒绝，不能说成 C3 的累计预算已实测。
- `writeEffect=none` 测试通过局部 prototype 故障注入，并明确是测试故障注入；真实取消在 claim 后、POST 前也证明永久 claim 不重授且远端零 POST。它不证明真实 0040 adapter 会从合法 payload 自然产生原生 `none` 错误。
- 采用 30 秒 deadline、5 秒请求 deadline、固定历史预算和一次发送，不新增 clock、transport、runtime 参数或依赖。

## 真实源码与关键符号

| 文件 | 关键符号与职责 |
| --- | --- |
| [mlflow-result-publication.ts](../../packages/personal-web/src/ml/evaluation/mlflow-result-publication.ts) | `MlflowResultPublisher`（第 98 行）；公开 `publish()` / `reconcile()` / `settle()`（115–125）；`readBinding()`（182）核对 A、0039、C1 与 C2；`publishMissing()`（243）执行预检、claim 与唯一 LogBatch；`verifyClaimState()` / `verifyRemoteAfterWrite()`（281、310）恢复和发送后读回；`readHistory()` / `readHistories()`（451、465）分页预算与 tuple 次数；`createContext()` / `interruption()`（515、540）捕获输入与 cancellation/deadline；`runIdentityReason()`、`paramsConflict()`、`sameMetric()`（547、575、591）逐字段检查。 |
| [mlflow-result-publication.test.ts](../../packages/personal-web/test/mlflow-result-publication.test.ts) | `seedLinkedFixture()`（251）用真实 0039/B prepare 与 loopback faux；30 个 Node 顶层测试从第 410 行起，覆盖成功/只读恢复、绑定、history、取消、deadline、settle、并发与不重发。 |
| [mlflow-run-preparation.ts（0042）](../../packages/personal-web/src/ml/evaluation/mlflow-run-preparation.ts) | `MlflowRunPreparer.reconcile()`提供 C3 只读恢复；C3 不调用 `prepare()`。 |
| [mlflow-result-store.ts（0044）](../../packages/personal-web/src/ml/evaluation/mlflow-result-store.ts) | `MlflowResultStore.read()` / `claim()` / `confirm()`提供本地永久 claim 与调用层 receipt；首次发送授权只来自 `first_claim`。 |
| [mlflow-tracking-client.ts（0040）](../../packages/personal-web/src/ml/evaluation/mlflow-tracking-client.ts) | `getRun()`、`getMetricHistoryPage()`、`logBatch()`使用固定 5 秒请求语义及单页 wire 限制。 |
| [边界研究](../research/2026-12-10-mlflow-result-publication-boundaries.md) | 固定 MLflow `v3.18.0` / `ba41106d110b67096384da12b6b85473457598db`。LogBatch 可能部分写入；FileStore 和 SQL store 的具体实现不同，不把 SQL 对相同 tuple 的实现行为推广为通用重试保证。 |

## 已执行验证与归属

- 最终源码 SHA-256：`3C56714AB4BE43192503A841A1A430D73F126010646DCFD7C83C236C90C435FF`（26,256 bytes）。最终测试 SHA-256：`C1678F24ADA1E6EABE6DBC28C72890F9A1F4B7396A36168331FF555A7F6A3CAB`（53,729 bytes）。
- 作者最终在 `D:\Python_Projects\Agent\packages\personal-web` 执行 `node --test test/mlflow-result-publication.test.ts`：30/30 EXIT0。覆盖包含同 tick 双 publish 的 `LogBatch <= 1`、坏 ack/部分 503/单请求 timeout 后只读、跨页/空页 token/重复 tuple/冲突、接受后输入修改、取消边界与 caller 优先、30 秒总期限和双 gate `settle()`。
- 作者在仓库根执行 `npm run check` EXIT0；最终 `Checked 2915 files ... No fixes applied`。原始 stdout/stderr/meta、全部实现阶段与失败 RED 按字节归档于[验证 README](../validation/2026-12-11-mlflow-result-publication/README.md)，对应逐文件映射与 hash 在[mapping manifest](../validation/2026-12-11-mlflow-result-publication/mapping-manifest.json)。
- SOURCE SPEC 与独立 QUALITY 对最终双 SHA 最终 PASS；该审查由 root 记录，作者没有在本知识交接轮重跑测试或 check。
- root 于2026-12-12全文复读本卡与验证README，独立只读核对23阶段69份原始文件及副本的字节、长度和双SHA，全部一致；两份冻结源码身份也一致，30个本地文档链接存在。该操作只核验文件，不执行publisher、测试、check或平台请求。

## 常见失败模式

- 把 HTTP 503、timeout 或坏 ack 当成远端没有写入，再发送整批；这样可能重复追加已经成功的 metric。
- 用 GetRun 最新 metric 替代完整 history，或把重复 tuple 先放进 Set；会掩盖远端已有重复记录。
- 把空 history page 当作末页；只看 `next_page_token === null` 才能判定完整结束。
- 把 C2 `confirmed` 当作远端当前事实；receipt 是本地调用层记录，每次显式恢复仍需 fresh GetRun 与 history。
- 通过 `reconcile()` 自动建 experiment/run 或首次 claim；恢复路径必须保持只读，要求用户明确调用发布。
- 对首次写入接受已完成 run，或已有 claim 时又发送；新增发送只接受 RUNNING/end=null，所有已有 claim 都不重发。
- 把 101 条单页用例说成 C3 的 2000 条累计上限覆盖，或声称 GetRun 与 history 之间有共同 snapshot。
- 把被 wrapper 改时序的 promise 说成原生竞态证据；取消用例需要保留原 Promise、观察器和 signal witness。
- 把故障注入的 `writeEffect=none` 或实现阶段 `readRemoteRun` 失败说成真实上游回归；归档中保留 RED 原始记录并注明类别。

## 可学习点与可选练习

可以沿 `publishMissing()` 画出“本地 claim → LogBatch → fresh GetRun → history → receipt”的时间线，再与 `reconcile()` 的“本地状态 → fresh 网络读取 → 只读结果”对比。每个 await 返回后都检查什么，能解释取消时为什么 claim/receipt 可能已经存在。

可选练习，仅供学习，不是验收或开发前置：

1. 用“写入 accuracy 后 503”推演为什么整批重发可能形成重复，以及 C2 permanent claim 如何阻止同操作重放。
2. 比较一个空 page 且带 next token 与重复 tuple 的含义；分别说明继续翻页和返回冲突的条件。
3. 解释为什么已有 confirmed receipt 仍需 fresh GetRun 与完整 history。
4. 列出 `cancelled`、`write_unconfirmed`、`incomplete_history`、`result_conflict` 对本地 claim/receipt 各自意味着什么，哪些状态绝不自动重试。

## 未实现与未验范围

本模块没有接 Web route、浏览器控件或服务关闭钩子；这是下一步 Web 操作闭环的最小接线范围。没有真实 MLflow 服务调用、部署、凭据、inputs/工件上传、run 终态更新、容量上限实现、跨 run 比较或完整 E2 验收。C3 通过只证明自有 faux 下的固定 metrics/params 发布和有限 history 核对逻辑。
