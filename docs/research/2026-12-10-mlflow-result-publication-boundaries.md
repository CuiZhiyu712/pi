# MLflow C 指标发布与历史核对：只读准备

日期：2026-12-10。状态：本文仍是MLflow v3.18.0固定协议的只读研究输入；正文“候选/未放行”描述研究编写时的状态，最终决定以[C冻结合同](../superpowers/specs/2026-12-10-mlflow-result-publication-design.md)为准。C合同双审通过；C1纯固定payload投影已完成源码验收并登记[0043](../knowledge/0043-mlflow-result-projection.md)。C2本地source-only结果claim store于2026-12-10完成，SOURCE SPEC与独立QUALITY最终PASS并登记[0044](../knowledge/0044-mlflow-result-store.md)，见[验证README](../validation/2026-12-10-mlflow-result-store/README.md)。C2保存本地claim和调用层receipt，不执行LogBatch；C3尚未实施，完整C/E2未验收。B已通过作者67项定向验证、完整check及独立SOURCE SPEC→QUALITY，并完成[0042知识交接](../knowledge/0042-mlflow-run-preparation.md)。研究报告和source-only子模块均不代表真实MLflow请求、部署或完整E2验收。

## 现有能力与真正缺口

0040 的 `MlflowTrackingClient.logBatch/getRun/getMetricHistoryPage` 和对应 DTO 已能承接 Tracking 指标批次与逐 key 历史读取，不需重写 HTTP、安装 Python SDK 或新增泛化 transport。

0039 的 `MlEvaluationRunStore.read()`提供已保存的分类结果、真实 winner contentHash、原始预测文件 SHA 与 createdAt。0030 的 `MlEvaluationResult`提供 accuracy、macroF1、有序 perClassF1、类别顺序 hash、规范预测 hash、testCount、provenance、矩阵和逐样本结果；不要重新读取 D2 当前可变状态后计算另一份结果。

0041 的 `MlflowPublicationStore`仅有 experiment/run 创建 descriptor、永久 claim 和 ID 关联 receipt。它不表示 LogBatch 的发送资格或指标读回确认。0042 的 B 提供创建与只读恢复；C 应调用 `reconcile()`，不能借 `prepare()`隐式创建新远端对象。B 的 confirmed 允许报告终态，所以 C 还须在首次写入前检查 run 当前 active/RUNNING。

因此 C 仍需独立持久操作记录：固定 payload 配方、首次发送 claim、完整核对后的 receipt。可参考 A 及 Opik `write-claims.ts`的原子模式，不直接复用它们的 operation kind/ID/descriptor，也不改写 A 的 run-create claim。

## 投影候选，尚未选择

| 候选范围 | 可复现来源 | 需要决定的成本与边界 |
| --- | --- | --- |
| accuracy、macroF1 | 保存的本地 result | 最小首批；两个 history key，容易形成完整读回闭环 |
| 加 per-class F1 | 保存的 classOrder/perClassF1 | 100 类时共 102 个 history key；需明确总请求预算，不能默认 B 的 30 秒足够所有环境 |
| 短 params | 指标 schema、dataset/annotation ID、两类预测摘要、classOrderSha256、testCount、provenance | 固定 key/value 与字符串配方；原始 predictionFileSha256 和规范化 predictionSha256 分别命名 |
| C batch tags 为空 | B 已写入并核验四个创建 tag | 避免重复覆写创建身份字段；后续协议仍须明确所有权范围 |

per-class 指标 key 若纳入，应使用固定 ASCII 编号并绑定 classOrderSha256，不直接把任意 Unicode 标签拼入 key。部分合法类别名的 UTF-8 长度超过 0040 的 250-byte param 值限制；完整类别映射应留待工件协议。矩阵、rows 和完整类别名不展开成当前 LogBatch 条目；100 类矩阵有 10,000 单元，超过一批上限。

timestamp 可取已保存 createdAt 的毫秒值，即 A intent.startTime；step 固定 0。两者必须随 payload 冻结，不能每次发送或恢复时取新的当前时间。具体 schema、字段名、顺序和 payload hash 配方由 C 正式合同决定，本文不预设最终 API。

## 不重放的依据

固定协议仍为 MLflow v3.18.0 / `ba41106d110b67096384da12b6b85473457598db`。[LogBatch proto](https://github.com/mlflow/mlflow/blob/ba41106d110b67096384da12b6b85473457598db/mlflow/protos/service.proto#L568-L617)允许失败时部分内容已持久化：params 不可改值、tags 可覆盖，指标写入有追加语义。一次 HTTP 失败不是整个批次回滚证明。

[FileStore.log_batch](https://github.com/mlflow/mlflow/blob/ba41106d110b67096384da12b6b85473457598db/mlflow/store/tracking/file_store.py#L1191-L1218)顺序处理各类内容，metric 写入采用追加；[SQL store](https://github.com/mlflow/mlflow/blob/ba41106d110b67096384da12b6b85473457598db/mlflow/store/tracking/sqlalchemy_store.py#L2262-L2278)也不能视为覆盖所有类别的总事务。SQL 对完全相同的有限 metric tuple 有实现层去重，不能把它推广为 FileStore 或跨后端的安全重试合同。

claim 必须先于唯一一次 LogBatch。已 claim 后即使 0040 返回 writeEffect=none，也不能重新许可或补发整批；完整构造、业务值域和批次大小校验应尽量放在 claim 之前。receipt 只能在读回全部匹配后保存。claim 应保留足以重建确切预期 payload 的内容与版本，而不是只有无法恢复原样配方的摘要。

## 完整 history 的含义

GetRun 的最新指标不能证明历史没有重复或额外值。[固定 GetRun 协议](https://github.com/mlflow/mlflow/blob/ba41106d110b67096384da12b6b85473457598db/mlflow/protos/service.proto#L427-L445)提供最新值投影，缺少完整历史条数。C 需对每个拥有的 key 调用已有 `getMetricHistoryPage()`，读到末页并核对 `(key,value,timestamp,step)` 的出现次数。

相同 tuple 出现两次也要计为两条，不能先去重。初次发布的每个拥有 key 预期恰好一条固定样本；缺失、重复、额外值、错误 timestamp/step、页失败、循环 token、总页/条预算耗尽都保持未确认，不自动补发。

[FileStore history](https://github.com/mlflow/mlflow/blob/ba41106d110b67096384da12b6b85473457598db/mlflow/store/tracking/file_store.py#L893-L929)与[SQL history](https://github.com/mlflow/mlflow/blob/ba41106d110b67096384da12b6b85473457598db/mlflow/store/tracking/sqlalchemy_store.py#L1624-L1660)使用 offset 分页，不是服务端快照。完整只表示本次按固定查询读到结束标志且未超预算，不能证明外部并发写入下的全局原子一致性；GetRun 与 history 之间也无共同快照。receipt 是本次观察通过的记录，不是远端永久不变的认证。

## 可并行的后续安排

正式合同先统一 payload DTO/hash、永久 claim 身份、路径/schema、错误/取消与分页总预算。合同冻结后，以下两个候选概念可由不同作者分别实现，文件互不重叠：

1. 纯结果投影：保存的 result → 确定 metrics/params/timestamp/step 与身份摘要。
2. 本地指标操作 store：不可变 payload、一次性 claim、核对 receipt 和新实例恢复。

网络 publisher/reconcile 依赖二者，再与 B/0040 组合；不能在两个前置完成前并行修改共享入口。每片仍须定向测试、唯一全局 check 窗口、独立 SOURCE SPEC→QUALITY、中文知识卡与稳定索引。以上只是候选分工，没有启动 C writer 或修改 A/B。

正式 C 验收至少包含：完整写入成功；坏 ack/503 后全量或部分已保存；GetRun 最新值正确但 history 重复/额外/缺失；已有 claim 的新实例只读；writeEffect=none 不重发；分页/总预算/取消；B 缺关联或非 RUNNING 时零 LogBatch。所有验证先用新 own TEMP、真实本地 store 和自有 loopback faux。

LogInputs、受限工件上传与字节读回、最终 FINISHED/FAILED/KILLED 协调、容量/历史、产品 HTTP/UI 与跨 run 比较仍是完整 E2 后续必需范围。C 只能确认 Tracking metrics/params 部分，不得据此提前终结 run、部署真实服务或宣称完整 E2。

本次是只读源码研究整理；没有运行测试/check/build、调用真实 MLflow、访问用户 profile/env/secret、训练/GPU 或提交推送。
