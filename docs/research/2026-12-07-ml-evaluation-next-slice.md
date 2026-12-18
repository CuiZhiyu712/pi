# E2 后续交付边界

日期：2026-12-07。Sol在C界面QUALITY只读审查期间整理。**下文保留实施前研究，不把建议当现有API。** 后续本地运行持久化已依[设计](../superpowers/specs/2026-12-07-ml-evaluation-persistence-design.md)/[计划](../superpowers/plans/2026-12-07-ml-evaluation-persistence.md)完成源码双审、补测与知识交接，最终状态见已登记[0039](../knowledge/0039-ml-evaluation-persistence.md)。下一客户端输入见[MLflow边界](2026-12-07-mlflow-tracking-client-boundaries.md)，不是已实现客户端或真实部署。不重复0038或109项旧回归。

## 已核实的起点

- [批准的平台设计](../superpowers/specs/2026-12-01-platform-integration-design.md)已确定Agent与ML独立模块、沿用MLflow、不训练模型或调度GPU。下一步不重新选型，也不要求用户先完成学习任务。
- [0030](../knowledge/0030-ml-local-evaluation-metrics.md)已实现严格JSON预测解析、固定test金标配对、accuracy/macro-F1/混淆矩阵。真实源码为`packages/personal-web/src/ml/evaluation/{types,predictions,metrics}.ts`，本次已全文阅读；尚无结果持久化、MLflow写入或评测Web入口。
- [0032](../knowledge/0032-ml-exact-annotation-reader.md)提供`MlIntegration.annotationVersion(datasetId, versionId)`，按指定ID读取本地不可变快照；不能改用会刷新平台的`annotations()`。它不重新认证远端确认、独立历史task map或人工GUI来源。
- 已全文检查存储兄弟：`ml/datasets.ts`的完整临时文件+hard-link原子发布和读回校验、`ml/annotation-quota.ts`的跨实例slot、`evaluation/snapshot-store.ts`的不可变内容绑定。后续优先沿这些实际模式，不能用直接覆盖JSON替代原子发布，也不为尚不存在的需求先建通用缓存/索引框架。
- MLflow仍只有fork和[固定v3.18.0契约研究](2026-12-03-mlflow-evaluation-contract.md)，没有本地部署/镜像digest/API验收；不称其已可用。

## 先形成的本地闭环

`预测JSON → 严格解析 → 按ID读取D2 dataset与annotation snapshot → evaluateMlPredictions → 原子保存独立评测运行 → 按运行ID读回`。

预测维持1 MiB、2000行上限；manifest最多100类，完整结果仍按既有1 MiB边界。金标只取一致标注的test行，不回退到sample.label、不计算部分coverage、不改变类别顺序。服务端生产来源应保留unknown，测试可显式synthetic；浏览器不得上传自述human或替代金标。

必须区分“同一次请求重试”与“明确新运行”：复用稳定请求身份找回同一持久记录；同身份绑定不同输入拒绝；用户明确重跑可以产生新运行，不能因为结果内容相同就覆盖旧实验。结果内容hash用于不可变绑定/损坏检测，不是来源签名，也不用于循环序列化比较对象。

正式计划需在发包前冻结记录schema、稳定请求身份、文件容量/历史读取边界、错误与关闭语义；读回不能只cast磁盘JSON为结果DTO。先完成不依赖MLflow部署的本地保存/恢复，再接有限服务入口、HTTP与独立ML评测面板；不在现有C导航里放尚未实现的占位。

## 可以并行与必须串行的部分

| 包 | 候选独占范围 | 前置与输出 |
| --- | --- | --- |
| 本地运行记录与编排 | `src/ml/evaluation/`下新增存储/服务及专门测试 | 冻结本地记录合同后，复用D2只读入口与0030计算；不改共享server/client/页面 |
| MLflow窄客户端 | 独立`src/platforms/`客户端及faux HTTP测试 | 对照固定release源码核协议，自己持有wire DTO；不改本地记录合同，不创建真实平台对象 |
| 产品接入 | 独立HTTP与browser controller，最后唯一作者挂共享页面 | 依赖前两包实际验收；路由和DTO须先冻结，不从候选名称推断现有API |

以上范围均相对`packages/personal-web`。具体文件名、公开符号和测试必须由正式计划给出；当前不准两个作者共改`types.ts`、D2 integration或共享入口。checks的全局格式化窗口仍唯一，按SOURCE SPEC→QUALITY顺序验收。

MLflow CreateRun由服务端分配ID，不能照搬Opik的客户端experiment ID；需要持久化稳定eval身份及发送事实，响应丢失按唯一tag查找并核对。LogBatch可能部分写入且metric history可追加，不能盲目重放。不确定写入保持明确状态，确认完整读回后才宣称完成。真实部署、写入、账号或镜像操作不在当前自动化测试范围；当前仅自有faux端点/临时目录，无模型费用或真实平台重播。

本记录不登记知识卡完成项。后续每个真正实现并验证的模块仍单独交中文知识卡、实际源码路径/符号、准确验证来源和未验边界。

## 并行只读研究补充（2026-12-07）

Luna max已交回本地合同研究，未修改文件或运行检查。Sol复核实际文件清单和符号：没有独立的`run-request-store.ts`；E1请求身份的实际兄弟是`evaluation/run-store.ts`的`createOrRead()`和`evaluation/run-controller.ts`的`createForRequest()`，不能在正式计划中引用不存在的文件。后者用规范UUIDv4直接作为run ID，再核对既有snapshot绑定；不要直接复用Opik专用记录schema。

研究建议首片只提供按ID读回，避免复制E1无界历史列表。若首片承诺严格总容量，必须冻结跨实例原子slot/reservation协议，不能把`readdir`预检当并发容量保护。完整`MlEvaluationResult`自身已有1 MiB上限，运行记录封装的字节上限须留出schema、身份、时间与摘要字段空间。

建议测试合同包含：同ID同绑定重试和新store恢复、同内容新ID保持独立、同ID异绑定冲突、跨实例首次发布只产生一个赢家，以及非法ID/缺失/损坏/超限/普通IO错误分流。若存在异步编排入口，还须确定关闭后拒绝新工作、已登记工作等待完成的语义。以上仍是正式计划输入，不是已批准或已实现的API；下一片不新增训练、执行lease或真实MLflow写入。
