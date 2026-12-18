# 0020：Opik 写入客户端与永久发送 claim

记录日期：2026-12-04（Asia/Shanghai）。**状态：完成（E1 Slice 3a 子模块；完整 Slice 3 与 E1 尚未完成）。** 包 A 与包 B 的 spec→quality 均最终 PASS：A 的两位审查者各自独立 11/11，B 的两位审查者各自独立 13/13；根串行组合复跑 24/24。修复后根完整 `npm run check` session 34603 exit 0，Biome 检查 2,862 个文件、42 秒、No fixes applied；既有 `min-release-age` 配置 warning 保留。完成日期：2026-12-04。该子模块为 source-only：没有新建 `dist/`、真实 Opik 写入或服务往返，也没有 workbench HTTP/UI 接入。Slice 3a 基础客户端/claim 本身不负责编排；3c-2b publisher 已完成单项编排，但未接 controller，因此不能称产品已经具备完整 E1 端到端防重或恢复。Slice 3b task-set publication 与 Slice 3c-2b 单项结果 publisher 已分别验收，见[0021](0021-task-set-publication.md)和[0025](0025-opik-run-item-results.md)；Slice 4 和 E1 整体仍未完成。前置知识：0018、0019，Opik HTTP/JSON、UUID、SHA-256、异步请求、原子文件发布。

## 问题与方案

远端可能已经接受一次写入，但响应在网络中丢失。例如 Opik 已把 `PUT /datasets/items` 写入 ClickHouse，客户端却只看到连接中断；如果应用直接重发，远端可能多出一条物理记录。HTTP 错误、超时或随后的 GET 404 都不能证明第一次请求没有生效。

Slice 3a 将发送侧拆为两个独立部件：`OpikEvaluationWriteClient` 只执行固定、受限的 HTTP 请求且不自动重试；`EvaluationWriteClaimStore` 在本地为逻辑操作永久记录一次发送许可，之后把状态保留为 unknown，直到上层经过逐字段远端读回后显式写入 confirmation marker。这两部件本身不自动编排：客户端不会自动 claim，也不会生成远端 ID；claim store 不联网，`confirm()` 不核验 Opik。Slice 3c-2b 的单项 publisher 已复用它们完成一个持久化终态的发布和核对，但尚未接入 run controller；产品级 run 恢复和完整 E1 仍未完成，见[0025](0025-opik-run-item-results.md)。

## 核心概念与数据流

### 受限 HTTP 客户端

- 构造时通过已有 `normalizeEvaluationTarget()` 规范化 Opik loopback URL/workspace，并要求调用方显式提供 `AbortSignal`。不读取 profile、凭据或环境模型配置。
- 支持精确项目查询；dataset create/read 和 item write/read；experiment create/read/finalize；trace create/read；feedback score write；experiment item create/read；以及显式 experiment IDs 的 comparison 分页读取。保留既有 GET-only snapshot adapter，不重写其分页。
- 写入 ID 由调用方给出并要求 UUIDv7。创建请求要求固定 `201` 和指向同源、预期资源路径的 `Location`；items/score/finalize 等写入要求固定 `204` 且空响应体；读取要求 `200`。singleton read 仅精确 `404` 返回 `null`；`200` JSON `null` 是无效响应，不能作为资源缺失。comparison 的必需读取遇到 `404` 则报错。其他错误不回显响应正文。
- 每次请求最多 5 秒，包含读响应 body；请求 JSON 最多 8 MiB，响应最多 4 MiB；redirect 为 manual。客户端显式设置 JSON `Content-Type` 与 `Comet-Workspace`，不附加 Authorization 或 Cookie；原生 `fetch` 仍可能生成 `Host`、`Accept` 等传输头。客户端不自动重试任何 mutation。
- 这个客户端没有 run 级预算。Slice 1 的只读 preflight 仍由 GET-only adapter 单独限制 60 秒/80 次请求；整个 run 的 10 分钟 deadline 仍由 controller 管理。

### 永久发送 claim

1. 上层先组成 tagged `EvaluationWriteDescriptor`：`kind`、对应的 `owner`、规范化 target、远端 UUIDv7 `resourceId` 和预先计算的 SHA-256 `payloadHash`。记录不保存实际请求 body、input/gold 或凭据。
2. `evaluationWriteOperationId()` 对固定字段序列计算 SHA-256：只包含 `kind` 和其 owner 字段。dataset 操作用 publication/taskSetId；experiment 操作用 runId；trace、score、experiment item 操作用 runId 与 datasetItemId。`normalizeDescriptor()` 将 run/run_item owner UUID 归一为小写；持久化解析只接受小写 canonical UUID。这样同一 UUID 的大小写写法映射到同一 operation ID。目标、远端资源 ID、payload hash 不进入 operation ID；已有 claim 对这些字段逐项比较，变化应冲突，而不产生第二个首次发送许可。
3. `claim()` 仅在同目录临时文件成功以 hard link 原子占用最终路径时返回 `first_claim`。`existing` 不授权再次发送，包括远端读回为 404 的情况。读取状态为 `missing`、`claimed_outcome_unknown` 或 `confirmed`。
4. 只有在其他层完成远端逐字段核验后，才可调用 `confirm()` 写独立、不可变 marker。`confirm()` 本身只验证本地 claim 和 descriptor 一致并落盘；它不发 GET，也不能证明远端对象存在或内容正确。
5. claim 放在 `platforms/opik/evaluations/write-claims/`，与 run record 分开。首版使用同目录临时文件、`wx`、hard link；请求目录 mode `0700`、文件 mode `0600`，单记录上限 16 KiB。解析时拒绝超限、损坏、未知 schema、额外字段、owner/kind 不匹配、孤立 confirmation 和 descriptor 冲突，不删除已有 tombstone，也不提供 reset/retry/release/delete。

本地 mode 是文件创建时的权限请求；在 Windows 上它不等于已配置或验证 DACL 安全策略。实现也未调用 `fsync`，不能声称具备断电级持久性或抵御本地管理员删除记录后的 exactly-once。

## 设计取舍与实现边界

- HTTP 成功只说明收到指定状态和 body 形状，不等同于业务对象已按预期落库；上层仍要 GET 并逐字段验证后才能 confirm。
- Unknown 是明确状态：首次 claim 后即使进程中断也不能推断“尚未发送”；已有 claim 永不再次授权发送。无法核实时应保持 unknown，不能换 ID 试写。
- `resourceId`、`payloadHash` 和 target 虽不进 operation ID，却绑定在不可变 descriptor 中。同一逻辑 owner 更改其中任一项必须冲突。
- `version_hash` 是 Opik 版本 UUID 的末 8 位选择符，不是内容哈希或版本内容锁。3a 没有发布 task set，也未实现完整版本读回/对账；这些由已验收的 Slice 3b 负责，详见[0021](0021-task-set-publication.md)。
- A 的质量审查留有一项待真实联调确认的 `Location` 风险：Opik Java 依据代理转发的 `Host` 构造 `Location`；nginx 的 `Host $host` 可能未保留非标准端口 `5173`，从而触发客户端同源校验。该点只是静态风险，尚未真实复现，不能据此断言必败；实现没有放宽校验，真实服务往返仍待后续验收。
- 本卡只验收 Slice 3a 基础原语，无真实 Opik 写入、experiment/trace/score/comparison 往返、Pi provider 调用、HTTP/UI 或 run controller 编排。单项发布由独立 Slice 3c-2b 模块完成，完整 E1 run/controller 流程仍未接入。两个测试文件使用本机 faux HTTP server / TEMP 文件；它们不验证远端服务语义。

## 真实源码路径与关键符号

- `packages/personal-web/src/platforms/opik-evaluation-write.ts`：`OpikEvaluationWriteClient`、`OpikEvaluationDatasetItemWrite`、`OpikEvaluationExperimentCreate`、`OpikEvaluationTraceCreate`；固定 DTO、路由、状态码、响应大小/时间限制，以及不自动重发的请求行为。
- `packages/personal-web/src/evaluation/write-claims.ts`：`EvaluationWriteDescriptor`、`EvaluationWriteClaimRead`、`evaluationWriteOperationId()`、`EvaluationWriteClaimStore.claim/read/confirm()`；`normalizeDescriptor()`、`operationIdForDescriptor()`、`parseDescriptor()` 和 `publishImmutable()` 管理 descriptor 校验与本地原子记录。
- `packages/personal-web/src/platforms/opik-evaluation.ts`：被写客户端和 claim store 共用的 `normalizeEvaluationTarget()`；该文件仍是既有 GET-only read adapter 的一部分。
- `packages/personal-web/test/opik-evaluation-write.test.ts`：faux server 覆盖固定 routes/DTO、状态码、404、redirect、有限 body、超时/取消与丢响应不重发。
- `packages/personal-web/test/evaluation-write-claims.test.ts`：当前 13 个本地文件用例覆盖同进程双 store 竞争、实例重建、大小写 owner UUID 归一与非 canonical 持久化拒绝、owner 类型、confirmation、冲突和损坏记录。它们没有启动两个真实 OS 进程，也没有测试真实 kill/fsync。
- 计划与固定 Opik 契约：[Slice 3a 计划](../superpowers/plans/2026-12-03-opik-write-foundation.md)、[Opik 写入源码核对](../research/2026-12-03-opik-write-source-audit.md)。

## 已执行验证与当前状态

### 最终验收证据

- 根复审要求补充 UUID 大小写 alias 回归；Luna 实现者新增 run owner 与 run_item owner 两项，旧实现表现为原 11 项通过、新 2 项失败（RED）。修复后的 `normalizeDescriptor()` 将 run/run_item owner UUID 归一为小写，持久化解析只接受 canonical 小写 UUID；修复后 B 为 13/13。
- A spec 与 quality 最终双 PASS，各自独立运行其定向测试 11/11。B 修复后的 spec 与 quality 最终双 PASS，各自独立运行其定向测试 13/13。根另以串行组合命令实际复跑 client 11 + claims 13，共 24/24 exit 0；这里不把更早修复前的 22/22 当最终结果，也没有最终修复后的 E1 五文件 69 项组合证据。
- B quality 另在独立 TEMP 中验证：把 uppercase owner UUID 写入 claim 文件后，`read()` 与 `claim()` 均拒绝；随后文件字节及目录内容保持不变。仓库新增的两项测试只直接断言 `read()` 拒绝 uppercase 持久化值，不覆盖 TEMP 验证中的 `claim()` 和字节/目录不变断言。
- client body-cancel/timeout 测试等待真实 `Response` 的首个 body chunk 交到 client reader 后才触发 abort/deadline；丢响应测试让 faux server 接收并记录 mutation 后断开响应，断言请求计数为 1。它证明客户端不自行重发，不实现 GET-only 恢复编排。
- 修复后根完整 `npm run check` session 34603 exit 0：Biome 2,862 files、42s、No fixes applied；依赖、TS、import、entry、install-lock 与 browser smoke 检查均结束。既有 `min-release-age` 配置 warning 保留，依赖未改。
- 本 slice 是 source-only，没有构建 `dist/`。没有连接或写入真实 Opik、没有产品 HTTP/UI 或 run controller 接入。claim/client 的单项编排由 3c-2b publisher 实现，见[0025](0025-opik-run-item-results.md)；本卡的两个测试文件不验证该组合或远端服务语义。真实服务 `Location` 行为仍待联调确认。

## 常见失败模式

- 把 timeout、断连、5xx 或后续 404 当成首次写入未发生，再发一次 POST/PUT。服务端可能已接受第一次写入，重复写会造成重复物理记录。
- 把 `first_claim` 当作远端发送成功或 `confirmed` 当作远端读回证明。前者只授予首次发送许可；后者仅表示某调用方已写入 marker，claim store 本身不验证这个断言。
- 在未知结果时以新 UUID、不同 target 或不同 payload hash 重做同一逻辑操作。已有 descriptor 应把变化判为冲突。
- 只检查 UUID 外形而不 canonicalize owner 的大小写，曾让同一 UUID 语义产生不同逻辑键。当前修复将 run/run_item owner 归一为小写并拒绝非 canonical 持久化值，RED→GREEN 回归和独立 TEMP 边界验证均通过。
- 将 201/204 当成所有成功写入的证明，或允许任意 2xx、带 body 的 204、跨 origin Location；固定 API 客户端应对状态、body、路径分别收窄。
- 把本地两个 store 实例的竞态测试描述成多进程竞争，或把 `0700/0600` 请求模式描述成 Windows ACL 保证。
- 把这两个基础类本身描述为已经提供产品级防重或自动恢复；单项 publisher 的边界见[0025](0025-opik-run-item-results.md)，它也不代表 run controller、experiment 终结或 Opik 真实服务联调。

## 可学习点与可选练习

可学习远端副作用的 unknown 状态、逻辑 operation identity 与资源 identity 的分离、原子文件占位、tagged state，以及“本地 marker 不等于远端证据”的边界。

可选练习：只在 faux server 上提交一次 mutation 后丢响应，确认写入计数仍为 1；并发运行两个独立 store，观察唯一 `first_claim` 和另一条 `existing`；构造只改变 owner UUID 大小写的 descriptor，验证修复后它们共享 canonical operation identity、非 canonical 落盘记录被拒绝。练习不作为工程推进条件，也不要对真实 Opik 运行。
