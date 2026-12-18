# 0021：Opik 手工任务集发布与固定版本读回

记录日期：2026-12-04（Asia/Shanghai）。**状态：完成（E1 Slice 3b 子模块；完整 Slice 3 与 E1 未完成）。完成日期：2026-12-04。** 修复后 spec 与 quality 独立最终复核均 PASS；spec 65/65（18.2 秒，0 fail/skip），quality 65/65，原两项 Important 关闭且无新增 Critical/Important。根组合测试 65/65：`evaluation-dataset.test.ts` 26、`evaluation-publication-store.test.ts` 7、`evaluation-publication.test.ts` 32（session 50909，exit 0）。根完整 `npm run check` session 13004 exit 0，Biome 检查 2,866 个文件、41 秒、No fixes applied，完整检查链结束。修复前的 55/55、完整 check session 15676 与旧 spec PASS 均为历史证据。前置知识：0018、0019、0020；Opik 固定版本读取、SHA-256、UUIDv7、原子文件发布、AbortSignal。

本卡只记录 Slice 3b 的 task-set 发布与只读核对基础，不代表完整 Slice 3 或 E1 完成。没有新建 `dist/`、没有真实 Opik 写入、未接产品 HTTP/UI，也没有运行 Pi/provider 或 experiment/trace/score。

## 问题与方案

本地手工 task set 只有本地身份，尚不能作为 Opik 固定版本运行。创建远端数据集并 PUT items 后，即使 API 返回 204，ClickHouse 异步写入也可能只显示部分行；另外，items 请求小于 8 MiB，并不代表包含重复 data/validation 的本地 snapshot 也能落盘。具体例子是 200 项、每项 input 与 expected 各 1,800 个 NUL 字符：请求约 4.4 MB，snapshot 约 8.7 MB；远端写入可完成，但本地 snapshot 会超过 8 MiB 上限。

例如本地 task set 有两行，Opik 先返回一个只有一行的版本。如果直接把这份返回值写成不可变本地 snapshot，之后完整数据即使出现，也会和同一版本身份下已经固定的 snapshot 冲突。Slice 3b 把流程拆成“本地容量预检、远端 mutation、完整读回比对、再发布 snapshot”：数量、row ID、source、sample ID、input 和人工 expected 全部匹配前，不写 snapshot 或 receipt。首次远端 claim 前也要确认最终 snapshot 容量可容纳；已 claim 的 mutation 结果不明时只读核对，不能再发送一次。

## 核心概念与数据流

### 稳定发布意图

`EvaluationTaskSetPublicationStore.createIntent()` 在远端 mutation 前，为 task set 保存不可变的目标和资源 ID：normalized target、精确 project ID/name、dataset UUIDv7/name、创建时间，以及按本地 sample 顺序生成的 row UUIDv7 列表。`taskSetId` 同时是内容 hash；数组下标把 sample 和 row ID 绑定，不把 sample 文本或 gold answer 复制进意图文件。

dataset 名为 `pa-eval-<完整 taskSetId>`，description 为 `personal-agent:task-set:v1:<taskSetId>`。原始 task-set name 只留在本地。一个 task set 绑定一个 target/project；改变目的地会冲突，不会再生成一组 ID。两个 store 竞争时，同目录临时文件以 `wx` 创建并 hard link 发布；获胜者的 ID 映射供另一个实例复用。

意图和完成 receipt 存在 `platforms/opik/evaluations/publications/`，不混入 run history。记录上限 256 KiB，创建时请求目录 `0700`、文件 `0600`；解析时检查精确 schema、绑定、ID、时间、文件类型及大小。这里的 mode 是权限请求，不是 Windows DACL 安全保证；实现也没有 `fsync`，不能承诺断电级持久性。

### 发布流程

1. `EvaluationTaskSetPublisher` 接收已保存的 `taskSetId`、服务端提供的 target/projectName 和 AbortSignal。读取并验证本地 task set；不接收浏览器提供的 URL、Opik wire JSON 或文件路径。
2. 通过 `POST /projects/retrieve` 精确查询既有 project。该 POST 是只读查询；404 停止，不自动创建 project。随后创建或读取稳定发布意图。
3. 在首次远端 claim/mutation 之前检查 items request JSON 和 snapshot 容量。`assertEvaluationSnapshotFits()` 用占位 version UUID（36 字符）与 hash（8 字符）估算固定 Opik identity 下的 snapshot；占位值不持久化，也不发送到远端。请求或估算 snapshot 超过 8 MiB 时，在 `dataset_create` 与 `dataset_items` 任一首次 claim 之前失败。
4. GET 稳定 dataset ID。已存在对象必须逐字段匹配意图。若不存在，只有首次 `dataset_create` claim 可以 POST；成功后 GET 核对，再写本地 confirmation。匹配的 dataset GET 与 claim-store read 完成后、新建 dataset GET 读回后且 confirmation 前都检查 AbortSignal。状态不明时保留 claim，不因 404、超时或断连重发。
5. 生成一批 1–200 条 SDK items：每条包含稳定 row ID、`source: "sdk"` 和 `{sample_id, input, expected_output}`。之后只有首次 `dataset_items` claim 可以 PUT 一次。claim 读取/落盘后和 confirmation 后检查 AbortSignal；取消不删除已落盘 claim。
6. 使用既有 bounded GET operation 读取版本列表，必须得到唯一固定版本；不选 `latest`，不绕过 versioning。之后通过 version ID/hash 读取完整 item draft。沿用每次请求 5 秒、只读 preflight 总计 60 秒/80 请求、最多 200 items、25 条分页及 4 MiB response 限制。
7. `assertDraftMatchesTaskSet()` 在 snapshot 发布前检查 dataset/project/version 身份、item 数、全部 row ID、`source` 和 data 的精确字段/值。使用已保存的 row-ID 映射，不依赖 Opik 分页顺序。缺行、多行、重复/错误 ID、字段缺失/额外、内容改变、非 SDK source 或任何非 null trace/span metadata 都拒绝。
8. 完整匹配后确认 item claim，再由 `EvaluationSnapshotStore.publish()` 保存本地不可变 snapshot，最后写 receipt。实际 publish 会用真实 version identity 再做一次完整 8 MiB 检查。匹配 dataset/claim 读取后、新建 dataset 读回后且 confirmation 前、items claim 与 confirmation 完成后、snapshot 完成后且 receipt 写入前检查取消；已保存的 claim/snapshot 不回滚，receipt 提交后即为成功点，之后才到达的 abort 不撤销成功。receipt 只引用已读回的 dataset/project/version、snapshot ID/content hash 和相同 row 映射，不再保存第二份样本内容或凭据。

容量预检与实际 snapshot 发布共用 `snapshot-store.ts` 的 `prepareSnapshot()`：前者只计算并返回 UTF-8 序列化字节数，后者以同一序列化和校验路径写文件。容量草稿用固定 Opik version UUID/hash 的长度；普通 faux 的 hash 仍为 25 字符，通用 opaque GET 也未改变。该估算不保证异常远端 metadata 的长度也可保存，真实 `publish()` 会按实际 identity 再检查并拒绝超限内容。

固定版 Opik 的 `NON_NULL` 序列化会省略 SDK item 的空 `trace_id` / `span_id`。读取时缺字段和显式 `null` 都代表未关联，均接受；任何非 null 值仍拒绝。正常 faux 响应也省略这两个键，测试另覆盖只省略其中一个和显式 null，避免只测试“原样回显 PUT 的 null”。

### 显式只读恢复与 receipt

`reconcile()` 只做远端读取并保存本地核对 marker/snapshot/receipt，不创建远端资源、不发送 dataset-create POST、items PUT 或 PATCH，也不运行 provider。它仍使用语义上只读的 `POST /projects/retrieve` 精确查项目。远端资源缺失且尚无 claim 时，它报告 `awaiting_explicit_publish`；已有 claim 的写入结果不明时报告 `outcome_unknown`。远端对象若已存在且完全匹配，可只建立本地 claim/confirmation，不重发 mutation。

重复 `publish()` 若已找到 receipt，会读取本地 snapshot 并核对 receipt 与 snapshot 的内容身份后返回。这个 fast path 不重新读取 Opik，因此不证明远端当前仍新鲜或未变；后续 3c 启动 run 前必须重新读取固定远端版本并核对内容。

## 具体失败轨迹

### 204 后只读到部分 items

```text
task set 有 2 行
  → POST dataset，GET 核对 dataset
  → 保存 dataset_items claim，只 PUT 一次（204）
  → 版本可见，但 items_total/readback 只有 1 行
  → draft 与 task set 数量不符；不发布 snapshot/receipt，不确认 items claim
  → 后续 reconcile 重新 GET，看到同一版本的 2 行后逐项核对
  → 确认原 claim，发布 snapshot 与 receipt；PUT 仍只有 1 次
```

另一个 faux 场景让 items PUT 已落远端但响应断开。首次返回 `outcome_unknown`；恢复后 GET 到完全匹配的版本即可完成，不重发 PUT。若 PUT 后响应断开且 GET 仍为 404，claim 继续 unknown；再次 publish 也不重发。HTTP 204 或其后的短暂 404 都不是“远端一定完整”或“首次写入未发生”的证据。

dataset POST 也分别模拟“服务端已保存后断开”和“尚未保存就断开”。前一种恢复会读到并核对 dataset，然后等待显式发布 items；后一种即使 GET 仍为 404 也继续返回 unknown，POST 计数保持 1。

## 设计取舍与实现边界

- 本地 task set 保存人工填写的 expected。远端 items 只映射这些字段；不从 D1 `{export_id,payload}`、历史 output 或 trace 推导 gold。
- dataset/project/row/version 身份逐字段绑定。对不匹配的项目、目标、remote dataset、版本、分页计数或数据直接报错；不选 `latest`，不做部分 items 补写，不换 ID。
- `version_hash` 是 Opik version UUID 的末 8 位选择符，不是内容哈希或不可变锁。Opik 可以在同一版本身份下继续改变 items；snapshot 的 SHA-256 只保护本地文件内容。
- 永久 `EvaluationWriteClaimStore` 标记一次发送许可。claim store 本身只读写本地文件，不联网；claim 后发生网络错误、取消或 404 均不能自动重发；`confirm()` 只在本地记 marker，不验证远端。远端正确性来自 publication 层先完成的逐字段读回。
- `assertEvaluationSnapshotFits(draft)` 复用 `prepareSnapshot()` 进行本地纯容量预检，返回 snapshot 的 UTF-8 字节数；它不写文件、不 claim、不联网。发布流程在任何 dataset/item 首次 claim 之前先用容量草稿检查，真正 snapshot publish 仍以远端读到的真实 version identity 再检查。容量草稿按固定 Opik UUID 末 8 位构造 hash 占位值；若异常远端 metadata 长于该形状，预检不构成可保存保证，真实 publish 会拒绝超限。
- 发布包只负责本地 task-set 的 dataset/items 创建、版本读回和快照/receipt。它不连接 run controller，不创建 experiment/trace/score，不提供 HTTP/UI，不进行 comparison，也不启动 provider。
- `0700`/`0600` 只作为创建 mode 请求；存储没有断电 fsync 保证。并发测试在同一进程的多个 store/publisher 实例间进行，不是多 OS 进程或真实 kill/restart 测试。

## 真实源码路径与关键符号

- `packages/personal-web/src/evaluation/publication-store.ts`：`EvaluationTaskSetPublicationIntent`、`EvaluationTaskSetPublicationReceipt`、`EvaluationTaskSetPublicationStore.createIntent/readIntent/createReceipt/readReceipt()`；`evaluationPublicationDatasetName()`、`evaluationPublicationDatasetDescription()`；严格记录解析和 `publishImmutable()`。
- `packages/personal-web/src/evaluation/publication.ts`：`EvaluationTaskSetPublisher.publish()/reconcile()`；`ensureDataset()`、`publishItems()`；`assertRequestSize()` 和 `assertDraftMatchesTaskSet()`；`EvaluationTaskSetPublicationResult` 区分 `published`、`awaiting_explicit_publish` 与 `outcome_unknown`。
- `packages/personal-web/src/evaluation/snapshot-store.ts`：`assertEvaluationSnapshotFits(draft)` 与 `EvaluationSnapshotStore.publish()` 共用 `prepareSnapshot()`；容量预检返回 UTF-8 字节数，实际发布仍按真实身份重新验证和检查 8 MiB。
- `packages/personal-web/src/evaluation/dataset.ts`：`EvaluationDatasetSnapshotDraftRead`、`readEvaluationSnapshotDraft()`、`readEvaluationDatasetIdentity()`、`readEvaluationVersions()`；snapshot draft 与本地 snapshot publication 分开。
- `packages/personal-web/test/evaluation-publication-store.test.ts`：同进程 intent/receipt 竞争、sample-order row ID、receipt 依赖已有 snapshot、孤立/篡改/超限记录、目的地绑定、非文件路径和 taskSetId 路径遍历。
- `packages/personal-web/test/evaluation-publication.test.ts`：faux Opik 正常发布、只读 reconcile、丢响应/unknown、并发 publisher、部分读回、内容漂移、取消边界、请求大小和 wire DTO 核对。
- `packages/personal-web/test/evaluation-dataset.test.ts`：固定版本分页与上限、draft 读取不发布 snapshot、版本/项目/item/schema 验证、snapshot 不可变与网络边界。
- 固定版本依据：[Opik 2.3.9 写入核对](../research/2026-12-03-opik-write-source-audit.md)；Slice 3a 前置：[知识卡0020](0020-opik-evaluation-claims.md)。

## 已执行验证与当前状态

- 修复后根定向测试 65/65：`evaluation-dataset.test.ts` 26、`evaluation-publication-store.test.ts` 7、`evaluation-publication.test.ts` 32（session 50909，exit 0）。测试使用随机 loopback faux server 和 TEMP；不是实际 Opik 服务验收。
- 修复后根完整 `npm run check` session 13004 exit 0；Biome 检查 2,866 个文件、41 秒、No fixes applied，完整检查链结束。未在本卡重复运行测试或 check。
- 修复前历史证据：55/55（dataset 25、store 7、publication 23）、完整 check session 15676 exit 0（Biome 2,866 文件、44 秒）、spec PASS。它们不替代当前修复后的最终复核。
- 根首次误以 Vitest 运行这组 `node:test` 测试，Vitest 收集到 0 项并 exit 1；随后改用 Node test runner 完整运行。首次结果是测试运行器不匹配，不是产品用例失败。
- 首次固定版本 NON_NULL 回归曾实际 RED：旧读取校验拒绝 Opik 序列化时省略的空 trace/span 字段；修正后接受“省略或 null”，仍拒绝任何非 null 值。较早的取消回归也曾实际 RED：dataset GET 返回 404 后，claim-store `read()` 返回 missing；测试在该读取返回后暂停并 abort，旧路径恢复后仍消耗首次 claim。修正后在创建 claim 前重查 signal，不写 mutation、不落 claim。这两项更早的修复已包含在修前 55/55 的测试版本中。
- 本轮修复的真实 RED 记录：publication 组首次补测为 24 pass/4 fail，四项分别是 snapshot 容量预检、匹配的 dataset GET 与 claim-store read 后取消、等待 item claim 时取消、item confirmation 后取消。新增的“新建 dataset GET 读回后取消、confirmation 前停止”用例首次独立运行 1 fail（confirmation 计数 1，预期 0），修复后通过。普通 200 行发布是24 pass/4 fail中已明确通过的一项。已有 claim 返回后取消、snapshot 后取消、receipt 后取消及 helper 容量边界属于最终覆盖证据；未单独核实这些用例在旧实现下的结果，因此不称为旧码 RED 或 GREEN（helper API 在旧实现中尚不存在）。
- 当前修复的具体结果：请求和 snapshot 序列化大小都在任一 `dataset_create` / `dataset_items` 首次 claim 前检查；取消检查覆盖匹配 dataset GET 与 claim read 完成、新建 dataset GET 读回且 confirmation 前、items claim 后及 confirmation 后、snapshot 后及 receipt 写入前。已落盘 claim/snapshot 不删除，receipt 完整提交后即视为成功，晚到 abort 不撤销成功。
- 修复后 spec 与 quality 独立最终复核均 PASS，各自 65/65；当前子模块验收完成。3b 是 source-only 的本地编排与 faux HTTP 验证：未真实写入 Opik、未接 HTTP/UI、未新建 `dist/`，不代表完整 Slice 3 或 E1 完成。
- 未创建新的 `dist/`，没有调用真实 Opik 写入、5173/8081 服务、真实 provider 或收费模型；没有 E1 HTTP/UI、experiment/trace/score、comparison 或 3c 调度 hook。

## 常见失败模式

- 把 items PUT 的 204 当作完整数据已可读；只要版本 total、分页或任一 row 不闭合，就必须停在 draft 阶段。
- 容量预检用固定 Opik UUID/hash 长度估算；真实 snapshot 会再次检查，异常远端 metadata 仍可能导致实际 publish 因 8 MiB 上限失败。不能把容量预检当成远端 metadata 长度保证。
- 在首次读回为空/部分时写不可变 snapshot，导致同一身份以后无法正确发布完整内容。
- 把 read-after-write 404 当作未发送，或在 claim 后因取消、timeout、断连再发一次 mutation。
- 将 `reconcile()` 当作另一种 `publish()`，或认为它会补写从未 claim 的后续步骤。
- 在完整读回之后跨 await 写本地 claim/receipt，却不再次检查 AbortSignal；本实现已在关键 await 边界检查，但未来新增异步步骤也要遵守相同规则。
- 比较版本数组位置而非稳定 row IDs，或者序列化整个 JSON 后比较；字段名、行次序和协议 metadata 必须分别按合同校验。
- 把 receipt fast path 的本地 snapshot 核对说成远端 freshness check，或把 version hash 说成服务端内容锁。
- 把 faux loopback、同进程竞态和 POSIX mode 检查说成真实 Opik、OS 级并发、Windows ACL 或断电恢复证据。

## 可学习点与可选练习

可学习异步写入可见性、稳定逻辑 ID 与远端 ID、永久 claim 的 unknown 状态、不可变本地 snapshot，以及在副作用后读回核对再提交 receipt 的顺序。

可选练习：在 faux fixture 中先让两行 items 只可见一行，验证没有 snapshot；再恢复完整 rows 并用 `reconcile()` 完成，确认 PUT 计数仍为 1。另可令 items PUT 接受后断开响应，分别模拟 GET 到对象和持续 404，观察一个只读恢复成功、另一个持续 unknown。练习只在临时本地 faux 环境进行，不作为后续开发前置条件。
