# 0022：评测样本开始时间保留与本地恢复

记录日期：2026-12-04（Asia/Shanghai）。**状态：E1 Slice 3c-1 子模块已验收。独立 spec 与 quality 最终复核均 PASS，各自 49/49；quality 无 Critical、Important、Minor，0 fail/skip。完成日期：2026-12-04。** 根串行复跑四个 Node 测试文件共 49/49（本片 run-store/controller 两文件 37 项，前置 task-set/runner 两文件 12 项；session 68298，exit 0，8.64 秒）。根完整 `npm run check` session 5261 exit 0，Biome 检查 2,866 个文件、45 秒、No fixes applied，完整检查链结束；既有 npm 配置 warnings 保留。根复核五个冻结文件的 SHA-256 与上次验证一致，没有后续源码变化，因此无需重跑。前置知识：0018–0021；tagged union、ISO 时间、文件信任边界、`AbortSignal`、单调时钟与墙上时钟的区别。

本卡只记录 E1 Slice 3c-1 的本地开始时间证据。Slice 3a、3b 与 3c-1 子模块已验收；完整 Slice 3 与 E1 尚未完成。3c-2a 远端身份与 experiment 准备组件已由唯一实施者 luna_max_e1_experiment_preparation 启动实施，范围为 remote-run-store、experiment-preparation、外部 signal GET 与纯 snapshot match；目前尚无本片测试/验收。逐项结果与 controller 挂接、comparison 和 HTTP/UI 尚未实施。详见[3c-2a计划](../superpowers/plans/2026-12-04-opik-experiment-preparation.md)。

## 问题与具体轨迹

调度器原来在持久化样本 `running` 状态时已经记录 `startedAt`，但得到结果后写入 `scored`、`task_failed` 等终态时会丢掉该字段。若后来要为样本发布 Opik Trace，就无法知道样本真实处理何时开始。用 run 创建时间会把整批等待时间算到样本上；重启时间则把旧执行伪装成新执行。

本片让同一个样本时间穿过本地状态转换：

```text
pending
  → 写入 running.startedAt
  → 调用 runner
  → 写入 scored / task_failed / infrastructure_failed / cancelled / interrupted
     并保留同一个 startedAt
```

例如 runner 开始前记录 `2026-12-04T12:34:56.789Z`，进程中断后，显式恢复把原 `running` 项改为 `interrupted: process_restarted`，继续保存这一个时间。恢复不会用恢复时的当前时间覆盖它，也不会因为上次结果未知而重跑该项。

`invalid_input` 不经过 runner。snapshot 读取时已产生 schema 标签；调度器实际处理该标签并判为失败时，记录本次处理开始时间，形成 `task_failed: invalid_input`。这不是重新解析 schema 的时间，也不是 provider 收到请求的时间；该分支没有 runner 耗时或 prediction。

## 核心概念与数据流

1. `EvaluationSnapshotStore.read()` 读取固定 snapshot，并验证其 `valid` / `invalid_input` 标签与数据一致。runner 执行阶段只调用仍为 `pending` 的 item。
2. `LocalRunController.execute()` 遇到 `invalid_input` 时先记录当前处理时间，再写 `task_failed`；不调用 runner、不分配分数或 duration。
3. 对有效输入，controller 在写入 `running` 前记录 `sampleStartedAt`。runner 开始前再次检查取消和 deadline；若 deadline 在 runner 调用前到期，按既有策略将该项还原为 `pending`，不保留时间，也不运行 provider。其余路径将 `running.startedAt` 落盘后才调用 runner。
4. runner 返回后，controller 用同一个 `sampleStartedAt` 构造终态。正常结果按精确字符串相等得到 score 0 或 1；超长输出是 `task_failed: output_too_large`；runner/provider/cleanup 问题保留为 `infrastructure_failed`；执行中的取消或 deadline 变成 `cancelled` / `interrupted`。
5. `performance.now()` 仍用于计算 `durationMs`，它与 ISO `startedAt` 表达不同信息。没有测到的 duration 不补 0；本片不增加 end time 或 token 字段。
6. 如果恢复时磁盘中仍有 `running` item，`replaceRunningItems()` 将其改成 `interrupted` 并复制原始 `startedAt`。显式恢复只会继续已知 `pending` 项。

`startedAt` 表示本次样本处理的本地记录时间，先于 `running` 落盘；它不保证等于 provider 收到请求的时刻。`invalid_input` 的时间更明确地表示调度器处理已保存的无效标签的时刻。未来 3c-2 可以用真实时间构建 trace；本片不实现远端调用。

## 文件格式与设计取舍

- `running.startedAt` 必填。`scored`、`task_failed`、`infrastructure_failed`、`cancelled`、`interrupted` 的新记录携带该字段；终态类型仍允许字段缺失，以兼容历史上没有时间证据的记录。
- `run-store.ts` 在本地文件信任边界检查时间必须是规范 ISO 字符串：解析后 `toISOString()` 必须与原值完全相同。旧终态缺字段可以读取且保持缺失；读取不会生成迁移写入。未来构建 Trace 时必须把缺失时间当成缺少证据，不能填入 run 创建时间或恢复时间。
- 文件状态使用精确字段集合。`startedAt` 为 `null`、数字、空串、非规范 ISO 字符串，或状态带有额外字段都会拒绝读取；`pending` 不允许带时间。损坏文件会失败关闭，不猜测修复。
- 开始时间采用墙上时钟 ISO 字符串，便于持久化和后续远端使用；持续时间沿用 `performance.now()` 的单调计时，不通过两个墙上时钟值相减重算。两者不可互换。
- 本 slice 仅修改本地 run item 状态类型、状态转换和文件解析；不加远端 hook、remote run ID、网络调用、HTTP/UI 或配置项，不修改 runner 和 provider 行为。

## 真实源码路径与关键符号

- [types.ts](../../packages/personal-web/src/evaluation/types.ts)：`EvaluationRunItemState` 为 `running.startedAt` 保持必填，为已有终态保留可选 `startedAt`。
- [run-controller.ts](../../packages/personal-web/src/evaluation/run-controller.ts)：`LocalRunController.execute()` 记录并传递时间；`stateForOutcome()` 将同一时间写入评分或失败终态；`replaceRunningItems()` 保留恢复前的时间。
- [run-store.ts](../../packages/personal-web/src/evaluation/run-store.ts)：`parseItemState()` 按状态解析字段；`isIsoTimestamp()` 实施规范 ISO 校验；`isOptionalStartedAt()` 兼容旧终态缺字段；`hasExactKeys()` 拒绝额外字段。
- [snapshot-store.ts](../../packages/personal-web/src/evaluation/snapshot-store.ts)：`parseItem()` 和 `parseValidation()` 读取并核对 `invalid_input` 标签；调度器消费已验证标签，不在运行时重新解析样本 schema。
- [evaluation-run-store.test.ts](../../packages/personal-web/test/evaluation-run-store.test.ts)：覆盖旧终态无 `startedAt` 的读取、规范时间新实例读回、非法时间、额外字段与 `pending` 时间拒绝。
- [evaluation-runs.test.ts](../../packages/personal-web/test/evaluation-runs.test.ts)：覆盖 runner 调用前已持久化 `running.startedAt`、score 0/1、invalid input、超长输出、基础设施失败、取消、deadline、恢复和 deadline 前未调用 runner 的 pending 行为。
- 前置知识卡：[0018 Opik 固定版本数据集快照](0018-opik-evaluation-snapshot.md)、[0019 本地评测状态恢复](0019-isolated-pi-faux-runner.md)、[0020 Opik 写入客户端与永久发送 claim](0020-opik-evaluation-claims.md)、[0021 手工任务集发布](0021-task-set-publication.md)。后续编排边界见 [3c-1 实施计划](../superpowers/plans/2026-12-04-evaluation-execution-timing.md)。

## 已执行验证与当前状态

- 根串行复跑四个 Node 测试文件 49/49，session 68298 exit 0、8.64 秒；其中本片 `evaluation-run-store.test.ts` 与 `evaluation-runs.test.ts` 共 37 项，另两个既有 task-set/runner 测试共 12 项。
- 根完整 `npm run check` session 5261 exit 0；Biome 检查 2,866 个文件、45 秒、No fixes applied，完整检查链结束。既有 npm 配置 warnings 保留。
- 独立 spec 与 quality 最终复核各自 49/49 PASS；quality 复核无 Critical、Important、Minor，0 fail/skip，子模块已验收。
- 实施者报告：新测试首轮曾有测试编写错误；修正后在旧实现上重跑，8 项断言按预期失败。这是作者报告的 RED 证据，根没有在旧代码上重新演示；这 8 项不是 8 个互不相关的生产缺陷。真实运行测试从 runner 内读取已持久化的 `running.startedAt` 并与结果终态比较；恢复用例通过预置持久记录模拟旧 `running`，不代表实际 OS kill。
- 五个冻结文件的 SHA-256 与根上次验证相同，本次未发现源码变化，也无需为相同代码重跑测试/check。本片未运行真实 Opik 写入、HTTP/UI、真实模型或收费 provider，没有构建新 `dist/`；没有验证真实 OS kill、断电或 `fsync` 持久性。

## 常见失败模式与边界

- 终态构造时重新取当前时间，会丢失真实开始时间；应沿状态转换传递已持久化的值。
- 把 `startedAt` 说成 provider 接收请求的时间，会夸大本地证据；runner 调用前仍有状态写入与调度步骤。
- 把 `invalid_input` 的时间说成重新验证 schema 或 provider 执行，会错误描述该分支；它消费的是 snapshot 已保存并核验的标签。
- deadline 在 runner 调用前到期时，样本仍为 `pending`，没有开始时间；不要把“先写入 running”误说成 provider 确实已启动。
- 旧终态缺少时间表示历史证据缺失，不应由 run `createdAt`、UUID、恢复时间或默认 0 补齐。
- 把 `durationMs` 当作墙钟时长，或把 unknown duration/token 当 0，会混淆单调计时和持久化时间证据。
- 本地测试只模拟恢复记录和未知 lease；它不证明跨进程锁、OS 进程崩溃、主机断电或文件系统断电级持久性。
- 3c-2a 正在实施远端身份与 experiment prepare 基础组件，包含 remote-run-store、experiment-preparation、外部 signal GET 与纯 snapshot match；本片尚无测试/验收。逐项结果与 controller 挂接仍属后续 3c-2 工作，comparison 和 HTTP/UI 更后续。本片没有完成这些功能。

## 可学习点与可选练习

可学习 tagged union 如何表达必需与可选字段、文件解析器如何在信任边界兼容旧记录、wall-clock 时间与单调 duration 的区别，以及恢复时如何保留已知事实而不重跑结果未知的操作。

可选练习：沿 `execute()` 跟读一个正常 score 0 样本的 `startedAt`，再对比 `invalid_input` 分支；检查 `replaceRunningItems()` 如何处理旧 `running` 项；在临时测试记录中分别删除终态时间、把它设为非规范 ISO 字符串和给 `pending` 加时间，观察 store 对“缺失证据”与“非法字段”的不同处理。练习不作为工程推进条件。
