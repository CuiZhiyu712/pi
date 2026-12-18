# 0019：隔离 Pi faux runner 与本地评测状态恢复

记录日期：2026-12-03。**E1 Slice 2（2a + 2b）已验收**：规格与代码质量复审最终双 PASS；2a runner 定向测试 7/7；2b task set、run store、run controller 三个测试文件 38/38（分别为 5、15、18）。各审查者对最终 38 项串行独立复跑均通过。修复后的根独立 `npm run check` exit 0：Biome 检查 2,858 个文件、44 秒、No fixes applied；既有 `min-release-age` 配置 warning 未改依赖。未运行完整 E1 五文件 69 项组合，不应将其描述成已验证。

本 slice 是 source-only：没有新构建 `dist/`、没有 HTTP/UI 接入、没有 E1 Opik 远端写入，也没有真实模型调用。Slice 1 的真实 Opik 只读 11 GET 记录见[知识卡 0018](0018-opik-evaluation-snapshot.md)，本次没有重跑 smoke。E1 整体、Slice 3–4 仍未完成。前置知识：0018、JSON/tagged 状态机、Promise/async、AbortSignal、文件原子发布。

## 问题与解决方案

逐样本 runner 之外还需要一个可恢复的调度器：例如样本 A 已开始、样本 B 尚未开始时宿主退出，恢复时不能悄悄重跑 A，因为上次 provider 调用的结果可能未知；同时，run 的汇总状态也不能与各 item 状态矛盾。Slice 2 增加本地不可变 task set、固定 snapshot 引用、逐样本持久化、单 run lease、取消和显式恢复。执行器仍是 2a 的隔离 Pi SDK faux runner。

### 2a：隔离单样本执行器

- 每个 `EvaluationRunner.run()` 创建新的 TEMP scratch root，里面有独立 `cwd/fixture.txt` 和 `agent/` profile、内存 `SettingsManager`/`SessionManager` 与独立 `ModelRuntime`；资源加载器关闭 extensions、skills、prompt templates、themes 和 context files。expected answer 不在 runner request 内。
- profile 使用假 bearer key、固定 faux model 和随机端口 `127.0.0.1` provider。实际请求走 `/v1/chat/completions`；provider 固定要求两轮协议：首轮请求 `read({path:"fixture.txt"})`，第二轮必须包含 Pi 工具真实读回的 fixture 才返回 `faux-e1-v1:<fixture>`。完整两条 request body 都检查不含 gold sentinel。
- 工具 allowlist 为 `read`、`grep`、`find`、`ls`。`ModelRuntime.create()` 的 `allowModelNetwork: false` 与 `refreshOnCreate: false` 控制创建期间的模型目录请求；这不是通用网络 sandbox，runner 实际模型请求仍由测试拦截并验证只到 loopback faux provider。工具 allowlist 与 scratch `cwd` 也不是 OS 文件访问 sandbox。
- `predictionOutcome()` 取最后一条 assistant 文本；UTF-8 超过 8 KiB 返回 `task_failed: output_too_large`。Pi/provider 初始化错误、provider/tool 错误和清理错误分别保留为 infrastructure failure，不产生 score。
- `finally` 路径等待取消、abort/dispose session、等待 runtime credential writes、关闭 faux server，再删除本次确切 scratch root。预取消不建立资源；初始化失败和 provider failure 均验证自己的资源已清理。
- 取消测试触发于首个真实 loopback provider response 已返回 HTTP 200、但 Pi SDK 尚未消费 response body 时；观察到一条请求、`cancelled` outcome 与清理。它没有验证 SDK 已消费 response chunk 后取消。

## 核心概念与数据流

1. `parseEvaluationTaskSet()` 在未知 JSON 边界校验严格 schema。`name` 和每个 `sampleId` 必须非空，sample ID 唯一，样本数为 1–200；`input` 和人工填写的 `expectedOutput` 可为空字符串。每个字段最多 8 KiB，task set JSON 最多 8 MiB。task set sample ID 是本地文本标识，不是 Opik item UUID。
2. `EvaluationTaskSetStore.create()` 对通过校验的内容计算 SHA-256，并以该 hash 同时作为 `taskSetId` 与 `contentHash`，写入 `agentDir/platforms/opik/evaluations/task-sets/<hash>.json`。同内容复用已有文件，不同内容产生新 ID，不覆盖旧 task set。此 hash 是本地内容身份，不代表远端 Opik 版本。
3. `EvaluationTaskSetStore` 保存不可变的本地原始 task set；已验收的 Slice 3b 增加 `EvaluationTaskSetPublisher.publish()`，显式发布 dataset/items 并读回固定版本形成 snapshot（见[知识卡0021](0021-task-set-publication.md)）。`LocalRunController.create(snapshotId)` 仍只接受已读回的不可变 snapshot；没有直接从本地 task set 启动 run 的路径。
4. run record 保存 `snapshotId/contentHash`、Opik target、dataset/project/version 身份、runner/evaluator 版本、创建与 deadline 时间、样本 ID 及 item 状态；它引用 snapshot，不复制 gold answer。run item ID 来自固定 Opik snapshot，必须满足 Opik UUID 校验；不能把本地 task set 任意文本 ID 当成该字段。
5. `LocalRunController` 在第一次 await 前同步占用模块级进程门闩。只有同一个 controller 对同一个 run 的重复 `start()`/`resume()` 共享同一启动 Promise；`EvaluationRunHandle` 返回 `{ run, completion }`。同进程最多一个 run 活跃。门闩用于拒绝重复调度，不授予不同 controller 对运行中 run 的读取、取消或释放权限；读写权限还要求持有对应 store 创建的 lease 对象。
6. 调度器先核对 snapshot 与 run 的绑定，再获取每 run 独占 `.lease`。开始样本前先将 item 写为 `running`；调用 runner、按 `exact_match` v1 严格字符串相等评分后，先持久化该 item 终态，再调度下一条。只有 runner 的 `result` 产生 0/1 分数；invalid input、超长输出、基础设施错误和取消均不转成 0 分。失败或取消会保留已完成 items。
7. `performance.now()` 在 runner 调用前后取样，记录的 `durationMs` 覆盖 runner 初始化、Pi 执行和 runner 清理；不包含 scheduler 的持久化开销。当前没有 token usage 证据，不记录 tokens，也不填 0。固定 faux provider 只验证 Pi SDK、工具调用和结果收集链路，不评价任意 LLM 能力。
8. 用户取消会等待 runner 清理及最终状态写入；活动 item 标记 cancelled，未开始项仍 pending。10 分钟 deadline 不续期；到期时活动项记为 `interrupted: deadline_exceeded`，后续 pending 项不运行。run 保存原始 deadline。
9. 发现 `.lease` 时 `read()` 返回 `recovery_required` 和精确路径，不推断 PID/host，也不自动回收。必须先关闭所有 workbench 实例，再由用户删除提示的精确 lease 文件，然后显式 resume。测试通过预置 lease 文件模拟未知 owner；没有验证真实 OS 进程崩溃、宿主重启或断电恢复。显式恢复只处理 pending items；之前处于 running 的 item 不会自动重跑。未过原 deadline 的显式 resume 会将它标为 `interrupted: process_restarted`；原 deadline 已过则标为 `interrupted: deadline_exceeded`，且不启动 provider、不延长 deadline。

## 持久化与状态取舍

- task set 和 snapshot 使用临时文件、`wx` 创建及 hard link 发布；run 创建使用临时文件及 hard link，更新使用临时文件及 rename。目录创建指定 `0700`、文件指定 `0600`。测试核对原子可见性、冲突与损坏内容；没有调用 `fsync`，因此不承诺断电级持久性。
- run record 上限 4 MiB，持久化 prediction 上限 8 KiB；解析时检查 run/item tagged states、目标身份、UUID、计数、尺寸和跨字段语义。无效或损坏文件拒绝读取，不尝试猜测修复。
- `.lease` 用 `wx` 互斥并只由创建它的 lease capability 释放。并发 lease 测试是同进程两个调用者竞争，不是两个真实 OS 进程。根路径不同而 run ID 相同的 controller 只能读各自根目录的 record；同根不同 controller 也不能拿到对方的 lease 权限。
- P2 状态校验修正了终态矛盾：旧 validator 可让 `cancelled` 或 `failed` 汇总掩盖 interrupted item、让 cancelled 掩盖 infrastructure failure、接受非首个 interruption reason / infrastructure code，或在没有 interrupted item 时接受 `process_restarted`。六个文件语义用例先 RED 后 GREEN；最小生产修复只在 `run-store.ts`，对应测试在 `evaluation-run-store.test.ts`。validator 现在遵循 controller 的优先级：第一个 interrupted item，其次第一个 infrastructure failure，其次 cancelled，再处理 pending/deadline，最后才 completed。进行中的 resume 过渡可以同时含旧终态和 pending item。
- scheduler 双样本测试原来只数到一次 runner call；修正断言计数为 2 是测试修正，不是生产代码缺陷。deadline、初始化中取消/settle、空 snapshot、终态写失败等新用例最初已对旧实现通过，属于补充边界证据，不是本次生产修复。

## 真实源码路径与关键符号

- `packages/personal-web/src/evaluation/types.ts`：`EvaluationTaskSet`、`StoredEvaluationTaskSet`、`EvaluationRunItemState`、`EvaluationRunState`、`EvaluationRunRecord` 定义持久化数据结构。
- `packages/personal-web/src/evaluation/task-set.ts`：`parseEvaluationTaskSet()`、`parseEvaluationTaskSetJson()`、`EvaluationTaskSetStore.create()`/`read()` 负责输入校验、内容 hash 和不可变本地文件。
- `packages/personal-web/src/evaluation/snapshot-store.ts`：`EvaluationSnapshotStore.publish()`/`read()` 校验固定 snapshot 身份；run 依赖它恢复和核对绑定。
- `packages/personal-web/src/evaluation/runner.ts`：`EvaluationRunner`、`EvaluationRunnerOutcome`、`evaluateExactMatch()` 将 runner 输出与 expected 分开；runner 请求不含 expected。
- `packages/personal-web/src/evaluation/pi-sdk-runner.ts`：`createPiSdkEvaluationRunner()`、`runSample()`、`writeProfile()`、`predictionOutcome()` 为每个样本创建隔离的 Pi session/profile、memory settings、faux provider 和只读工具集，再清理自己的资源。
- `packages/personal-web/src/evaluation/faux-provider.ts`：`createFauxProviderServer()` 固定两轮 loopback 协议，要求真实 `read({path:"fixture.txt"})` 工具结果后才返回固定 prediction。
- `packages/personal-web/src/evaluation/run-store.ts`：`EvaluationRunStore.create/read/list/acquireLease/readOwned/update()` 管理 record 与 lease；`parseRunRecord()` 和 `validRunSemantics()` 校验文件与终态一致性。
- `packages/personal-web/src/evaluation/run-controller.ts`：`LocalRunController.create/start/resume/cancel/get/list/settle()` 管理同步进程门闩、串行执行、deadline 和显式恢复；`EvaluationRunHandle` 返回当前 record 与完成 Promise；`EvaluationRecoveryRequiredError` 提供精确 lease 路径。
- `packages/personal-web/test/evaluation-task-set.test.ts`：5 项 task set schema、限制、内容寻址及损坏文件用例。
- `packages/personal-web/test/evaluation-run-store.test.ts`：15 项 record、lease、大小/UUID 和状态交叉语义用例。
- `packages/personal-web/test/evaluation-runs.test.ts`：18 项调度、取消、deadline、恢复、跨 controller/root 权限和 Pi SDK 集成用例。
- `packages/personal-web/test/evaluation-runner.test.ts`：7 项隔离 runner、真实 Pi tool call、gold 不进入完整 provider wire、取消和清理用例。

## 已执行验证与结果

```powershell
node --test --test-timeout=20000 packages/personal-web/test/evaluation-runner.test.ts
node --test --test-timeout=20000 packages/personal-web/test/evaluation-task-set.test.ts packages/personal-web/test/evaluation-run-store.test.ts packages/personal-web/test/evaluation-runs.test.ts
npm run check
```

- 2a runner：7/7 通过；2b 三文件：task set 5/5、run store 15/15、controller 18/18，共 38/38。规格和质量复审最终双 PASS；每位审查者均独立串行重跑最终 38 项。
- 历史验证曾记录初包 30/30 及质量复审时 E1 五文件 61/61；之后质量审查发现 run-store 终态语义 P2，六个文件矛盾用例经 RED→GREEN 修复。因此最终 Slice 2 只按修复后 2b 的 38/38 与独立 runner 的 7/7 记录；没有最终修复后五文件 69/69 的证据。
- 最终根独立 `npm run check` exit 0，Biome Checked 2,858 files in 44s，No fixes applied；固定依赖年龄配置仍有既有 `min-release-age` warning，没有因 warning 更新依赖。完整 check 包含固定版本、runtime、TS import/entry/install-lock、两个 tsc 与 browser smoke 检查。
- 2b 运行记录由预置 snapshot 与 faux runner 驱动；另有一项通过实际 `createPiSdkEvaluationRunner()` 完成的本地 controller 样本 run。均为本地测试，没有连接 Opik 写入端点。
- 未在最终 P2 修复后重跑 E1 五个测试文件的 69 项组合；Slice 2 的验证范围只写 7 + 38。没有运行 `npm test`、服务或真实 provider。

## 常见失败模式与后续边界

- 把 task set 的本地 hash 当作已发布 Opik version，或直接运行未发布 task set。需要 Slice 3 发布、读回并固定具体 Opik dataset/version 后才可创建 run。
- 把 `expectedOutput` 放进 `EvaluationRunnerRequest`、Pi prompt 或 faux wire，会泄漏 gold。当前完整 provider wire 测试检查 gold sentinel 不出现。
- 把 task failure、infrastructure failure、cancel 或 interrupted 当成 score 0，会污染准确率。只有正常 result 才执行 exact match。
- 看到 `.lease` 就按 PID 或文件年龄自动删掉，会有另一个 workbench 仍在运行的竞态。当前只能按精确路径人工恢复。
- 把同进程并发 lease 测试描述为跨进程互斥验证，或把已模拟的 lease 删除描述成真实宿主崩溃恢复，都会超出证据。
- 最终回归也覆盖了早期红测暴露的权限和文件边界：同根第二个 controller 不能把别人的 lease 当成自己持有，另一个根下的相同 run ID 只读写本根 record；lease `unlink` 失败会留下可见 lease 并报告错误，但不会卡住进程门闩；run record 会拒绝超过 8 KiB 的 prediction 和非 Opik UUID 的 snapshot item ID。
- 把 `cwd` 和工具 allowlist 说成 OS 文件系统 sandbox；目前 faux runner 只读取自身 fixture，不提供通用 OS 隔离。
- 把固定 faux 预测分数说成模型质量、或把没有测到的 token usage 写成 0；两者都没有证据。
- cleanup 失败时调度停止并返回 infrastructure failure。终态文件写失败会保留 `running` record 和 lease，不能自动重跑已开始样本；lease release 失败也保留可见 lease，但进程门闩会清除，不会挡住其他 run ID 的新启动。只有恢复这个旧 run 时，才需要人工关闭所有实例并清理它的精确 lease。
- 非阻断后续：`EvaluationRunStore.list()` 目前并行读取全部历史记录，需评估分页/流式读取但不能截断或删除历史；2a TEMP 前缀集合检查可能被另一独立 E1 实例干扰，精确 scratch root 清理已验证、测试需串行；计时预算的 `Date.now()` 可后续评估单调时钟。这些不是 Slice 2 验收阻塞项，本次未改源码。
- Slice 3a claim/client 与 3b task-set 发布/固定版本读回已分别验收，见知识卡0020/0021；完整 Slice 3 的 run experiment/trace/score/item 写入、核对与 comparison 尚未实现。Slice 3c-1时间证据已验收，见知识卡0022；在3c-1验收时，3c-2a远端身份与experiment准备组件仍在实施（详见[独立计划](../superpowers/plans/2026-12-04-opik-experiment-preparation.md)）；逐项结果、controller挂接、comparison和HTTP/UI当时均未实施，后续状态见本卡增补。Slice 4 HTTP/UI未实现，E1整体和真实模型评测仍未完成。

## 可学习点与可选练习

可学习 tagged union 如何在文件边界拒绝矛盾状态、不可变内容 hash 与远端版本身份的区别、`wx` lease capability 与同步进程门闩的职责分离、runner 清理如何参与实测 duration，以及为什么恢复只执行确定 pending 的样本。

可选练习：修改 task set 的 expected 一处字符并观察 content hash 改变；把同一 run record 改成 aggregate `cancelled` 但保留 interrupted item，沿 `validRunSemantics()` 看为何拒绝；预置 lease、验证 `recovery_required` 返回精确路径后再按人工流程显式 resume。练习不作为工程推进条件。

## 后续增补：Slice 3c-1 本地 startedAt

2026-12-04，E1 Slice 3c-1 子模块完成验收。Slice 2 上述历史范围、日期与 2a 7/7、2b 38/38 记录不变；本节只补充后续对 run item 时间证据的扩展。独立 spec 与 quality 最终复核均 PASS，各自49/49；quality 无 Critical、Important、Minor，0 fail/skip。根串行复跑四个 Node 测试文件49/49（本片 run-store/controller 37项，task-set/runner 12项；session 68298，8.64秒），根完整 `npm run check` session 5261 exit 0，Biome 2,866 files/45s/No fixes applied；既有 npm 配置 warnings 保留。根复核五个冻结文件 SHA-256 与上次验证相同，无代码变化，不需重跑。

Slice 2 原先在持久化 `running.startedAt` 后转为 scored 或失败终态会丢失该值。现在 `EvaluationRunItemState` 终态带可选 `startedAt`，`LocalRunController.execute()` 将同一个时间写入 scored（score 0/1）、task failure、infrastructure failure、已开始的取消和中断；`replaceRunningItems()` 把恢复中的 running 改为 interrupted 时保留原值。`invalid_input` 使用本次消费已验证 snapshot 标签时的处理开始时间，不调用 runner、不补 duration。runner 调用前 deadline 到期仍可回到无时间的 pending。`run-store.ts` 的 `parseItemState()` / `isIsoTimestamp()` 接受规范 ISO；旧终态没有时间时保持缺失，不从 run 创建或恢复时间伪造。具体数据流、边界和测试见[知识卡0022](0022-evaluation-execution-timing.md)。

实现者报告测试修正后旧代码有8项预期 RED；这属于作者报告，根未在旧代码上复演，也不等同于8个独立生产缺陷。实际运行用例在 runner 内读取已持久化的 startedAt，再与终态值比较；恢复用例模拟旧 running 记录和未知 lease，不是对真实 OS kill 的测试。本子模块没有真实 Opik 写入、HTTP/UI、新 `dist/` 或收费 provider。以上为3c-1验收时的状态：当时完整Slice 3/E1未完成、3c-2a尚在实施。之后3c-2a准备组件与3c-2b publisher分别完成验收（见[0024](0024-experiment-preparation.md)和[0025](0025-opik-run-item-results.md)）；3c-2c controller生命周期source-only组件于2026-12-05完成验收（见[0026](0026-evaluation-controller-lifecycle.md)）。experiment终态、comparison、产品HTTP/UI和完整Slice 3/E1仍未完成。

## 后续增补：Slice 3c-2c controller 生命周期

2026-12-05，controller开始要求显式传入生命周期依赖：`{ kind: "local" }` 保留本地执行路径，`{ kind: "opik", target, preparer, publisher }` 提供远端准备与单项发布 hooks。`LocalRunController` 按tagged variant串行协调run与item状态；传入哪种依赖必须明确，不能省略并依赖空hook默认值。实现、运行顺序、远端未决/恢复语义和测试证据见[知识卡0026](0026-evaluation-controller-lifecycle.md)。

该组件在源码层接入 preparer、runner 和 publisher，source-only faux 验收于2026-12-05通过；所有生命周期构造点仍仅在tests，没有产品integration/HTTP/UI。它没有改变本卡的 Slice 2 历史范围：2a runner 7/7、2b三个文件38/38及修复后根check的旧结果仍是当时各自的验收记录，不代表3c-2c新增69项或整个E1完成。experiment终结、comparison、Slice 4与完整E1仍待实现。