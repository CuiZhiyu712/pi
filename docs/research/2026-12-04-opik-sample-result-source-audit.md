# E1 逐样本 Opik 结果写入与读回源码审计

日期：2026-12-04。用途：为 E1 Slice 3c-2b 提供只读源码和接口依据。本文中的能力缺口与建议是审计时点记录；3c-2b 后续已实现并通过验收，当前状态和实际行为见[知识卡0025](../knowledge/0025-opik-run-item-results.md)。

## 固定来源与边界

- 已在 `D:/Python_Projects/Agent-platforms/opik` 只读核对 `git rev-parse HEAD`：`e74191da38197bbc47c24947736e99ed5c9de5f6`。该稀疏 checkout 工作区干净；没有 fetch、升级、请求 Opik 服务或读取凭据。
- 该 checkout 没有静态 `openapi.json`/`openapi.yaml`，所以 REST 状态码与字段来自固定提交的 JAX-RS resource 注解、DTO、service/DAO 源码；本机也没有已安装的 Opik SDK 类型。
- 本次读取代码和既有文档，只补写本审计文档；没有改生产实现，也没有运行测试、`npm run check`、build、服务或真实 provider。
- 背景范围见[评测合同](2026-12-03-opik-evaluation-contract.md)、[主计划](../superpowers/plans/2026-12-03-agent-evaluation.md)、[3c-2a 计划](../superpowers/plans/2026-12-04-opik-experiment-preparation.md)、[0022 知识卡](../knowledge/0022-evaluation-execution-timing.md)和[0024 知识卡](../knowledge/0024-experiment-preparation.md)。

## 审计时点（2026-12-04）的本地能力与缺口

| 组件 | 已有能力 | 本片仍缺的能力 |
| --- | --- | --- |
| [`opik-evaluation-write.ts`](../../packages/personal-web/src/platforms/opik-evaluation-write.ts#L47) | `OpikEvaluationWriteClient` 已有 `createTrace/getTrace`、`writeFeedbackScore`、`createExperimentItem/getExperimentItem`。写端校验 UUIDv7、固定路由和成功响应；GET 是 `unknown | null`，仅精确 HTTP 404 映射为 `null`。 | 没有把单个本地终态编排成 trace → score → experiment item 的组件，也没有按拥有字段校验读回对象。该 adapter 只提供 HTTP 原语。 |
| [`write-claims.ts`](../../packages/personal-web/src/evaluation/write-claims.ts#L20) | 已定义 `trace_create`、`feedback_score`、`experiment_item` 三类 `run_item` 永久 claim；operation ID 按 kind+owner 稳定计算；只有原子 `first_claim` 给一次发送许可，`confirm()` 只写本地确认标记。 | claim 并不发送请求、检查远端或判断响应是否安全重试；新编排必须自行按“远端读回后 confirm”排序，并保留 unknown claim。 |
| [`remote-run-store.ts`](../../packages/personal-web/src/evaluation/remote-run-store.ts#L23) | 已固定 run、snapshot/hash、target、原 `deadlineAt`、experiment ID/name 和有序 `datasetItemId/traceId/experimentItemId` 映射；intent 不复制样本文本、gold、模型输出或凭据。 | 没有按 intent 逐项发 trace/score/item。 |
| [`run-store.ts`](../../packages/personal-web/src/evaluation/run-store.ts#L131)、[`run-controller.ts`](../../packages/personal-web/src/evaluation/run-controller.ts#L246)、[`types.ts`](../../packages/personal-web/src/evaluation/types.ts#L87) | lease 所有权读取、run 原始 deadline、逐项状态已持久化。新的成功/错误终态可带同一 `startedAt`；终态 `startedAt` 仍可缺省以读取旧记录。新 scored/error 结果保留实测 `durationMs`；没有 token 使用字段。 | controller 尚未接逐项远端 writer；本片按要求不接 controller 或 experiment 终态。新组件不能补造旧记录的时间、时长或 token。 |
| [`experiment-preparation.ts`](../../packages/personal-web/src/evaluation/experiment-preparation.ts#L60)、[`publication.ts`](../../packages/personal-web/src/evaluation/publication.ts#L86) | sibling 编排已有 `publish/reconcile` 分流、先读后写、永久 claim、identity/lease/AbortSignal 复查和未知结果停止模式。 | 需沿用这些模式，不应重写已有 REST adapter、claim store 或实验准备逻辑。 |

**结论：**本地已经有足够的请求原语、稳定 ID 与永久发送记录；下一片最小生产缺口是“用 run/item 所有权把一个已持久化终态按合同发布并逐字段核对”的编排器。这里不建议重写已有能力。

## 固定 Opik REST 事实

源码路径以下均相对 `D:/Python_Projects/Agent-platforms/opik`，固定 SHA 如上。resource 的 REST 注解也是本 checkout 的接口定义来源。

| 资源 | 创建/写入 | 读取与核对 | 重复、空值与异常语义 |
| --- | --- | --- | --- |
| Trace | `POST /api/v1/private/traces`，`TracesResource.create` 返回 201，必须有 `Location: .../traces/{id}`，resource 本身不返回实体 JSON（`TracesResource.java:279-306`）。Trace DTO 有必填 `start_time`；`project_name` 是写字段，`project_id` 是读字段；`input/output/metadata` 是 `JsonNode`（`api/Trace.java:28-61`）。 | `GET /api/v1/private/traces/{id}`：成功为 200 Trace，服务未找到时 404（`TracesResource.java:252-277`; `TraceService.java:526-535`）。可核对 id、project_id、start_time、input/output/metadata 及 feedback_scores；`project_name` 不在公共视图中。 | 同 ID 的普通完整 trace 创建不是幂等操作：service 找到已存在且项目匹配的 trace 后抛 `EntityAlreadyExistsException`；不同 project 冲突。仅已有 epoch start 的 partial trace 有特殊补建路径（`TraceService.java:314-360`）。固定 ID 的再次 POST 不能当作成功恢复。 |
| Feedback score | `PUT /api/v1/private/traces/{id}/feedback-scores`，传单个 `{name,value,source,reason?,source_queue_id?}`，成功 204 无 body（`TracesResource.java:483-504`）。`FeedbackScore` 要求非空白 name、必填数值和 source；value 范围为 `-999999999.999999999` 到 `999999999.999999999`；reason 与 source queue ID 可选（`api/FeedbackScore.java:17-36`、`utils/ValidationUtils.java:40-41`）。source 固定枚举 `ui/sdk/online_scoring`，本地 adapter 写 `sdk` 且不发送 source queue ID。数值是原始 BigDecimal，没有另一个单位字段。 | 没有带 score ID 的 GET。通过 `GET trace` 的 `feedback_scores` 读回。trace DAO 按 entity/name/author/sourceQueueId 去重，再按 name 聚合；不同 author 的 value 会平均，且 `value_by_author` 保留各作者的 value/reason/source（`domain/TraceDAO.java:558-645`）。 | score 是追加/折叠的读模型，不是具有客户端 idempotency key 的资源。重复写相同 name 会成为新记录/更新后的有效值；并发作者可令聚合值改变。不能用聚合 score 或其聚合 `created_by` 确认归属。当前同一 Opik client 的 trace 与 score 请求使用同一 target/workspace 和请求头；先读回 trace 的服务端 `created_by`，再要求 `value_by_author[created_by]` 匹配本次 score 的 owned 字段即可核对有效作者值。详见下文。缺少作者或 per-author 条目时仍是 unknown，不能重 PUT。 |
| Experiment item | `POST /api/v1/private/experiments/items`，`experiment_items` 数组 1–1000 项；成功 204、无 body（`ExperimentsResource.java:473-497`、`api/ExperimentItemsBatch.java:17-23`）。每项有 `id/experiment_id/dataset_item_id/trace_id`（`api/ExperimentItem.java:29-33`）。 | `GET /api/v1/private/experiments/items/{id}`：200 item，找不到为 404（`ExperimentsResource.java:421-440`）。可以逐字段核对四个 ID。 | service 校验 experiment 与 dataset item 属于 workspace，并校验四个客户端 ID 是 UUIDv7（`domain/ExperimentItemService.java:203-260`）；没有用 item GET/API 验证 trace 必须已存在，缺 project_id 时只尝试从 trace 填充项目。DAO 明确是 plain insert，重复 ID 会追加新物理版本，读取按 `last_updated_at` 选最新（`domain/ExperimentItemDAO.java:57-75,655-679,722-737`）。因此必须先确认 trace，再发带稳定 ID 的 item，并且绝不能因已 claim 后的 404 重发。 |

序列化及响应细节：`OpikApplication` 配置 NON_NULL 与 snake_case（`OpikApplication.java:144-150`）；缺省可选字段在响应中可能省略而不是 `null`。本地 adapter 要求创建 trace 返回恰好 201、同 origin 精确 Location 且空 body；score/item 恰好 204 且空 body；GET 仅 404 映射缺失，其他非 200、错误 JSON 或非空 mutation body 都抛错（`opik-evaluation-write.ts:161-213,232-272`）。因此 201/204 是 HTTP 接收证据，不是 owned-field readback 确认。

### Trace payload 限制与读回保真

- 固定 DTO 对 `input/output/metadata` 使用任意 `JsonNode`，没有这三个字段各自的 bean `@Size` 约束；当前 E1 client 限制 request body 8 MiB、response body 4 MiB。8 KiB 的 input 与 output 均远低于这些本地上限。
- `DEFAULT_SLIM_STRING_MAX_LENGTH=1000` 用来生成 `input_slim/output_slim` 预览副本，不代表 trace 主字段或 by-ID GET 的截断上限（`utils/TruncationUtils.java:28-31,141-178`）。`GET /api/v1/private/traces/{id}` 只支持可选 `strip_attachments`，默认 `false`；没有 `truncate` 参数或 format enum（`api/resources/v1/priv/TracesResource.java:252-277`）。该路由进入 `TraceService.get(id, stripAttachments)`，再走 `TraceDAO.findById/findByIds`；`SELECT_BY_IDS` 取 `t.*` 中的原始 `input/output`，不选 list 查询才生成的 `input_truncated/output_truncated` 标记。`mapRowToTrace` 只有标记存在且为 true 时才用截断字符串，因此按 ID 读回完整 JSON（`domain/TraceDAO.java:536-845,4321-4387,4440-4465`; `utils/TruncationUtils.java:267-279`）。`strip_attachments=false` 会经 attachment reinjector 回填已登记的附件引用内容；普通 E1 JSON 不含这类 Opik 附件，若未来支持附件并需比较存储引用，可显式 GET `?strip_attachments=true`（`domain/TraceService.java:526-535`）。分页 `GET /traces` 的 `truncate` 是独立 boolean，默认 false；列表的 `truncate=true` 会带截断标志，响应长度配置默认为 10001（`api/resources/v1/priv/TracesResource.java:128-172`; `domain/TraceDAO.java:1701-1702`; `infrastructure/ResponseFormattingConfig.java:8-12`; `config.yml:2323-2325`）。不需要向 by-ID GET 附加 `truncate=false`。
- 当前 `OpikEvaluationWriteClient.getTrace()` 已调用 `/traces/{id}`；无需改变 adapter 才能读取 8 KiB 字段（`packages/personal-web/src/platforms/opik-evaluation-write.ts:178-182`）。faux 必须把 input 与 output 都做成大于 1000 字符且约 8 KiB，并逐字段验证 POST 后 GET 的完整 JSON；只测短 fixture 会掩盖把 slim 误当原文的实现错误。
- by-ID DAO 从存储 JSON 解析 metadata。若关联 span 产生非空 `providers`，Opik 会在响应 metadata 注入只读顶层 `providers` 字段；provider 列表为空时 `JsonUtils.prependField` 原样返回 metadata。E1 手工创建的 root trace 没有 spans，因而不触发该注入；验证时仍应按本地拥有的 metadata 字段核对，而不是把 Opik 派生字段当作客户端字段（`domain/TraceDAO.java:4440-4465,5895-5905`; `utils/JsonUtils.java:380-416`; `api/Trace.java:129-135`）。若部署启用了可选 read-time redaction，服务端响应也可能按其配置改写数据；此时 owned-field 不匹配要保持 unknown，不能靠重写覆盖。
- 为避免 golden 数据泄露，trace 只取 snapshot 的实际 `input`，output 只放真实 prediction 或合同允许的 error code/category；`expected_output` 只用于本地已持久化 score，不放入 trace input、output、metadata 或 provider 请求。
- 当前写 adapter 的 `OpikEvaluationTraceCreate` 有 start/input/output/metadata/endTime，没有 `errorInfo` 字段（`opik-evaluation-write.ts:47-57`）。既有合同用 `output: {error_category, ...}` 描述失败 trace，因此不需要本片擅自扩展 DTO；若将来选择 Opik 原生 `error_info`，需另行核对并变更接口边界。

### Feedback score author 可归属读回

- 单 trace `FeedbackScore` 请求 DTO 没有 `author` 字段。`FeedbackScoreService.scoreTrace` 从 `RequestContext.USER_NAME` 取作者，再交给 DAO；trace 写入也从同一 request context 写入 `created_by`。`Trace` 公共 JSON 暴露只读 `created_by`（`api/FeedbackScore.java:17-36`; `domain/FeedbackScoreService.java:100-117,434-446`; `domain/TraceDAO.java:3898-3958`; `api/Trace.java:29-57`）。
- 固定源码中没有返回用户名的只读 auth endpoint：`GET /v1/private/auth/workspace` 的 wire body 是 `{"workspace_name":"..."}`，`POST /v1/private/auth` 是 204 空 body（`api/resources/v1/priv/AuthenticationResource.java:34-64`; `api/WorkspaceNameHolder.java:12-16`）。自托管默认 `AUTH_ENABLED=false`，此模式仅接受 workspace `default`，并将 request context user 设为服务端常量 `admin`；这是固定服务端的缺省行为，不应硬编码到 E1（`config.yml:536-539`; `infrastructure/auth/AuthModule.java:32-64`; `infrastructure/auth/AuthService.java:30-58`; `domain/ProjectService.java:69-72`）。`AUTH_ENABLED=true` 会切换到 remote auth，要求配置 auth service；`AuthFilter` 对 `/v1/private/*` 执行认证。当前 E1 client 不发送 Authorization 或 session cookie，仅带 `Comet-Workspace`，所以不能假设 auth-enabled 部署可写，也不能从默认配置猜真实作者（`infrastructure/auth/RemoteAuthService.java:213-245,493-503,636`; `infrastructure/auth/AuthFilter.java:25-70`; `packages/personal-web/src/platforms/opik-evaluation-write.ts:308-330`）。
- E1 可以通过真实资源读回获得预期作者，无须新增身份 endpoint：创建 trace 后的 GET 核对并读取该 trace 的 `created_by`；当前 client 后续 score PUT 使用同一 target/workspace 与请求头。在固定默认自托管模式下，两条 `/v1/private/*` 请求都映射到同一个 `RequestContext.USER_NAME`；读到 `created_by` 可避免把缺省 `admin` 硬编码进本地。若实际部署启用 auth 而当前 client 没有可用凭据，或两个请求的身份不一致，则不能开始写入/不能确认归属。随后再次 GET trace，定位同名 `feedback_scores`，只接受其 `value_by_author[created_by]` 项与本次 `value/source/reason` 一致。固定 SQL 的 map key 是 author 加可选 queue/span 后缀；本地 score 不传 `source_queue_id` 且是 trace score，所以 key 就是作者名。单看聚合 value（可能是多作者平均值）、feedback score 的聚合 `created_by` 或 score name 不构成归属证据（`domain/TraceDAO.java:558-645`; `domain/FeedbackScoreMapper.java:58-100,165-255`; `api/ValueEntry.java:12-29`）。作者缺失、map key 不匹配或 owned 字段不同，必须停止并保留 unknown；不要重 PUT。

### 读后写可见性与“未知”

固定 backend 默认 ClickHouse query parameters 包括 `async_insert=1` 和 `wait_for_async_insert=1`，同时允许 `ANALYTICS_DB_QUERY_PARAMETERS` 整体覆盖（`apps/opik-backend/config.yml:90-112`）。`TraceService` 注释说明在默认 wait 配置下 insert 完成意味着数据已进入表，而不只是排队（`domain/TraceService.java:716-728`）。这不构成所有部署配置的 API 级 read-after-write 保证。

因此，写请求成功后仍须 GET 核对；若读回 404、feedback_scores 缺少明确归属条目、响应无法解析或 owned 字段不完全一致，记录 `outcome_unknown`/冲突并停止该样本后续副作用。尤其“已 claim + GET 404”不是授权重试的信号。不要靠 sleep/poll 或自动重 POST/PUT。没有 claim 时 read-only reconcile 得到 404，只能报告 `awaiting_explicit_publish`；已有 claim 的 404 保持 unknown。

## 3c-2b 的最小可审阅组件建议（审计时点记录）

以下组件边界和验收清单是实现前建议；当前完成状态、实际源码符号与验证结论以[知识卡0025](../knowledge/0025-opik-run-item-results.md)为准。

**边界。**新增单一编排模块 `packages/personal-web/src/evaluation/run-item-results.ts`，定向测试为 `packages/personal-web/test/evaluation-run-item-results.test.ts`。复用既有 `OpikEvaluationWriteClient`、`EvaluationRemoteRunStore`、`EvaluationRunStore.readOwned`、snapshot store、`EvaluationWriteClaimStore` 及 experiment preparation 的状态/identity 校验。只处理一个已终态的 run item；提供一次性 write 与只读 reconcile 两条明确模式。此片不改 `run-controller.ts`，不接调度循环，不 patch experiment 终态，不做 comparison/UI。

**数据流与副作用顺序。**按已有 snapshot 顺序定位 `sampleId` 对应的远端 intent ID，不按新生成的值或 profile 重新计算；复查 run lease/state、target、snapshot binding、intent 和 `Date.now() < original deadlineAt`。再按如下顺序执行，并在每个 await 后重新读 owned run、检查 signal/deadline 后才进入下一个副作用：

1. GET trace ID；已有对象逐字段核对，冲突即停止。missing 且该操作无 claim 时才允许 claim 后第一次 POST；确认 POST 结果后 GET 并精确核对 `id/project_id/start_time/input/output/metadata`，同时读取 `created_by` 作为该 trace 的服务端作者，再 `confirm`。
2. 仅对 `scored` 结果 PUT score；GET trace，定位本次 name 并要求 `value_by_author[trace.created_by]` 的 value/source/reason 与请求一致，再 `confirm`。当前 sourceQueueId/span 均未设置，map key 就是 author。score 没有独立 ID，因此不能拿平均值或 score 聚合 `created_by` 冒充确认；缺少作者条目或字段不一致时停为 unknown，不重 PUT。
3. GET experiment-item ID；匹配已存在对象时核对四个 ID。missing 且无 claim 时只 POST 一次，再 GET 并核对 `id/experiment_id/dataset_item_id/trace_id`，确认后结束该 item。

`scored` trace 用该终态原有 `startedAt`，input 是实际 input 与 `dataset_item_id`，output 仅为实际 prediction，metadata 绑定本地 run/item、runner/evaluator。score 只用持久化 `scored.score`，不重新运行 evaluator。失败 trace 不含 prediction、不写 score；若合同的错误 trace 形状沿用 `output` JSON，则只写 error category/code。不能用 `durationMs` 计算 `end_time`，不能写入未知 usage/token；Opik Trace 的 duration/usage 是只读字段，且本地没有 token 证据。

**稳定 claim。**每个阶段各一条 descriptor，owner 都是 `{kind: "run_item", runId, datasetItemId}`：trace 的 resourceId 是 intent 的 `traceId`；score 的 resourceId 是该 traceId（服务端没有 score ID）；item 的 resourceId 是 intent 的 `experimentItemId`。payloadHash 仅覆盖该阶段实际 outbound owned fields；target 与 ID 必须来自 run/intent 固定绑定。已有 claim 必须调用 `claim(descriptor)` 做完整 identity 校验，永不换新 resource ID 逃避冲突。

**取消和 deadline。**原 deadline 约束任何新 mutation。claim 前、claim await 后、HTTP await 后、GET await 后、confirm await 后都检查 abort signal 与 lease/record identity。若在 claim/发送之后被取消或到期，保留 claim，不删除、不报告成功、不继续下一阶段；稍后只能显式只读 reconcile。原始 run 已过 deadline 时不得开始新 POST/PUT，但 bounded read-only GET 可用于对已有 claim 恢复核对。现有 write client 是每请求 5 秒超时，没有跨整项 operation deadline；新编排必须用原 deadline 限制开始副作用，并让读操作保持有限次数。

**终态资格与已选时间语义。**

- `scored` 缺少 `startedAt` 的旧记录不发起写入；不准用 run.createdAt、remote intent.createdAt、snapshot time、当前时间或 UUIDv7 时间戳补。
- `task_failed: output_too_large` 的新终态带 `startedAt + durationMs`，runner 实际返回但预测超出可持久化边界，可按原合同写 error-only trace 与 item，不写 score。
- `invalid_input` 有 `startedAt`，但源码证明该分支只消费 snapshot 已验证的无效标签，不调用 runner，也没有 duration（`run-controller.ts:262-265`）。本 slice 的既定处理语义沿用 0022：以该原始 `startedAt` 记样本处理事件时间，写 error-only trace 与 experiment item，metadata 标 `agent_executed: false`；不写 score、预测、duration 或 usage。这条 trace 记录的是无效标签的处理，不表示 Agent/runner 已执行；本审计不改合同文件或把它写成 Opik 的执行语义。Opik `Trace` 对 `start_time` 要求 `Instant`，对 `output/metadata` 接受 `JsonNode`；服务端按 ID 读回完整 JSON，且 E1 root trace 无 spans 时 metadata 不会被 provider 列表注入，所以这组已选定的错误/metadata owned 字段可按原值读回。`startedAt` 不存在的旧终态不补造时间。
- pre-run cancellation 没有 runner 调用且没有 duration；`process_restarted` 表示结果未知；旧终态可能缺少 `startedAt`。这些状态均不开始新写入。若已经有部分 claim，只运行只读 reconcile。duration-bearing cancelled/interrupted 状态表示 controller 调用了 runner，但预测没有保存在 item state；本 slice 仍只读对账，不上传推测输出，也不发新的 error-only trace。
- 新 `infrastructure_failed` 通常有 startedAt 与 duration，可只写明确错误类别/代码的 trace + item、无 score；缺任何必需时间证据时不写。若终态具体表示 runner 尚未执行，则同样不构造 trace。

## 建议的 faux 验收用例

仅供后续实施计划列为定向测试；本次没有运行：

1. scored 单项：请求严格为 trace GET(404) → trace POST → trace GET → feedback PUT → trace GET → item GET(404) → item POST → item GET；核对 body 的 startedAt 与稳定 ID；gold 不出现在任何 trace/provider 请求；成功只各写一次。feedback GET 夹入同名另一 author 的分数时，必须按 trace `created_by` 对应的 `value_by_author` 验证，而非聚合平均值。
2. 每个写阶段分别模拟“服务端已保存但响应丢失”和“未保存但响应丢失”。随后只读 GET 完全匹配时确认；GET 404、score 缺失或字段不明时保留 unknown，断言绝不重发。
3. trace、score、item 每个阶段的已有 claim descriptor identity mismatch、远端字段冲突、 malformed/oversized/错误状态响应均停止后续阶段；有效 claim 不删除。
4. item 204 后 GET 404 保持 unknown；同 ID 不允许第二次 POST。score 204 后 GET 未出现 `value_by_author[trace.created_by]` 或 owned 字段不匹配也保持 unknown。
5. 并发触发同一个 run/item，最多一个 claim 为 first_claim、每个 mutation 最多一次；取消分别卡在 claim 前/后、HTTP 后、GET 后、confirm 后，验证不会越过下一个副作用。
6. 原 deadline 已过、profile target/intent 不匹配、lease 不再 owned、无 `startedAt` 的旧终态、pre-run cancelled 和 process-restarted 无 claim：断言没有新 mutation；已有 claim 时只读 reconcile。`invalid_input` 有 `startedAt` 时断言仅 error-only trace + item，`agent_executed:false`，无 score/prediction/duration/usage。
7. `input` 和 `output` 各使用约 8 KiB JSON（超过 slim 的 1000 字符），GET-by-ID 后逐字段核对完整值；同时核对 error output 与 metadata `agent_executed:false` 原值。output_too_large/infrastructure error fixture 不传 prediction、expected_output 或 token；Trace `start_time` 使用记录的 `startedAt`，不推导 end_time。

## 已确认事实、推断与待决项

**源码确定事实：**三类 REST request/status/response 行为、DTO 字段和 UUID/workspace 校验、trace 重复冲突与 item 重复追加、score 按 author 聚合、auth 默认身份路径、by-ID trace 无截断的读回形状、local client/intent/claim 已有能力、运行状态时间字段如上。固定 checkout 的单 trace 路由用 `FeedbackScore` DTO；本 checkout 未找到单独的 `TraceFeedbackScore` 类型。

**设计推断：**以 intent ID、permanent claim 与逐阶段读回构成最小可维护实现；错误或取消阶段不应产生预测或 score；原 deadline 过期后只允许显式只读恢复。这些是根据既有 E1 合同和本地机制得出的设计建议，不是已经实现的行为。

**本次补充的实现判断：**不必新增身份 endpoint 或硬编码默认 `admin`；以同一 trace 的服务端 `created_by` 为预期作者，并在 `value_by_author` 下按 owned 字段读回。Trace GET-by-ID 没有 `truncate` 参数，但按该路由可读取大于 1000 字符的完整 JSON；现有 adapter 已覆盖该路径。

**审计时点发现、后续已关闭：**当时 write client 的 readSingleton 在200时直接返回 readJson，因此 JSON null 也会返回 null；它不能当作 missing。3c-2b 已修改 client：精确404仍表示缺失，200 JSON null 现在作为无效 wire 响应拒绝。Trace 的 feedback_scores 是另一类字段：服务端可能省略该字段或返回 null，publisher 将两者都视为空分数，非数组仍拒绝。author 绑定的 score descriptor、按 `created_by` 读 `value_by_author`、以及取消后 caller 同步 guard 也已实现并通过 SPEC/quality 验收；完整行为和边界见[知识卡0025](../knowledge/0025-opik-run-item-results.md)。

**仍按保守规则执行：**duration-bearing cancelled/interrupted 虽有真实执行证据，但预测未知，本片维持只读对账，不上传推测输出；无 startedAt 的旧终态、pre-run cancel、process_restarted 不开始新写入。上述是本 slice 的结果资格策略，不是 Opik API 的保证。
