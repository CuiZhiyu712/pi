# 0024：E1 稳定远端运行身份与 Opik experiment 准备

记录时间：2026-12-04（Asia/Shanghai）。**状态：完成（E1 Slice 3c-2a 远端身份与 experiment 准备组件；完整 Slice 3 与 E1 尚未完成）。独立 SPEC 与 quality 最终双 PASS，各自 93/93；quality 无 Critical/Important/Minor。完成日期：2026-12-04。** 本卡只记录本准备组件，不代表逐项结果写入、controller 接入或完整 E1 已完成。前置知识：0018–0022；本地 run 与 lease、固定数据集 snapshot、永久写入 claim、AbortSignal、Opik GET/POST 和不可变文件。

后续修复记录（2026-12-05）：已修复 prepare 中 await helper 返回后、首次持久化 claim 前的取消微任务间隙，并通过 SPEC/quality 和根复验。原组件完成日期仍为2026-12-04；本次不代表 controller 接入或完整 E1 完成。

## 问题与具体轨迹

本地 run 已有 snapshot、run ID 和恢复记录，但每次临时生成 experiment ID 会让“Opik 已创建、响应丢失”后的恢复失去稳定目标。另一个问题是 3b receipt 快路径只核本地 snapshot；固定 version ID/hash 若在 Opik 中仍指向变化的数据，仅相信旧 receipt 会把已变更数据送入实验。

期望轨迹是：持有原 run-store lease 的调用读取本地 snapshot，先固定远端 experiment 和逐样本资源 ID，再 GET 同一个 Opik version 的完整内容并与本地 snapshot hash 比较。之后以永久 claim 限制 experiment POST 只发生一次，并在 GET 逐字段核对后写本地 confirmation。若 POST 后断线，后续只能按原 experiment ID 读回核对；404 不释放 claim，也不授权重发。

## 核心概念与数据流

- **Run lease capability**：`EvaluationRunStore.acquireLease()` 返回的对象被创建它的 store 实例保存在 `WeakSet` 中。`readOwned(runId, lease)` 拒绝伪造对象、错误 runId 或其他 store 实例的 lease。lease 不经 HTTP 传递；磁盘上看到 `.lease` 文件本身也不等于当前调用者持有能力。
- **不可变 remote intent**：每个 run 在 `platforms/opik/evaluations/remote-runs/<runId>.json` 固定一份映射，绑定原 `createdAt`/`deadlineAt`、snapshot ID/content hash、目标、dataset/project/version、runner/evaluator、experiment ID/name 与有序 item ID 映射。experiment、trace 和 experiment-item ID 使用 UUIDv7；样本文本、gold、模型输出和凭据不复制进去。run ID 本身可为既有 UUIDv4。每条最多 256 KiB，以同目录临时文件加 hard link 原子占位，权限 mode 请求为目录 `0700`、文件 `0600`。
- **prepare**：`EvaluationExperimentPreparer.readContext()` 验证同实例 lease、run 与本地 snapshot 完整绑定、服务端目标及原始活跃 deadline；deadline 不续期，并与调用方 signal 合并。然后保存或复用 remote intent；用单个有界 GET operation 重新核 dataset/project、明确选择的 version ID/hash、分页 item 数和全部 snapshot 内容。共享 `assertEvaluationSnapshotMatches()` 通过已有 `prepareSnapshot()` 重新生成 snapshot identity/content hash，只比较内容，不覆盖本地 snapshot 文件。只有新鲜度核对通过后才读取 experiment 和 claim。
- **一次 experiment 创建**：claim descriptor 把 `experiment_create`、run owner、target、稳定 experiment ID 和 payload hash 绑定。首次 `claim()` 才可能返回 `first_claim` 并允许一次 POST；相同 experiment 已存在且逐字段匹配时可创建/确认本地 claim 而不 POST。POST 后必须 GET 并核对 `id`、name、dataset/project/version、由本项目拥有的 metadata 字段和合法 status；201/Location 本身不算确认。响应未知时返回 `outcome_unknown`，永久 claim 和原 ID 保留。
- **reconcile**：有 intent 时只 GET 稳定 experiment ID，能在旧 deadline 之后执行，但仍需要明确的 AbortSignal 与 bounded GET。缺 intent 返回 `awaiting_explicit_prepare`，不发网络请求、不生成 ID。已有 claim 且远端仍 404 返回 `outcome_unknown`；从未 claim 且 404 返回 `awaiting_explicit_prepare`。对象匹配后可写本地 claim/confirmation，但不会 POST、PUT、PATCH 或调用 runner。`confirmed` 只表示该 experiment 的读回已核对；不表示固定 version 当前仍新鲜，也不表示可以启动 runner。

本准备器本身只建立或核对 experiment，不调用 Pi/provider、不写 trace/score/experiment item，也不终结 experiment 或触发比较/UI。首次验收时 controller 尚未接入；3c-2c 后 controller 在 source 层通过 tagged lifecycle 调用 preparer，但构造点仍仅在 tests，没有产品 integration/HTTP/UI。

## 设计取舍与外部边界

- remote intent 与永久 write claim 分开：intent 解决“重启后 ID 是什么”，claim 解决“是否已经消费这次发送许可”。claim store 的 `confirm()` 只落本地 marker，不证明 Opik 正确；本 preparer 必须先完成远端 GET 逐字段核对。
- 复用 `write-claims.ts` 的 `claim(descriptor)` 检查已有 claim。operation ID 仅按 kind 与 owner 计算，target/resource ID/payload hash 不在 operation ID 中；必须再比对完整 descriptor，不能把 owner 相同误认为写入内容相同。已存在 claim 的 descriptor 冲突时报错，不增加许可。
- signal 可能在 `confirm()` 已完成的 await 期间到达。marker 不回滚，但后续必须再检查 active signal，不能在取消后返回 `prepared` 或 `confirmed`。新增屏障覆盖 prepare 新建对象、prepare 已有对象、reconcile 已有对象三条确认路径。
- 三个 caller guard 分别在对应 helper await 返回后同步重查 active signal，避免 helper 内部检查与调用者恢复之间的微任务窗口。首次 claim 前取消会留下零 write claim、零 POST，但保留既有 remote intent；使用新的有效 signal 可以首次 POST 一次。claim 后取消则保留永久 claim 并返回 unknown，不清 claim、不授权重发。已确认对象的快路径在返回前直接检查 signal，不需要再增加独立用例。
- 固定 Opik 2.3.9 源码审计 checkout HEAD `e74191da38197bbc47c24947736e99ed5c9de5f6`。`ExperimentService.create` 的 DTO 以 dataset name/project 为输入并在服务端解析 dataset；服务没有由客户端控制的跨请求原子事务。开启 dataset-versioning 时，版本 GET 会检查 flag，但 flag 可能在后续 POST 前变化，GET 不能封存版本。关闭 flag 时 experiment 创建分支会跳过 version 解析，即使请求带 `dataset_version_id` 也可能保存它。因此客户端重新读版本与 experiment 是必要校验，但不是服务端事务或不可变锁。
- Opik 对已有 experiment ID 的重复 POST 可能仍返回 201/Location，却不替换旧 body；所以创建后 GET 是必须的。不能称为“原子封存 experiment/version”。Location 反向代理 origin 风险仍是静态审计推断，未真实服务验证；没有放宽客户端校验。
- hard link、`0700/0600` 与单进程/同目录测试不证明 Windows DACL、跨主机锁、管理员无法删除、`fsync` 或断电级持久性。没有真实 Opik 写入或服务语义验证。

## 真实源码路径与关键符号

- [remote-run-store.ts](../../packages/personal-web/src/evaluation/remote-run-store.ts)：`EvaluationRemoteRunIntent`、`EvaluationRemoteRunStore.createIntent/readIntent()`、`validateRunSnapshotBinding()`、`publishImmutable()`；保存固定身份与 UUIDv7 资源映射。
- [experiment-preparation.ts](../../packages/personal-web/src/evaluation/experiment-preparation.ts)：`EvaluationExperimentPreparer.prepare()/reconcile()`、`readContext()`、`assertFreshSnapshot()`、`assertExperimentMatches()`、`experimentCreateDescriptor()`；执行准备、只读核对、claim 和确认顺序。
- [snapshot-store.ts](../../packages/personal-web/src/evaluation/snapshot-store.ts)：`assertEvaluationSnapshotMatches()`、`prepareSnapshot()`、`hashContent()`；在不发布/覆写文件的情况下复用同一 snapshot 编码、校验和 SHA-256。
- [opik-evaluation.ts](../../packages/personal-web/src/platforms/opik-evaluation.ts)：`createOpikReadOperation(target, signal?)` 与 `BoundedOpikReadOperation.request()/readJson()`；每请求 5 秒、每 operation 60 秒/80 请求、响应 4 MiB，并将调用者取消传播到 fetch 与流式 body 读取。
- [write-claims.ts](../../packages/personal-web/src/evaluation/write-claims.ts)：`EvaluationWriteDescriptor`、`EvaluationWriteClaimStore.claim/read/confirm()`、`assertSameDescriptor()`；`confirm()` 只记本地 marker。
- 相邻模式：[publication.ts](../../packages/personal-web/src/evaluation/publication.ts) 的 `ensureDataset()` 和 `publishItems()` 在 claim/confirm await 后重新检查 signal；[run-store.ts](../../packages/personal-web/src/evaluation/run-store.ts) 的 `readOwned()` 检查同实例 lease capability。
- 定向测试：[evaluation-remote-run-store.test.ts](../../packages/personal-web/test/evaluation-remote-run-store.test.ts)、[evaluation-experiment-preparation.test.ts](../../packages/personal-web/test/evaluation-experiment-preparation.test.ts)、[evaluation-dataset.test.ts](../../packages/personal-web/test/evaluation-dataset.test.ts)。
- 固定服务依据：[Opik experiment source audit](../research/2026-12-04-opik-experiment-source-audit.md)；实现范围与验收计划：[3c-2a 计划](../superpowers/plans/2026-12-04-opik-experiment-preparation.md)。

## 已执行验证与当前状态

- 修复前的七文件版本曾通过 88/88 定向测试和作者完整 check；这只是历史基线，SPEC 后续找到两项缺口，因此不能当作当前修复验收。
- SPEC 指出已有 claim 路径没有把本次 descriptor 的 target/resource ID/payload hash 与 claim 比较；还指出 `confirm()` await 期间取消，代码仍可能返回成功。唯一实施者只改 `experiment-preparation.ts` 和对应测试：任何非 missing claim 都调用 `claim(descriptor)` 作身份断言，不授新发送许可；三个 confirm await 后再检查 active signal。确认文件若已落盘会保留，取消不删除 claim/marker。
- 修复新增测试先在旧代码上 RED：12 pass、5 fail；目标修复后 17/17。claim 回归覆盖 prepare/reconcile × 已确认/unknown 404 四条路径，但每项同时改变 target、resource ID 和 payload hash；它们不是三个字段各自独立的用例。取消屏障分别覆盖 prepare 新建 experiment、prepare 已存在 experiment 和 reconcile 已存在 experiment，确认完成且取消后不得返回成功。
- 实施者修复后完整 `npm run check` session 85757 exit 0，Biome 检查 2,870 个文件、52 秒；唯一 `Fixed 1` 是测试 import 排序，之后又复跑 93/93。独立规格代理最终 SPEC PASS，完整审查七个目标文件并独立运行五文件回归 93/93 exit 0，冻结源码 hash 一致。独立 quality 最终 PASS，审查七个目标文件及相关 siblings，独立五文件回归 93/93，无 Critical/Important/Minor。
- 根独立五文件定向复跑 session 12925 exit 0、93/93、29.28 秒（dataset 30、preparer 17、remote store 7、publication 32、publication store 7）；根完整 `npm run check` session 52815 exit 0，Biome 2,870 个文件、62 秒、No fixes applied，完整检查链结束，既有 npm 配置 warnings 保留。源码没有新 build/dist。
- 本组件初次验收日期为2026-12-04；没有真实Opik写入或真实provider调用，未启停真实平台服务，未运行`npm test`或build。测试使用随机loopback faux HTTP和TEMP。初次验收时逐项结果组件与controller挂接尚未完成，之后publisher独立通过验收（见[0025](0025-opik-run-item-results.md)），controller lifecycle source-only组件于2026-12-05通过验收（见[0026](0026-evaluation-controller-lifecycle.md)）。controller在source层调用此preparer，但构造点仍仅在tests，无产品integration/HTTP/UI。experiment终态、comparison、Slice 4、真实E1远端写入与完整E1仍未完成。
- 2026-12-05 后续取消修复：SPEC 18/18 exit 0（3.975 秒），quality 18/18 exit 0（3.79 秒、无发现）；根独立七文件回归 131/131、session 16253、exit 0（29.91 秒）。根完整 `npm run check` session 20663 exit 0，Biome 2,872 files/43s/No fixes applied，完整检查链通过，保留既有 npm 配置 warnings。正式 RED→GREEN 为旧实现 231ms、修复后 238ms；首轮因测试计数断言错误得到的结果不计有效 RED。当前源码 SHA-256：`B43F3C256116571967C0C797AC001C1BDCDD19DFF606BB903CA291204139F5D8`；对应测试 SHA-256：`C2A72DAF54FA19FD7A7D47F1EEDBB1C3DB369FBFBDE681E2F908410F7F1D01BE`。旧 6CAE 探针是修复前证据；完整前后记录见[controller hooks 审计](../research/2026-12-04-evaluation-controller-hooks-audit.md)。

## 常见失败模式

- POST timeout/断连后将 404 当作“从未写入”，删除 claim、换 ID 或重发。远端可能已创建对象；应保留原 descriptor 与 unknown 状态，只做显式只读 reconcile。
- 把同一个 operation ID 当成 descriptor 内容相同。claim ID 不包括 target/resource/payload hash；已有记录必须经 `claim(descriptor)` 的逐字段冲突检查。
- 把 201/Location、旧 receipt、experiment `confirmed` 或 version hash 当作远端当前内容锁。必须先读取该明确 version 的完整 draft并比对本地 hash；reconcile 本身不刷新 version 内容。
- 在 `confirm()` await 期间发生 abort 后仍返回 `prepared`。本地 marker 是不可变证据，取消不会删掉它；返回前仍需检查 signal。
- 在 helper 做完内部检查后、caller 的 continuation 恢复前取消，仍继续创建 claim。当前 caller 在 await 返回后同步重查 signal；claim 前取消保持零 claim/零 POST，claim 后取消保留 unknown 和既有 claim。
- 把 deadline 延期到重试时间、把 reconcile 当成可运行的新准备，或让 terminal experiment 变回 running。prepare 使用原 deadline；reconcile 只报告实际合法 status，不 PATCH。
- 把同目录 hard link 和文件 mode 说成跨进程/断电/Windows ACL 保证，或把 faux 测试说成真实 Opik/API 联调。
- 将“experiment 已准备”说成已运行 Pi、已写入真实 Opik trace/score/item 或完成 experiment 终态与 comparison。controller source层挂接已在3c-2c单独验收，但目前构造点仍仅在tests，没有产品integration/HTTP/UI。

## 可学习点与可选练习

可学习“本地稳定身份”和“一次性远端发送许可”是两个不同问题；operation ID 与完整 descriptor 的职责边界；HTTP mutation 的 unknown 状态；墙上时间 deadline 与 GET 核对新鲜度；AbortSignal 如何穿过 fetch 和响应 body；不可变 marker 如何在取消后保留事实。

可选练习：只在本地 faux fixture 中丢弃 experiment POST 响应，观察相同 ID 的 `reconcile()` 可在只 GET 的情况下确认，GET 仍 404 时一直保持 unknown 且 POST 计数为 1；再把 descriptor 的 target/resource ID/payload hash 一起改掉，确认旧 claim 报冲突。练习不是日课，也不构成工程验收条件。

## 后续复用：只读比较服务

2026-12-06，`assertExperimentMatches()` 增加公开导出与一行文档注释，原校验逻辑和 `EvaluationExperimentPreparer` 行为不变。新的 [0031 只读比较读取服务](0031-evaluation-comparison-read-service.md) 复用此 validator 检查 GET 到的父 experiment 身份、owned metadata 与合法 status；服务不调用本 preparer 的 `reconcile()`，因为该流程可能写本地 claim/confirmation marker。这里原有的实现与历史验证记录保持不变。
