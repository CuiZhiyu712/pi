# E1/E2下一轮接入：只读审计交接

日期：2026-12-06，Asia/Shanghai。三个Luna max只读审计均已交回；未编辑实现、运行测试/check或访问真实平台。本记录是Sol对审计结果的整理，非新模块验收。

## 后续接口核查（2026-12-06）

0031/0032及0033已分别验收，以下较早“精确reader/请求身份未实现”属于原审计时点。产品facade/HTTP/UI仍未实现。本轮两个Luna max窄核查确认：

- 发布确认必须绑定server target的url/workspace、projectName及已验证taskSetId/contentHash。D1已有namespace+version+固定数组hash模式；任务集不可变，故本地只读preview不需要新sidecar。旧确认在任何publisher调用前拒绝，包含receipt快速返回之前。原publisher已有不同目标intent仍拒绝重绑，reconcile独立且可能写本地marker。Sol据此编写[发布确认实施计划](../superpowers/plans/2026-12-06-evaluation-publication-consent.md)，尚待计划SPEC，不提前称实现。
- facade factory可要求注入EvaluationRunner；生产composition日后只传固定Pi SDK faux runner。配置状态使用configured/disabled/unavailable，只描述读取配置，不暗做health。E1 dataset/project身份来自显式选择结果；D1的datasetName不作E1选择，配置projectName只给手工任务集发布。
- createForRequest后仅ready+pending允许start；同实例同run的start/resume组共享active.started。busy目前为普通Error，稳定409须最小typed错误或明确的facade准入机制，不按message猜测。Recovery错误含绝对leasePath；safeError只脱敏密钥，不会删除该路径，浏览器必须显式转换为不含路径的DTO。
- handle.completion必须立即附成功/失败observer，并纳入in-flight drain；HTTP只返回已持久初态并轮询，不能传Promise或等待十分钟。关闭同时等待controller.settle和所有已接受操作；三个现有dataset wrapper不接caller signal，可继续使用其60秒有限读取并在settle等待收敛，不冒称即时取消。
- 列表仅summary，详情显式投影sample.validation和local state/output；不透传snapshot.data、leasePath或Error。比较沿现有association_only/not_asserted语义。产品还必须显式添加finalize route，不能借resume隐式终结。

上述核查只读，未读取实际profile/env/key，未运行测试或访问真实服务。后续实施仍需独立验证与知识交接。

## 已完成与未完成

0028 controller终结恢复、0029本地比较投影、0030 ML纯计算已源码验收并完成中文知识交接。E1尚无产品integration/HTTP/UI；E2尚无精确历史snapshot公开reader、结果持久化、MLflow adapter或部署。不能把既有组件称为可操作平台闭环。

## E1比较读取

审计代理：`luna_max_comparison_read_service_audit`。

- 已有`parseEvaluationComparisonSelection`及`buildEvaluationComparison`；run/snapshot/remote intent stores有只读读取方法。
- preparer/publisher/finalizer的`reconcile`不写远端，但会创建或确认本地claims，不能用于无写副作用比较。
- `OpikEvaluationWriteClient.getExperiment/getComparison`可只用GET；client每请求5秒/响应4MiB，整体预算需service另设60秒。
- 私有纯函数`assertExperimentMatches`验证父身份/owned metadata并返回合法status；本片仅export复用，不调用preparer编排。
- `EvaluationRunRead.recovery_required`不能判断lease是活跃还是遗留。比较不自动接管，不返回leasePath；错误恢复提示属于未来产品专门DTO。

Sol已在[比较读取计划](../superpowers/plans/2026-12-06-evaluation-comparison-read-service.md)决定：最多两个父GET加8页；开始/返回前拒绝lease和pending/running aggregate；其他ready状态可比较但如实保留失败/部分事实。返回前本地record决定矩阵，fresh父status与分页只是各自操作内观察，固定`remoteCompletion:not_asserted`，不承诺跨平台事务、分数作者或终结确认。

## E1工作台接入

审计代理：`luna_max_evaluation_workbench_wiring_audit`。

- `server.ts`已有loopback Host/Origin/跨站检查、严格UTF-8 JSON与body上限、统一安全错误。E1应独立API，不进入聊天snapshot/SSE或复用聊天busy/mutate路径。
- 既有close同时等待D1 settle、D2 settle及聊天dispose；E1 facade应登记所有有限非controller操作并加入启动失败/关闭清理，仅controller.settle不够。
- 常驻facade组合run/snapshot stores、隔离Pi faux runner、preparer、publisher、finalizer和controller，不复用用户聊天profile/session/workspace。
- `POST /runs`的clientRequestId→run防重是新的本地入口责任，远端claim不能代替。现有create与start分开，合同冻结前不能让UI重试产生第二run。
- 0028的显式finalize不能藏进completed resume；未来应单独`POST /api/evaluations/runs/{id}/finalize`，与cancel/resume区分。
- 既定catalog只列目录，版本读取应显式选择dataset后读取；不遍历所有dataset、不自动latest。query不能像旧server仅按pathname分派时一样丢弃，须严格拒绝重复/多余参数。
- 前端独立`evaluation-client.ts`及panel，沿D1/D2模式；共享server/client/index/styles必须单一作者串行收口。页面明确faux基线不是LLM能力得分，没有真实token调用；不存在的usage保持未知。
- config复用还需明确E1仅使用server target/workspace，不把D1 export的datasetName/projectName当作所选E1 dataset身份。

这些是已批准E1接入计划的输入，尚未冻结完整HTTP/DTO或开始写UI。不得把建议路由称现有接口。

## E2精确reader与结果/MLflow

审计代理：`luna_max_ml_evaluation_persistence_audit`。

- `MlIntegration.annotations()`会拉取并保存新snapshot；私有`readAnnotationVersion`才是精确本地历史读取。Sol选择公开窄包装，沿既有run/settle生命周期，不改错误语义，见[精确reader计划](../superpowers/plans/2026-12-06-ml-exact-annotation-reader.md)。
- 未来结果store可沿既有wx临时文件+原子link+只读校验，不把可变远端阶段放入不可变结果。每次显式执行evalId应与内容resultHash区分，相同预测的两次执行不能被内容寻址合并。
- 结果本身1MiB，存储envelope/远端工件的字节预算需在对应计划明确；列表遇损坏记录的策略也要明确。本次尚未实施或冻结这些后续API。
- MLflow CreateRun的run ID由服务端生成，不能把本地evalId填入不存在的run_id字段。未知创建响应只能按稳定tag查找唯一匹配再GetRun核对；零/多/冲突仍未决，不盲目重建。
- LogBatch可部分写入、metric history是追加；未知结果不能重发批次。artifact PUT可能覆盖，未知响应后GET比对，不自动覆盖。全部params/tags/inputs/metric历史/工件读回确认后才FINISHED。
- MLflow尚未部署、镜像digest未锁；现有D2真实样例test标注不完整。允许本地合成/faux测试，不进行真实写入或将API合成标注说成人工来源。

固定来源仍为已存Opik/MLflow契约和上游锁定版本，没有新网上调研、整仓升级或fork发布。
