# E1 同版本比较：固定源码只读审计

日期：2026-12-05，Asia/Shanghai。审计者：独立Luna max `luna_max_comparison_contract_audit`；root整理交接。只读核实本地Opik固定HEAD `e74191da38197bbc47c24947736e99ed5c9de5f6`、checkout干净；未访问真实服务、运行测试或build、修改实现。这是后续比较组件的来源记录，不是功能完成或平台验收。

## 已确认的合同与源码行为

本地E1要求同target/workspace、dataset ID和version ID比较；版本hash也须匹配各自不可变快照。最多200样本，页大小25，单字段input/expected/prediction最多8KiB，snapshot最多8MiB，响应最多4MiB。既有`OpikEvaluationWriteClient.getComparison()`仅编码非空experiment IDs并返回unknown；业务校验尚未实现。

固定API为GET `/api/v1/private/datasets/{id}/items/experiments/items`。`experiment_ids`非空且不能与`dataset_versions`同用；API不会替E1拒绝跨版本实验。响应为`DatasetItemPage {content,page,size,total}`，DatasetItem含data及experiment_items；compare view还包含metadata/comments/cost/usage等，后续产品必须投影必要字段，不能透传原DTO。

关键计数差异：DAO的total是具有选中experiment item的唯一dataset item数，不是snapshot样本总数。没有任何选中结果的样本不会出现。比较矩阵必须以固定snapshot完整ID顺序补齐，缺失保留缺失/未决，不能要求远端total等于snapshot总数或补成0分。DAO按experiment-item自身ID去重，不保证每个experiment+dataset-item只有一个关联；应用需与remote-run intent中的预期experiment-item及trace ID核对。

FeedbackScore顶层value可为多作者平均值；E1必须延续publisher按Trace.created_by核对value_by_author的规则。ExperimentItem.created_by不是分数作者。scored中的0分是有效结果；task_failed无score，缺分不能转换成0。比较响应中未验证的聚合value不能替代本地已记录及逐项读回核对的分数。

本地run completed不等价远端experiment已终结；running、lease恢复未决、remote_results_unresolved或终结未知均不能冒称完整比较。取消和失败应保留其真实类别。具体展示准入及组件接口待后续实施计划审查，不在本次审计中新增产品行为。

## 后续最小设计建议（未实现）

调用方只选本地run ID，用tagged single/pair限制一或两个run；服务端解析可信target、snapshot、remote intent和experiment IDs。先拒绝重复/不匹配版本，再验证远端父身份。分页校验页号、稳定total、唯一dataset item及关联ID，最多8页；最后以snapshot生成完整行矩阵。任何超限或分页/身份冲突都失败，不发布半份比较。

必要faux覆盖：单/双run及非法数量/重复选择；target/dataset/version不符零比较请求；25/26/200行；total为有结果子集或0；页号/total变化/重复/陌生ID及错误trace关联；多作者平均值与实际作者值；0分、task failure及缺分；各种未完成状态和lease；201样本、字段/快照/响应超限。只读端点不接受浏览器URL或凭据，不访问付费provider。

## 固定源码定位

以下上游路径相对`D:/Python_Projects/Agent-platforms/opik/apps/opik-backend/src/main/java/com/comet/opik/`，行号对应固定提交：

| 机制 | 路径与位置 |
| --- | --- |
| GET参数、非空IDs及版本选择符互斥 | `api/resources/v1/priv/DatasetsResource.java:836`，`findDatasetItemsWithExperimentItems()` |
| DatasetItemPage及比较view字段 | `api/DatasetItem.java:28`、`api/ExperimentItem.java:26` |
| 显式实验版本查询 | `domain/DatasetItemService.java:1278` |
| 版本选择与comparison查询 | `domain/DatasetItemVersionDAO.java:1226` |
| 唯一样本total及分页组装 | 同DAO `:641`、`:4314` |
| 多作者分数聚合 | 同DAO `:1485` |

本地来源：`packages/personal-web/src/platforms/opik-evaluation-write.ts:219`及其测试`:237`；`src/evaluation/run-item-results.ts:748`的分数作者核验；`src/evaluation/types.ts:87`的item状态。位置均以审计时磁盘为准。

前置资料：[E1主计划](../superpowers/plans/2026-12-03-agent-evaluation.md)、[固定评测合同](2026-12-03-opik-evaluation-contract.md)、[控制器知识卡0026](../knowledge/0026-evaluation-controller-lifecycle.md)。当前终结组件另有唯一作者在写四个新文件；本审计未读取那些在写文件，也未重复其工作。
