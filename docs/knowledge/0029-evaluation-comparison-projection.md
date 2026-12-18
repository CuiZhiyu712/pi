# 0029：E1 同版本比较矩阵投影

状态：完成（仅 source-only 投影组件；不是完整 Web 比较功能，E1 尚未完成）。  
完成日期：2026-12-06  
前置知识：[0018](0018-opik-evaluation-snapshot.md)、[0024](0024-experiment-preparation.md)、[0025](0025-opik-run-item-results.md)、[0026](0026-evaluation-controller-lifecycle.md)。  
范围：校验已取得的 Opik comparison 页与本地 run/snapshot/remote intent 绑定，并返回完整 snapshot 顺序的单 run 或双 run 比较矩阵。

## 解决的问题

Opik comparison 的 `total` 只统计至少关联一个所选 experiment item 的 dataset item，不是固定 dataset snapshot 的样本总数。假设本地 snapshot 有 A、B 两行，但远端目前只有 A 的关联，Opik 返回 `total = 1`。直接按远端响应绘表会让 B 消失；本组件按完整 snapshot 补回 B，并把各列 B 结果标为 `association: "missing"`。

Opik feedback score 顶层 `value` 还可能是多个作者值的平均数。例如同一 trace 上一个作者记 0、另一作者记 1，顶层可显示 0.5。比较投影不把这个聚合值当作所选 run 的成绩；它使用本地已持久化的 item state，并将远端页限制为关联证据。返回值明确标记 `resultsSource: "local_run_record"` 和 `remoteVerification: "association_only"`。

## 核心概念

- **严格选择解码**：`parseEvaluationComparisonSelection(value: unknown)` 只接受含精确字段的 `single` 或 `pair` 选择；run ID 必须是小写规范 UUID，pair 的两个 ID 不得重复。未知输入只在这里作为 wire 值校验。
- **已解析绑定**：`buildEvaluationComparison()` 接收一个 snapshot、一个或两个 `{ run, remoteIntent }` 绑定和只读页序列。它先核对 run 与 snapshot/intent 的 target、workspace、snapshot ID/hash、dataset/project/version ID/hash、runner/evaluator 和完整 item 顺序，再读取任何比较页。
- **窄的远端证据**：每个远端 dataset item 必须属于 snapshot，含至少一个所选 experiment 的 item 关联。关联的 experiment ID、dataset item ID、experiment-item ID 和 trace ID 必须与 remote intent 对应项完全匹配。每个 run/item 只允许一个关联；陌生 experiment、未知/重复样本及错绑 ID 都使整份投影失败。
- **完整本地矩阵**：输出行始终按 snapshot 的 item 顺序生成。input 和 expected output 只复制 snapshot 的有效 schema validation；无效样本保留校验原因。run 的 aggregate 和每项 scored、task_failed、infrastructure_failed、cancelled、interrupted、pending、running 状态都保留。
- **局部准确率**：每列只对本地 scored item 求平均。分数 0 是有效结果；错误、取消、中断和未决项不进入分母。没有 scored item 时 accuracy 为 null。错误、取消、中断、pending 和 running 数分别保留，aggregate 失败不会被投影成成功。

## 数据流

~~~
HTTP/调用方 unknown selection
  → parseEvaluationComparisonSelection()
  → 调用方从已验证的本地 store 读取 run、snapshot、remote intent
  → buildEvaluationComparison(snapshot, selectionBindings, pages)
  → 先拒绝本地身份/顺序不匹配
  → 校验最多 8 页的 unknown DTO 与 intent 关联
  → 按完整 snapshot 顺序投影 local states、计数与关联状态
~~~

这个模块不发 HTTP 请求。上游受限 transport 已负责比较响应的 4 MiB 限制；投影不会为了重复计算完整 DTO 的序列化字节而再复制响应。页大小固定为 25，snapshot 上限为 200 项，因此至多 8 页。远端 total 可为 0 或少于 snapshot 项数，但必须与稳定页数、每页预期行数和唯一远端 dataset item 数一致。

## 设计取舍与边界

- 输出只构造允许的字段，不透传 remote 的 data、metadata、comments、cost 或 feedback scores。远端数据里的额外字段可以忽略，但不能成为展示数据来源。
- “matched”只说明远端页上的 experiment-item 与本地 remote intent 的预期 ID/trace 关联相符；它不证明 trace 作者、feedback score 作者或远端 experiment 的当前终态。本组件没有 fresh experiment/trace 读取，也不替代 publisher 的作者分数读回。
- 本地 scored 结果即使远端关联缺失也仍按本地事实显示；关联缺失另列为 missing，绝不转换为 0 分。反过来，远端关联存在也不会把 pending、failed、cancelled 或 interrupted run 改写为完整成功。
- 输入的 snapshot、run 和 remote intent 假定来自各自已校验的 store；本模块校验它们之间的声明绑定，不复制 store 的完整 schema parser。comparison 页是 unknown wire DTO，因此在此处显式校验字段类型和关联。
- 本组件没有网络编排、fresh 远端终态核对、产品 HTTP/UI、controller 挂接或新 dist。没有访问真实 Opik、真实 provider、profile 或密钥；不代表完整 E1、Slice 3 或 Web 比较功能完成。

## 源码与来源

- [比较投影实现](../../packages/personal-web/src/evaluation/comparison.ts)：公开入口 `parseEvaluationComparisonSelection()`、`buildEvaluationComparison()`；绑定校验 `assertRunSnapshotIntentBinding()`；页/关联校验 `validateComparisonPages()`、`parseExperimentItem()`；本地列统计 `buildColumn()`；结果白名单复制 `copyValidation()`、`copyRunState()`、`copyItemState()`。
- [比较投影测试](../../packages/personal-web/test/evaluation-comparison.test.ts)：覆盖 single/pair、绑定冲突、0/25/26/200 项及 total=0/子集、乱页/重复/陌生关联、201 项拒绝、snapshot 补行、本地 0 分、未评分 null、额外 wire 字段隔离和各 run/item 状态。
- [已有远端 intent 类型](../../packages/personal-web/src/evaluation/remote-run-store.ts)：`EvaluationRemoteRunIntent` 与 `EvaluationRemoteRunItemIds` 提供稳定的 experiment、trace、experiment-item 和 dataset-item 对照。
- [已有评测状态类型](../../packages/personal-web/src/evaluation/types.ts)：`EvaluationDatasetSnapshot`、`EvaluationRunRecord`、`EvaluationRunState`、`EvaluationRunItemState` 与 `EvaluationSampleValidation` 是本投影的本地数据合同。
- 固定来源：[Opik 比较源码审计](../research/2026-12-05-opik-comparison-source-audit.md) 与 [E1 合同](../research/2026-12-03-opik-evaluation-contract.md)。来源锁定 Opik 2.3.9、commit `e74191da38197bbc47c24947736e99ed5c9de5f6`；本卡未进行新的网上调研。实现范围见[并行评估组件计划 A 段](../superpowers/plans/2026-12-06-parallel-evaluation-components.md)。

## 最终验收与验证记录（2026-12-06）

- 本模块独立 SPEC 与 QUALITY 最终复核均 PASS。
- 作者最终定向测试：`node --test --test-timeout=30000 packages/personal-web/test/evaluation-comparison.test.ts`，13/13 通过。TDD RED 首次因目标模块尚不存在而得到 `ERR_MODULE_NOT_FOUND`；该结果只证明新模块尚未实现。
- root 在新 controller 与 A 的最小组合复跑 37/37，其中 A 为 13 项。整批完整 `npm run check` session 94110：EXIT 0，Biome 检查 2,886 files，37 秒，No fixes applied；仅有既有 npm 配置 warnings。
- 最终冻结源码 SHA-256：
  - `packages/personal-web/src/evaluation/comparison.ts`：`ECF8273882A3E8064310DE8CBDA2C4C396B3C315FFC5908DCF47A2CF966F3324`
  - `packages/personal-web/test/evaluation-comparison.test.ts`：`90F9146469C84BD76781CB8EEB023F4BB960950063D0C32F0D49427CB4BE8A9C`

## 常见失败模式

- 把 Opik `total` 当作 snapshot 总数，导致没有远端结果的样本行消失。应以固定 snapshot 决定矩阵行，并为缺失远端关联保留 missing。
- 把顶层平均 feedback score 当作当前 run score。它可能混合多个作者；此处唯一数值来源是已持久化的本地 run item。
- 把 missing、task_failed 或无 score 当 0。0 只表示本地 scorer 记录的有效 scored 结果；错误不进 accuracy 分母，没有 scored 结果就返回 null。
- 把“关联 ID 匹配”说成“分数或 experiment 已远端核验”。本模块只验证关联；作者级 score 读回和 experiment fresh 终态核对属于别的流程。
- 宽松接受页号跳跃、total 变化、重复 dataset item、非所选 experiment 或 intent 中 trace 不同的关系。这些情况不能发布部分矩阵，必须整体失败。
- 把本地无效 snapshot data 或 comparison DTO 原字段直接返回。只有有效 validation 的 input/expected 与显式挑选的 run state 可以进入投影。

## 可学习点与练习建议

- 沿 `buildEvaluationComparison()` 追踪一次 pair：先看 run/snapshot/intent 的逐字段绑定，再看每页怎样把 experiment ID 映射到预期 trace 与 experiment-item ID。
- 用两行 snapshot 画出“远端只返回一行”的矩阵，说明 total=1 为什么不代表 snapshot 只有一项。
- 手算一个列：scored 为 0、1，另有 task_failed、cancelled 和 pending；验证 accuracy=0.5、scored 分母为 2，其他状态只进各自计数。
- 可选练习：在 faux 页中分别篡改 total、dataset_item_id、trace_id 和额外 metadata，确认前 3 类导致整体拒绝，而额外 metadata 不会出现在结果中。不要连接真实 Opik 服务。

## 后续只读编排

本卡所述 `buildEvaluationComparison()` 仍是纯投影，不发请求、不写本地状态。2026-12-06 新增的 [0031 只读比较读取服务](0031-evaluation-comparison-read-service.md) 在 GET 父 experiment 与受限分页、完成本地绑定检查后调用此投影；它在开始和返回前拒绝观测到的 lease 或 pending/running aggregate。父状态与分页不是同一事务，结果固定标记 `remoteCompletion: "not_asserted"`。该 service 目前 source-only，未接 HTTP/UI，不代表完整 E1。
