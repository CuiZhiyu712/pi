# 0030：ML 本地预测配对与分类指标

记录日期：2026-12-06。**状态：完成（纯本地 source-only 组件；不是完整 E2）**。本片实现严格 JSON 预测解码、与一个固定 D2 annotation snapshot 配对，以及确定性分类指标计算。它不读取文件或网络、不训练模型、不启动 MLflow、不持久化结果，也未接入 Web/API、上传 UI 或跨 run 比较。

前置阅读：[0014 本地 ML 数据集](0014-label-studio-ml-data.md)中的 `MlDataset`、样本顺序、类别 manifest 与内容 ID；[0015 Label Studio 同步与标注版本后端](0015-label-studio-sync-backend.md)中的 `MlAnnotationVersion`、行状态、task 绑定与不可变 snapshot。两张前置卡描述的模块各自有已验收子范围；Label Studio GUI 与 D2 全部端到端验收状态仍按原卡记录。学习本卡还需要理解混淆矩阵、precision/recall、F1、SHA-256 与 UTF-8。

## 问题与解决

上传的预测文件本身不能充当评测真值。例如，数据集样本 `s2` 原始 `sample.label` 是 `positive`，但选定 annotation snapshot 中该行仍为 `unlabeled`。如果回退到 `sample.label`，评测会把导入数据误称为已确认标注；本模块拒绝该 test snapshot，不返回 accuracy，也不创建部分结果。

预测文件只带 `sample_id`、`split: "test"` 和 `predicted_label`。调用方必须为同一数据集和 annotation version 提供 D2 读出的对象。模块逐行核对数据集顺序、sample ID、split 与唯一 task ID；test 行必须是 `consistent` 且 `resolvedLabel` 在 manifest 类别中。预测 ID 必须精确、一对一覆盖全部 test 样本。缺失、重复、额外 ID、错误标签、snapshot 不匹配或不完整 test 真值都会在计算结果前拒绝。

## 核心契约与数据流

输入只接受以下版本化 JSON 结构：

```json
{
  "schemaVersion": 1,
  "datasetId": "<64位小写SHA-256>",
  "annotationVersionId": "<64位小写SHA-256>",
  "predictions": [
    { "sample_id": "s2", "split": "test", "predicted_label": "positive" }
  ]
}
```

1. `parseMlEvaluationPredictions(json)` 先按 UTF-8 字节检查 1 MiB 上限，再 `JSON.parse` 并把解析值留在 `unknown` 边界。它只接受精确字段集合和 `schemaVersion: 1`；不接受 `gold`、`text`、`path`、`script`、`url`、`provenance` 或任何其他未知字段。首版只支持 JSON，不支持 CSV。
2. 预测最多 2,000 行。sample ID 必须非空、唯一且为合法 Unicode scalar；按原文保留，不 trim、不归一化。split 必须是 `test`。预测标签必须非空、合法 Unicode，最多 100 个 Unicode scalar。数据集和 snapshot ID 均须为完整 64 位小写十六进制 SHA-256 字符串。
3. `evaluateMlPredictions(dataset, annotationVersion, parsedPredictions, provenance)` 核对三个对象的 dataset/snapshot ID。还核对 annotation rows 与 dataset samples 数量、完整顺序、sample ID、split 及全局唯一 task ID；manifest 类别必须非空、唯一、最多 100 类，每类最多 100 个 Unicode scalar。test split 必须非空，且每个 test row 必须有合法的一致真值。train/validation 行可无真值，不影响 test 计算。
4. 预测经精确 sample ID 建立映射，再按 dataset 的 test 顺序输出。输出前必须完整覆盖 test 样本且不存在额外 ID；coverage 不完整时整个调用失败，不返回部分 accuracy。
5. 结果 JSON 实际 UTF-8 字节数最多 1 MiB；超限时报错，不截断。最多 100 类的检查发生在混淆矩阵分配之前，因此矩阵最多 10,000 个单元。

来源是显式 tagged union：`{ kind: "synthetic" }` 或 `{ kind: "unknown" }`。没有 `human` 选项；不从 `completedBy`、文件内容或标签数量推断人工来源。调用方必须通过可信 D2 reader 提供已确认的不可变 dataset/snapshot；本 evaluator 只验证对象间的内容绑定，不负责证明远端 confirmation、Label Studio GUI 来源或人工标注。SHA-256 ID 是绑定标识，不是带密钥签名或来源证明。

## 指标、顺序与 hash

- 混淆矩阵行表示 gold 类别，列表示 predicted 类别；类别顺序完全沿用 `manifest.classes`。
- `accuracy = 正确预测数 / test 样本数`。每类 `F1 = 2TP / (2TP + FP + FN)`；分母为零时取 0。`macroF1` 对 manifest 中的所有类别取平均，包括 test 中未出现的类别。
- 结果行按 dataset test 顺序包含 `sample_id`、annotation `gold_label`、`predicted_label` 和 `correct`，不输出样本文本或路径。结果还包含完整 `datasetId`、`annotationVersionId`、`predictionSha256`、`classOrderSha256`、指标版本 1、类别顺序、test 数量及完整 coverage 标记。
- `predictionSha256` 是对紧凑 UTF-8 JSON 数组的 SHA-256。数组按 dataset test 顺序排列，每项固定为 `{ sample_id, split: "test", predicted_label }`；因此输入文件的行顺序不影响同一组配对预测的摘要。
- `classOrderSha256` 是对 `JSON.stringify(manifest.classes)` 的紧凑 UTF-8 JSON 数组求 SHA-256。不能先排序类别：顺序会改变矩阵索引与摘要。

手算例：类别为 `[negative, positive]`；gold 为 `[negative, negative, positive, positive]`；预测为 `[negative, positive, positive, positive]`。矩阵是 `[[1, 1], [0, 2]]`，accuracy 为 `3/4 = 0.75`。两类 F1 分别为 `2/3` 和 `4/5`，macro F1 为 `(2/3 + 4/5)/2 = 11/15`。代码以双精度浮点数表示；测试对 `11/15` 用 epsilon 比较，避免把等价值的末位舍入差异误报为算法错误。

## 设计取舍

- **完整配对后才计算。** 缺失 prediction 或 gold 都会导致拒绝；不把未标注、冲突或未覆盖样本当作 0 分，也不计算子集 accuracy。
- **只用 `resolvedLabel` 作为 test gold。** 原始 `sample.label` 是数据导入内容，不是 annotation snapshot 的确认结果；来源冲突时不猜测。
- **JSON 窄输入与固定 ID。** 对象字段严格拒绝未知内容，sample ID 原样比较。这样路径、文本、脚本、URL 或上传自述来源不会被误当成评测输入，也不会因 trim 把不同 ID 合并。
- **确定性指标摘要。** 先按 test ID 配对，再按 dataset 顺序规范化 hash 输入；类别顺序来自 manifest。结果可以稳定绑定到 dataset、annotation snapshot、预测序列与指标版本。
- **计算与编排分开。** 该模块无 IO 和远端调用。由未来编排层负责可信 D2 读取、confirmed snapshot 选择、持久化 claim、MLflow 写入和恢复；本模块不能单独证明这些步骤。

## 真实源码路径与关键符号

- [evaluation/types.ts](../../packages/personal-web/src/ml/evaluation/types.ts)：`MlEvaluationPrediction`、`MlEvaluationPredictions`、`MlEvaluationProvenance`、`MlEvaluationResult` 与结果行/class F1 DTO。
- [evaluation/predictions.ts](../../packages/personal-web/src/ml/evaluation/predictions.ts)：`parseMlEvaluationPredictions()`；私有 `isRecord()`、`hasExactKeys()` 和 `unicodeScalarCount()` 承担 JSON trust-boundary 验证。
- [evaluation/metrics.ts](../../packages/personal-web/src/ml/evaluation/metrics.ts)：`evaluateMlPredictions()` 配对 snapshot、验证完整 coverage、构建矩阵与计算 accuracy/F1；`TestBinding` 暂存有序 test ID/gold。
- [D2 types.ts](../../packages/personal-web/src/ml/types.ts)：`MlSample`、`MlDataset`、`MlDatasetManifest` 定义被消费的数据集结构。
- [D2 integration-types.ts](../../packages/personal-web/src/ml/integration-types.ts)：`MlAnnotationRow` 的 `unlabeled` / `consistent` / `conflict` tagged union，以及 `MlAnnotationVersion`。
- [D2 integration.ts](../../packages/personal-web/src/ml/integration.ts)：私有 `annotationVersionMatchesDataset()` 对 stored snapshot 检查行数、顺序、sample ID、split、task ID 唯一性和类别归属。本模块不导入该私有函数，而是在纯计算边界执行所需绑定检查。
- [D2 annotations.ts](../../packages/personal-web/src/ml/annotations.ts)：`annotationVersionId()` 展示 D2 annotation snapshot ID 的生成输入；本 evaluator 接受可信 reader 已返回的 version ID，不自行宣称完成了确认或来源认证。
- [预测解析测试](../../packages/personal-web/test/ml-evaluation-predictions.test.ts)与[指标测试](../../packages/personal-web/test/ml-evaluation-metrics.test.ts)：输入容量/schema、Unicode、ID 精确匹配、snapshot 绑定、指标手算、coverage、provenance 和输出容量回归。

本片最终五文件 SHA-256：

| 文件 | SHA-256 |
| --- | --- |
| `packages/personal-web/src/ml/evaluation/types.ts` | `053511F6D5C37010A026A6DE57CFF4BF7D3073D93F48CCC0BAD83111D6382CDE` |
| `packages/personal-web/src/ml/evaluation/predictions.ts` | `764EC86703CE056955996A30B4E1787680B40721D7523EC5F9F74D98204D4EC1` |
| `packages/personal-web/src/ml/evaluation/metrics.ts` | `12B66EC8DAB6864B30D655367F5E9E21550F5570790F75C95DCA9EEC3DB3475A` |
| `packages/personal-web/test/ml-evaluation-predictions.test.ts` | `1F08D3171D54DD36CF76096BF4D8D6074D9CA02B9F1CBAB6813CF2E1F4CD19A6` |
| `packages/personal-web/test/ml-evaluation-metrics.test.ts` | `1DC47236F72EAEEF53F66F14494948DE199AA16195870D9A6C196BCA8FF0B02E` |

## 已执行验证与当前限制

- TDD RED：先建立两个定向测试文件，再运行时均因对应的 `predictions.ts` / `metrics.ts` 尚不存在而得到 `ERR_MODULE_NOT_FOUND`；随后才实现模块。
- GREEN：预测测试 `6/6`、指标测试 `9/9` 通过，两个文件合计 `15/15`。其中矩阵手算、全部类别 macro F1、来源 union、test gold 拒绝、sample.label 不回退、row 顺序/split/task ID、缺失/额外/重复/未知类别预测、1 MiB/2,000 行边界均有覆盖。
- 规格复核后来指出缺少“datasetId 正确、prediction 的 annotationVersionId 是另一个有效 64 位值”这一单独拒绝测试；补测后只运行指标文件，结果仍为 `9/9`。它覆盖 evaluator 已有的版本 ID 比较，没有生产代码变化。
- 一次中间 GREEN 运行中，严格 `=== 11/15` 断言遇到双精度末位差异；改为 epsilon 断言后复跑通过。production macro F1 按所有类别算术平均的逻辑未变。
- 独立 SPEC 与 QUALITY 最终审查均 PASS。root 统一完整 check session `94110` exit 0：Biome 检查 2,886 个文件、37 秒、`No fixes`，其余 TypeScript、依赖、导入图及 browser smoke 检查通过；记录有既有 npm config warnings。此知识卡编写过程未重跑测试、check 或 build。

当前模块**不是完整 E2**：MLflow 未部署；没有 Web/API 或上传 UI 接入，没有评测结果持久化或 claim/recovery，也没有跨 run 比较、模型执行、真实服务写入或平台读写。D2 confirmed snapshot 由未来调用层提供仍是前置条件。读取固定旧版的本地入口见[0032 精确标注版本 reader](0032-ml-exact-annotation-reader.md)；它不刷新平台，也不扩展远端确认或人工来源证明。

## 常见失败模式

- 用 `sample.label` 替代 `resolvedLabel`，把原始导入标签误作已确认真值；必须拒绝未标注/冲突 test 行。
- 只按预测数量判断 coverage；重复一个 ID 同时遗漏另一个 ID 数量仍相等。按精确 ID 检查重复、未知 ID 和缺失 ID三类条件。
- trim、大小写折叠或排序 sample ID；这会改变原始身份。输入 ID 应原样保留，和 dataset sample ID 精确比较。
- 把混淆矩阵读成“列是 gold”；本实现是行 gold、列 prediction。类别索引只来自原 manifest 顺序。
- 只对 test 中出现的类计算 macro F1；未出现类也必须按零分母取 0 并参与平均。
- 用严格浮点相等比较 `11/15`；不同等价运算路径可能产生末位差异，测试应使用合理容差。
- 从 `completedBy` 推断人工来源，或把 `synthetic` 结果描述成人工评测；来源标签必须由调用方显式提供，且只有 `synthetic`/`unknown`。
- 把 SHA-256 当签名或远端 confirmation；无密钥 hash 只绑定已提供内容，不能证明是谁标注、snapshot 是否远端确认或对象来自可信 reader。
- 超出 1 MiB 时截断结果，或在限制类别数前创建大矩阵；要在返回前拒绝完整超限结果，并先将矩阵规模限制在 100×100。
- 因纯计算组件测试通过就宣称 MLflow/E2 产品闭环已完成；平台部署、持久化、服务 API、恢复、UI 与跨 run 比较均未实现。

## 可学习点与可选练习

先从[0014](0014-label-studio-ml-data.md)复习 dataset content ID 与 source-file hash 的区别，再从[0015](0015-label-studio-sync-backend.md)复习 annotation version、task ID 和 consistent/conflict/unlabeled。随后追踪 `parseMlEvaluationPredictions()` 的 unknown boundary，再沿 `evaluateMlPredictions()` 看“绑定→完整配对→矩阵→指标→hash→输出容量”顺序。把 TP、FP、FN 对应回矩阵单元，能解释每个类别的 F1 与 macro F1 为什么包含未出现类别。

可选练习（未执行，不是工程继续条件）：

1. 手算一个三类矩阵，明确行 gold、列 prediction，并验证某个零分母类的 F1 为 0。
2. 将预测输入行逆序，说明为什么输出 rows 和 `predictionSha256` 仍由 dataset test 顺序决定。
3. 把唯一预测 ID 改成带前后空格的版本，观察 parser 保留原文而配对拒绝；不要通过 trim“修好”它。
4. 保持 `sample.label` 有值，把 test annotation 改为 `unlabeled` 或 `conflict`，解释为什么不能输出部分 accuracy。
5. 把 `provenance` 从 synthetic 改为 unknown，说明它只记录调用方来源知识，不能改变预测、真值或指标。

这些练习只帮助理解已完成的源代码组件，不要求用户完成后才继续工程开发。
