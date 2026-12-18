# 0043：MLflow结果固定投影

完成日期：2026-12-10

**状态：完成（2026-12-10；本地source-only C1纯投影；C整体与完整E2未完成）。** 本片把0039已保存的合法winner转换为确定的MLflow `LogBatch` payload和摘要，不执行IO、不持久claim、不发送指标。作者最终定向测试9 tests/3 suites/9 pass EXIT0，完整`npm run check` EXIT0（2911 files/36s/No fixes，保留既有npm warnings）；独立SOURCE SPEC与QUALITY均最终PASS。作者执行测试和check；root全文读取冻结源码、测试与最终原始输出并核SHA，没有亲自运行。源码/test的SHA及原始证据见[验证README](../validation/2026-12-10-mlflow-result-projection/README.md)。

前置：[0039本地评测运行持久化](0039-ml-evaluation-persistence.md)、[0040 MLflow Tracking窄客户端](0040-mlflow-tracking-client.md)、[0042 MLflow run preparation](0042-mlflow-run-preparation.md)。合同、C1计划和C2后续计划见[冻结C合同](../superpowers/specs/2026-12-10-mlflow-result-publication-design.md)、[C1实施计划](../superpowers/plans/2026-12-10-mlflow-result-projection.md)及[C2 store计划](../superpowers/plans/2026-12-10-mlflow-result-store.md)。

## 解决的问题

本地MLflow结果需要一份固定、可重复核对的指标payload。若发送层在不同调用中重新取时间、改参数顺序或把原始预测文件摘要与规范化预测摘要混用，即使来源是同一份0039结果，也会得到不同的请求内容。C1将一个已校验的本地记录和调用方提供的remote run ID变成确定结构，并为后续C2持久化和C3发送建立稳定输入。

C1不证明payload已保存或发送。调用方需自行从0039取得winner并提供已核对的`remoteRunId`；本模块不连接A/B/C2或MLflow。

## 核心概念

### 输入与输出身份

公开类型`MlflowResultProjection`包含`schemaVersion: 1`、固定`kind`、`evaluationId`、`localRunContentHash`、`payload`和`payloadHash`。`projectMlflowResult(record, remoteRunId)`把`record.runId`放入`evaluationId`，把`record.contentHash`作为本地记录身份，并将调用方给出的远端ID写入`payload.runId`。

`remoteRunId`必须匹配`^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`。`record.createdAt`经`Date.parse()`后必须为非负安全整数。任一边界失败都抛固定`TypeError("Invalid MLflow result projection input")`。其余字段来自0039已校验的typed winner；C1不重复walk或shape-check该记录。

### 固定payload配方

Metrics严格只有两条，顺序固定，时间来自记录自身，step均为0：

| 顺序 | key | value | timestamp | step |
| --- | --- | --- | --- | --- |
| 1 | `personal_agent_accuracy` | `record.result.accuracy` | `Date.parse(record.createdAt)` | 0 |
| 2 | `personal_agent_macro_f1` | `record.result.macroF1` | 同上 | 0 |

Params严格有八项并按固定顺序输出：

| 顺序 | key | 来源 |
| --- | --- | --- |
| 1 | `personal_agent_result_schema` | 固定字符串`classification_metrics_v1` |
| 2 | `personal_agent_dataset_id` | `record.result.datasetId` |
| 3 | `personal_agent_annotation_version_id` | `record.result.annotationVersionId` |
| 4 | `personal_agent_prediction_file_sha256` | 原始预测文件的UTF-8字节SHA |
| 5 | `personal_agent_prediction_sha256` | test顺序规范化预测的SHA |
| 6 | `personal_agent_class_order_sha256` | `record.result.classOrderSha256` |
| 7 | `personal_agent_test_count` | `String(record.result.testCount)` |
| 8 | `personal_agent_provenance` | `record.result.provenance.kind` |

`tags`始终为空数组，不覆盖B创建对象时写入的身份marker。Payload不包含类别标签、矩阵、rows、样本ID、文件路径或其他文本内容。每次投影各自创建metrics和params数组，不修改输入记录，也不克隆或冻结整个record。

### payload摘要

`payloadHash`是以下版本化UTF-8 JSON数组的SHA-256小写hex：

```text
["personal-agent:mlflow-result-payload", 1, payload.runId,
 metrics.map(m => [m.key, m.value, m.timestamp, m.step]),
 params.map(p => [p.key, p.value]), []]
```

这里的序列化只用于一次摘要配方；它不是对象比较方式。远端run ID变更会改变`payload.runId`和摘要，但不会改变`evaluationId`、`localRunContentHash`或其他指标/参数。

## 数据流

```text
0039 MlEvaluationRunStore.read(evaluationId)
    → 已校验的winner记录
    + 调用方提供已核对的remoteRunId
    → projectMlflowResult(record, remoteRunId)
    → {evaluationId, localRunContentHash, payload, payloadHash}
    → 后续C2可持久固定payload/claim（不属于C1）
    → 后续C3才负责唯一LogBatch与完整history读回（不属于C1）
```

## 设计取舍

- 首版只投影accuracy和macro F1两个总体指标。per-class F1、类别映射、混淆矩阵及逐样本rows仍在0039保存，但不展开成多条history；这样C3的完整历史查询规模固定为两个key。
- 只投影八个固定params，不把来源标记、验证结果或模型内容解释成认证。`personal_agent_provenance`只是0039记录的typed字段值；本卡不证明该值经过外部认证。
- 原始预测文件SHA和规范化预测SHA代表不同字节/规范化对象，分别保存在独立key中，不能互换。
- 使用记录自身`createdAt`，不取当前时间；使同一个winner的投影稳定。
- 只读typed winner需要的标量并创建小数组，不重新计算指标、不读当前D2、不遍历最多100类的rows/matrix，也不加deep-freeze或通用验证器。

## 真实源码与关键符号

| 文件 | 关键符号与职责 |
| --- | --- |
| [mlflow-result-projection.ts](../../packages/personal-web/src/ml/evaluation/mlflow-result-projection.ts) | `MlflowResultProjection`输出类型；`projectMlflowResult()`构造固定metrics/params、检查remote ID和时间边界、生成payload hash；`remoteRunIdPattern`界定远端ID本地值域。 |
| [mlflow-result-projection.test.ts](../../packages/personal-web/test/mlflow-result-projection.test.ts) | `withWinner()`通过真实0039 store创建、读回并清理own TEMP winner；`twoClassResult()`与`maximumClassResult()`构造合法fixture；`expectedMetrics()`、`expectedParams()`、`expectedPayloadHash()`独立构造预期。 |
| [0039 run-store.ts](../../packages/personal-web/src/ml/evaluation/run-store.ts) | `MlEvaluationRunStore.createOrRead/read`提供C1所消费的本地记录；C1自身不访问store。 |
| [0040 tracking-client.ts](../../packages/personal-web/src/ml/evaluation/mlflow-tracking-client.ts) | 提供`MlflowMetric`、`MlflowKeyValue`、`MlflowLogBatchInput`类型；C1仅type-import，不调用其网络方法。 |

## 验证与归属

- 唯一作者`/root/luna_max_mlflow_result_projection_impl`冻结源码SHA `2A1AB73AEAF9F0BCF8AF4982C13CBA208774A34E97BE75B11B15DB040504EB2D`（2,588 bytes）和测试SHA `DDCF8CD8FFF347FC587B1E467C1730DD42ABEAC310590F6296D313244921DDFA`（11,044 bytes）。
- 作者最终`node --test test/mlflow-result-projection.test.ts`报告9 tests/3 suites/9 pass EXIT0；作者最终完整`npm run check`报告EXIT0，2911 files/36s/No fixes，只有既有npm warnings。第一次check格式化两个目标文件后，作者全文复读并重跑定向测试和完整check。
- 原`contract_audit`的SOURCE SPEC及独立QUALITY `mlflow_run_preparation_quality`均对最终双SHA PASS，无问题。root读取冻结前后源码/测试和最终stdout/stderr并核SHA，没有亲自执行测试或check；没有session ID可记录。
- 五份stdout和两份check stderr按字节归档，保留原始TEMP来源、大小、SHA和执行者归属：[验证README](../validation/2026-12-10-mlflow-result-projection/README.md)。TEMP原始文件未改动；没有重建或删除日志。

## 常见失败模式

- 把`predictionFileSha256`当作`result.predictionSha256`，会混淆原始文件字节与规范化预测内容。
- 使用当前时间或更改metrics/params顺序会改变固定payload和`payloadHash`，恢复时不能再现同一输入。
- 把空`tags`改为写入创建marker，会扩大C1的字段所有权并覆盖B/C之间的既定边界。
- 将类别名、rows或矩阵放进payload会泄露本模块刻意不传输的内容，也会突破固定两history-key设计。
- 把`personal_agent_provenance=synthetic`称为外部验证认证，超出数据含义。测试中的synthetic情况只是在typed记录副本上替换字段，并未证明真实0039存储了一个经认证的synthetic winner。
- 非法时间测试使用绕过0039校验的typed copy；它证明C1的数值边界，不代表这类记录可由合法0039 store持久化。
- 把C1输出称作已发布指标是错误的：C1没有持久claim、`logBatch()`、HTTP请求、远端读回或receipt。

## 可学习点与可选练习

可以从`projectMlflowResult()`追踪record两个摘要字段与远端ID如何进入projection，再按数组顺序独立推导`payloadHash`。

可选练习，仅供学习，不是后续开发前置：

1. 手算两个指标的key、timestamp、step，并解释为什么不使用当前时间。
2. 对照payload hash数组，指出换remoteRunId后哪些字段保持不变、哪些字段变化。
3. 解释为什么原始预测文件SHA和规范化预测SHA必须用两个params表达。
4. 检查最大100类fixture的payload，确认标签、rows、矩阵没有泄漏；说明C3仍需要哪些持久claim与远端读回步骤。

## 未实现与未验范围

C1只生成本地确定投影。C2持久payload、永久claim与receipt仍在独立实现；C3尚未实现LogBatch、history读取、确认或取消/关闭编排。没有实际MLflow请求或部署、产品HTTP/UI、inputs/工件、run终态、总容量/历史、跨run比较或完整E2验收；本卡不是指标已发送或provenance已认证的证据。
