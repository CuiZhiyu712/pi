# Opik 2.3.9 写入契约补充核对

日期：2026-12-03。这是固定源码证据，不是真实服务写入验收。只读代理核对 `D:/Python_Projects/Agent-platforms/opik` HEAD 为 `e74191da38197bbc47c24947736e99ed5c9de5f6`、分支 `codex/personal-integration`、工作区干净；无本地 tag。没有读取用户 profile/key/样本、访问运行服务、运行测试或修改该 checkout。

本记录补充 [E1 合同](2026-12-03-opik-evaluation-contract.md)，用于 [Slice3a 计划](../superpowers/plans/2026-12-03-opik-write-foundation.md)。下列路径均相对该固定 checkout 的 `apps/opik-backend/src/main/java/com/comet/opik/`。

## 项目与 dataset

- `api/resources/v1/priv/ProjectsResource.java` 的 retrieveProject 与 `domain/ProjectService.java` 的 retrieveByName：`POST /api/v1/private/projects/retrieve`，body `{name, include_stats?}`，200 返回 Project，404 不创建。它是只读精确查询；`GET /projects?name=...` 是不区分大小写的部分匹配分页。
- `api/Dataset.java`、`domain/DatasetService.java`：创建 dataset 可传 `project_id`，它优先于 `project_name`，且不以该字段自动创建项目。只传 project_name 可能创建项目。name 只有 NotBlank，无 DTO 显式最大长度；description 最多 255、project_name 最多 150 字符。显式 ID 要 UUIDv7，POST 成功 201 + Location，无 JSON body。GET by ID 核对 id/name/project_id。
- `api/DatasetItemBatch.java`、`api/DatasetItem.java`、`api/validation/SourceValidator.java`：PUT items batch 1–1000；SDK source 要 trace_id/span_id 为空、data 非空。稳定 item ID 必须 UUIDv7；本地任意 sampleId 应写 data.sample_id，不能直接当 row ID。显式 dataset_id 避免名称解析歧义。成功 204 不携带版本身份。
- 2026-12-04 规格复核补证：`OpikApplication.java:145` 对响应 ObjectMapper 配置 `JsonInclude.Include.NON_NULL`；`DatasetItem.java:43–44` 的 traceId/spanId 属于 Public view，SDK 未关联 trace/span 时 GET 可省略这些键。读取时“字段缺失”与显式 JSON null 都表示无关联，任何非 null 值仍拒绝。不能把写请求中的显式 null 原样回显的 faux 响应当作真实 GET 序列化行为。

## 服务端版本并非内容锁

- `domain/DatasetItemService.java` 的 save、mutateLatestVersionWithInsert、handleGroupedInsertion：版本功能开启且新 dataset 无版本时，首次 items 写入创建首版；已有版本且 batch_group_id 为空时，直接更新 latest 既有 version ID。非空 group 创建/复用该 group 版本。版本功能关闭时走 legacy 表。
- `domain/DatasetVersionService.java` 的 createVersionFromDelta 使用新 version UUID 调 CommitUtils.getCommit；后者取 UUID 字符串末 8 位。`version_hash` 是选择符，不是数据内容 hash。
- latest 同 ID/hash 下的样本和计数可以变化。没有 seal/immutable 标志，也没有通用 REST 创建版本操作。`DatasetVersionsResource` 提供 list/retrieve/hash/改描述标签/diff/restore 等。
- `domain/DatasetItemVersionDAO.java` 的 insertItems 注释明确指出 ClickHouse async insert 可在提交前返回；版本 metadata 随后进入 MySQL 事务。没有读可见性的 SLA，204 或版本页出现都不能当成 items 已完整可见。

本地 `EvaluationSnapshotStore` 另存内容 SHA-256；同一身份内容变化会拒绝覆盖旧 snapshot。这只保证本地不可变，不让远端版本不可变。发布后必须读 versions 与固定 hash items 并核对完整内容；不完整只能继续只读 reconcile，不能重发 PUT。

## experiment、trace 与 comparison

- `api/Experiment.java`、`domain/ExperimentService.java`、`domain/ExperimentDAO.java`、`api/resources/v1/priv/ExperimentsResource.java`：POST experiments 为 201 + Location，按 dataset_name/project_id getOrCreateDataset，缺失时可能创建；必须预先确认 dataset。显式传 running，否则 DAO 默认 completed。dataset_version_id 只有 feature flag 开启时解析关联。GET 核对 dataset/version/project/status/metadata；PATCH status 为 204，再 GET。
- `api/Trace.java`、`domain/TraceService.java`、TracesResource：POST trace 为 201 + Location，start_time 必填，project_name 可写、project_id 只读。已存在完整 trace ID 重复创建会冲突，但冲突不证明旧未知请求没有成功。
- `api/FeedbackScore.java`、`domain/FeedbackScoreService.java`、TracesResource：PUT `/traces/{id}/feedback-scores` 单对象 name/value/source，sdk 合法，value 在 -999999999.999999999 至 999999999.999999999，成功 204。没有独立 score-ID GET；从 Trace.feedback_scores 读回。
- `api/ExperimentItem.java`、`api/ExperimentItemsBatch.java`、ExperimentItemService：POST `/experiments/items` 成功 204，batch 1–1000，每项 id/experiment_id/dataset_item_id/trace_id 均为必填 UUIDv7。GET `/experiments/items/{id}` 读回四个关联。
- DatasetsResource.findDatasetItemsWithExperimentItems：GET `/datasets/{datasetId}/items/experiments/items`，experiment_ids 是 URL 编码的非空 JSON UUID 数组，不能同时带 dataset_versions。显式 IDs 路径本身不检查 versioning flag，调用方仍须验证实验属于同 dataset/version。

## claim 与调度边界

Dataset item、experiment item、feedback score 的持久层有物理追加与读取去重行为，不是物理 exactly-once。网络错误、超时、泛化 4xx/5xx 不能统一证明零写入。首版永久保留一次性 claim，所有非成功保守留 unknown；200 时逐字段确认，404 也不重发或换 ID。没有通用 terminal_rejected 的固定源码依据。

现有 `run-controller.ts` 在本地终态落盘后直接继续，没有远端 hook。远端失败要阻止下一样本，挂接必须位于本地终态已持久化之后、下一项之前，包括 invalid-input 的 continue 分支。当前 terminal state 丢失 running.startedAt；后续写 Trace 必须保留真实 evaluator/runner 开始时间。Invalid input 若写 error trace，也需记录实际 schema evaluation 开始，不能代用 run 创建、dataset 发布或 UUID 时间。

这些是后续实现的约束，不代表 E1 已完成发布、远端写入、对账、comparison 或 UI。
