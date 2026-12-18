# 0033：E1 Web 前置的持久请求身份

记录日期：2026-12-06。**状态：完成（E1 本地请求身份前置；HTTP/UI 未接入，完整 E1 未完成）**。相同 `clientRequestId` 会找回同一条持久 run，并且该 ID 与完整 snapshot 绑定。`createForRequest()` 只创建或读取，不自动开始评测。

前置知识：[0018 固定 snapshot](0018-opik-evaluation-snapshot.md)、[0019 本地 run 与恢复](0019-isolated-pi-faux-runner.md)、[0024 远端 experiment 准备](0024-experiment-preparation.md)、[0026 评测 controller 生命周期](0026-evaluation-controller-lifecycle.md)。计划：[E1 持久启动请求身份](../superpowers/plans/2026-12-06-evaluation-run-request-identity.md)。

## 问题与具体例子

旧 `LocalRunController.create(snapshotId)` 每次都用 `randomUUID()` 新建 run。假设浏览器发送 POST，服务端已经写入 run 文件，但响应在浏览器保存 `runId` 前丢失。浏览器用同一意图重试时，旧入口会分配另一个 ID，并可能创建第二条评测。仅仅“第二次点击不重复提交”不足以保证请求重试安全；服务端需要一个跨响应丢失和 controller 重建都稳定的请求身份，还要拒绝把同一个身份重新绑定到不同 snapshot。

本片把规范小写 UUIDv4 `clientRequestId` 直接作为 `runId`。run 文件本身成为持久请求身份记录，无需再维护一个请求映射文件及第二次协调写入。后续 HTTP facade 尚未接入；本片验证的是本地 store/controller 语义。

## 核心概念与数据流

1. `createForRequest(snapshotId, clientRequestId)` 先调用 `assertOpen()`，再要求 ID 符合规范小写 UUIDv4。它读取已存在的 immutable snapshot；缺失则拒绝。
2. controller 用与旧 `create()` 相同的 `createPendingRecord()` 构造 pending 候选 run，只把候选的 `runId` 换成 `clientRequestId`。不会改变旧字段、固定 faux runner/evaluator、`createdAt`、`deadlineAt: null` 或 ordered pending items。
3. `EvaluationRunStore.createOrRead()` 调用共享的首次发布步骤：序列化并检查 4 MiB 限制，确保目录为 `0700`，写入同目录、随机名、`wx`、`0600` 临时文件，再用 `link(temp, recordPath)` 发布。`finally` 精确清理临时文件。
4. 只有 `link()` 的 `EEXIST` 表示记录已存在。此时 store 读取并验证规范路径中的真实 run：损坏记录保持失败；若冲突后记录已消失则明确报错，不循环重建。其他临时文件、link 和磁盘错误不会变成“已有”。
5. 已有记录先通过完整 `assertSnapshotBinding()`：比对 snapshot ID、content hash、target、dataset/project/version 字段以及 ordered sample IDs。它不比较重试时新构造的 `createdAt`，也不要求历史 items 仍是 pending。
6. created 与 existing 两条路径都会调用 `controller.get(clientRequestId)` 重新读取 owner-aware 当前状态，再次核对 snapshot binding 后返回 `EvaluationRunRead`。

创建结果是带 tag 的联合类型：

| Store 结果 | 含义 |
| --- | --- |
| `created` | 本次首次发布候选记录；这不代表持有 run lease，也不代表 run 已开始。 |
| `existing` | 返回从磁盘读取并通过校验的 `ready` 或 `recovery_required` inspection。 |

`EvaluationRunRead.kind === "ready"` 只表示本次读取没有发现未知 lease；它不等价于“可自动开始”，记录状态仍可能是 completed、failed 或 interrupted。`recovery_required` 表示存在当前调用者不能认领的 lease，并包含准确的 lease 路径。若进程内活动 run 的 owner 正是当前 controller，`get()` 使用 `readOwned()`，会返回 owner-aware 的 `ready`；另一个 controller 读取同一文件时仍会看到 `recovery_required`。

## 创建、找回与执行的边界

| 入口 | ID 与行为 | 重复调用 |
| --- | --- | --- |
| `create(snapshotId)` | 随机 UUID；只创建 pending 记录；旧行为不变。 | store 仍拒绝重复 run ID。 |
| `createForRequest(snapshotId, clientRequestId)` | 校验小写 UUIDv4；用该值作为 `runId`；只创建或读取并核对完整 snapshot binding。 | 同 ID、同 snapshot 找回原记录；同 ID、不同 snapshot 拒绝且保留赢家记录。 |
| `start(runId)` | 单独的显式执行入口，沿用现有 process gate、lease 与 runner 语义。 | 不由 `createForRequest()` 调用。 |

facade 后续只能在 inspection 为 `ready` 且 record 状态为 `pending` 时按产品规则显式调用 `start()`。已有终态或中断状态应显示原事实；`recovery_required` 即使附带 pending record，也不能自动 start、resume、删除 lease 或猜测 lease owner。

本片不新增 HTTP route、浏览器状态或 schema。`wx + link` 是本地同目录首次发布方案，不是跨平台多文件事务，也没有通过断电、主机崩溃或真正多进程故障测试。测试使用独立 store/controller 实例竞争同一个自有临时目录。

## 设计取舍

- **run 文件复用为请求身份绑定。** 另建 request map 仍需协调 map 与 run 两次持久写入；直接将 client ID 设为 run ID 把身份与完整 run record 放在一次 exclusive publication 中。
- **仅把 link 冲突视作已有。** 如果把任意写入或磁盘错误都映射为 existing，调用方可能把损坏或不可用的存储误当成可安全重试。
- **保留旧 create 与 start。** 旧调用方仍使用随机 ID 并收到 duplicate 错误；新 API 不混入执行、恢复、finalization、远端 hook 或 lease 管理。
- **先检查已有 binding，再 owner-aware 重读。** 第一次确认冲突记录属于所请求 snapshot；第二次以 controller 当前所有权视角返回最新状态。创建候选时间不覆盖持久记录。

## 真实源码路径与关键符号

- [run-store.ts](../../packages/personal-web/src/evaluation/run-store.ts)：`EvaluationRunCreateResult`、`EvaluationRunRead`、`EvaluationRunStore.create()`、`createOrRead()`、`publishRecord()`、`read()`、`readRecord()`。`publishRecord()` 只在 `link()` 的 `EEXIST` 分支报告 existing；`readRecord()` 对损坏文件 fail closed。
- [run-controller.ts](../../packages/personal-web/src/evaluation/run-controller.ts)：`clientRequestIdPattern`、`LocalRunController.create()`、`createForRequest()`、`get()`、`assertSnapshotBinding()`、`createPendingRecord()`。
- [新增定向测试](../../packages/personal-web/test/evaluation-run-requests.test.ts)：10 个真实 store/controller 测试，使用自有 `mkdtemp` 与直接 faux runner；`different snapshots` 覆盖同 ID 竞争，`request creation preserves unknown leases` 覆盖 active owner 与另一个 controller 的观察差异，重建测试以 `node:test` mock Date 前进固定一秒。
- [原 run store 测试](../../packages/personal-web/test/evaluation-run-store.test.ts)、[原 controller 测试](../../packages/personal-web/test/evaluation-runs.test.ts)、[finalization 回归测试](../../packages/personal-web/test/evaluation-controller-finalization.test.ts)：保护旧 duplicate、lease、process gate、start/resume/finalize 行为。

## 验收与 check 历史

- **TDD RED：** 实现前直接调用新增 API，10 个新增用例均因 `createOrRead` / `createForRequest` 不存在而按预期失败。实现后新增测试 10/10 通过；已有 store/controller/finalization 定向回归 92/92 通过。root 后续独立复跑新增测试也是 10/10。
- **check 78234：** 首次 root `npm run check` exit 1。Biome 对 2,890 个文件做安全格式化，其中本测试文件有一次格式化；TypeScript 指出并发 winner 的 `EvaluationRunRead` 仍可能是 `missing`，不能直接取 `.record`。修复为按 `kind` 分支收窄，并将重建测试的任意 2 ms sleep 换成 `node:test` Date mock，固定前进 1 秒。
- **check 2071：** 第二次检查报告 `noFallthroughSwitchClause`，因为 Biome 不把 missing 分支的 `assert.fail()` 识别为不返回。该分支改为显式 `throw new Error(...)`，保留了“fulfilled 不可 missing”的失败断言。
- **最终完整检查：** `npm run check` exit 0；Biome 检查 2,890 个文件、No fixes applied；依赖、TypeScript、示例和 browser smoke 等后续步骤完成。npm 输出已有的 `min-release-age` 配置警告，没有检查失败。
- 独立 SOURCE SPEC 与 QUALITY 最终均 PASS。未运行 `npm test`、全 Vitest、build、真实 Opik/provider，也未提交或推送。

## 常见失败模式

- **用两次点击防重代替持久身份：** 浏览器响应丢失或刷新后，内存中的按钮状态会消失。请求 ID 必须在重试时稳定，并存在持久层。
- **只按请求 ID 去重、不核对完整 snapshot：** 同 ID 若被不同 snapshot 竞争，赢家的 run record 是唯一绑定；输家必须拒绝，不能因“已有”就返回不相干的 run。
- **比较候选 `createdAt`：** retry 会构造新的 pending 候选时间。它不属于请求身份绑定；比较会误拒绝同一请求的正常重试。
- **把除 EEXIST 外的错误也当 existing：** `wx` 失败、权限错误、损坏文件和非 EEXIST link 失败不是幂等命中。
- **冲突后缺文件就再创建：** 记录消失可能代表外部并发变化。该入口必须报错退出，不猜测、不覆盖、不重试发布。
- **把 ready 等同 pending 或开始执行：** 状态检查必须看 record 的 tagged state；未知 lease 绝不自动接管。
- **从新方法调用 start 或创建 lease：** 这样会把浏览器 retry 与执行混为一体，破坏当前独立的 start gate 和显式恢复流程。
- **将本地 same-directory hard-link 测试描述成断电或真实跨平台 crash 验证：** 本片只验证本地 filesystem API 下的 exclusive publication 与独立对象竞争。

## 可学习点与可选练习

可学习 tagged union 如何把 `created` 和 `existing` 的数据形状说清楚；exclusive create 如何把唯一 ID 用作幂等键；乐观的重试候选为何不应覆盖首次写入的时间或结果；以及 controller owner-aware `get()` 如何把 lease 所有权和磁盘上“有 lease 文件”区分开。

可选练习（未执行，不是工程交付条件）：

1. 用一次响应丢失的时序图解释为什么随机 run ID 会重复创建，以及直接使用 client request ID 如何缩短持久化窗口。
2. 手算同 ID 同 snapshot 与同 ID 不同 snapshot 两条并发路径，标出唯一的 `link()` 赢家和 loser 的 binding 检查。
3. 修改自有测试 fixture 让记录在 link 冲突后消失，解释为何再次 create 会越过未知状态边界。
4. 对比 `ready + pending`、`ready + completed`、`recovery_required + pending` 三种读取，写出 facade 下一步应分别采取的行为。

这些练习只帮助理解已验收模块，不要求先完成后续 HTTP/UI 集成。

## 冻结源码 SHA-256

| 文件 | 行数 | SHA-256 |
| --- | ---: | --- |
| `packages/personal-web/src/evaluation/run-store.ts` | 552 | `6B29BF0B360D87101A0FF4D6CFE0ACF1BA803BB00B2AC926DFF9F5AD00D4167A` |
| `packages/personal-web/src/evaluation/run-controller.ts` | 1091 | `88AEF09EE6C0C5228BC18ABF33123083D8DCAD7624253D273C3560E3AFF09675` |
| `packages/personal-web/test/evaluation-run-requests.test.ts` | 383 | `B7AB94F0FBF588631349AEA18D037ECAFDE5E24664032EEA503685F97697F217` |

## 2026-12-07 后续 source 记录

本卡记录的 controller SHA 是0033切片冻结时的历史值。随后 `run-controller.ts` 仅为 facade 组合增加了 `EvaluationRunBusyError` 与 `EvaluationRunNotActiveError` 两个typed错误，并导出了既有 `assertSnapshotBinding()` helper；binding 比较字段和 `createForRequest()` 的行为都没有改变。相同 `clientRequestId` 仍只创建或读取已绑定的 pending/run record，不自动开始执行。

新的 source-only `EvaluationIntegration` 现在调用 `createForRequest()` 并用导出的helper复核完整 snapshot binding。facade合同、cancel初始化窗口修复、定向验证和当前controller SHA见[0035 E1 integration facade](0035-evaluation-integration-facade.md)。这个后续 source composition 尚未接入 `server.ts`、HTTP route、client或UI；本卡原有冻结SHA仍用于说明0033验收时文件内容，不代表当前controller版本。
