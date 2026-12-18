# 0015：Label Studio 同步与标注版本后端

记录日期：2026-12-02；状态更新：2026-12-03。**后端同步、恢复和标注快照模块已实现；D2 API数据子范围已验收**：空project首屏404窄处理通过spec/quality审查，83项定向回归、全仓check与personal-web build通过，真实project/task/annotation往返、重复sync、新adapter实例恢复和独立只读尾部核验通过。相同容器stop/start后的数据持久性与恢复后GET回读已分段验收。主TEMP汇总脚本仍exit 1且aggregate计数未知；GUI、容器重建/主机重启/断电恢复待验，因此D2整体完成日期保持—。前置：[0009 Web工作台](0009-web-workbench.md)、[0014 本地数据集](0014-label-studio-ml-data.md)、HTTP/并发/原子文件。


## 问题与解决

Label Studio的导入接口没有幂等键，task中的sample_id也不是唯一约束。例：两条任务已写入远端，但HTTP响应丢失；直接重发可能再创建两条副本。另一种情况是远端明确拒绝一批导入，但其中一条已被接受；整批重发仍会重复那一条。

解决方式是将一次用户确认保存为不可变预览和分阶段操作记录。请求发送前先持久化submitted状态并用排他文件创建永久claim；远端结果明确未知时只允许GET核对，不再POST。只有服务明确报告写入未发送时才释放claim；只有明确拒绝才创建新的retry attempt，并核对原project及已有task，只提交缺失task。预览和同步都是服务器控制的；浏览器只传preview ID。

## 核心概念

- **同步目标**：URL、Label Studio user ID和organization ID。每次同步与重试都绑定目标和本地dataset内容ID。
- **项目标题预算**：固定 Label Studio 源码的项目标题最多50个Unicode码点；旧适配器将长数据集名拼入 `Personal ML: <name> (<hash>)` 后超过上限。`buildPreview()` 现在给品牌前缀和hash后缀预留长度，只截短发送给Label Studio的title，不改本地manifest的完整名称。
- **空项目的首次tasks列表404**：固定版本的 `ProjectTaskListAPI.filter_queryset` 先解析项目，再将结果交给分页器；已存在但 `task_number=0` 的项目在空结果第一页也会得到404。本次真实project GET返回200，ID相符、`task_number=0`且owner-target为user/org 1/1；任务页GET返回404。适配器先验证project存在且数量为0，再发task页请求；仅在404后再次读取project并确认仍为0时返回空列表。计数缺失/非零、身份或ID不匹配、project消失及其他错误均拒绝；满页后的分页404原行为保留。
- **版本2预览与重试链**：储存结构含retryOf、projectMarkerId与priorTaskMap。attempt ID是SHA-256，输入为固定domain、版本2、目标身份、dataset ID及上一个被拒绝attempt ID。项目被拒绝时新项目使用新的marker；任务被拒绝时保留已有project marker，并只补齐确认过缺失的任务。
- **active intent与未决历史分开**：每个dataset的active指针只代表用户最近明确预览的目标。所有submitted/uncertain操作仍出现在pendingOperations中；切换到目标B后核对目标A，不会把B的active状态覆盖掉。切回A时沿最新retry链恢复原目标对应操作。
- **拒绝与结果不明不同**：已知rejected可安全产生独立retry ID；网络断开、超时、损坏响应等unknown保持uncertain，永久claim不自动释放。重启后落盘的submitted也先当uncertain。
- **只读核对的远端来源标记**：project description含operation和dataset marker。task只提交sample_id、text与meta中的dataset ID、内容ID和可选split。核对同时要求project、marker、用户、label配置、原文和数字task ID匹配，不按标题恢复。
- **annotation snapshot**：人工标注以独立、不可变本地版本保存。version ID使用dataset、project、确认operation ID、规范化rows与排序后的远端task/annotation来源。加入operation ID可区分不同实例中碰巧相同的远端数字ID；这只是内容寻址和防错绑，不是带密钥的防篡改认证，也没有引入HMAC。
- **历史配额**：每个dataset最多1,000个版本，使用0000–0999固定槽位。完整snapshot通过同目录临时文件和hard link一次发布。相同版本已有槽位时复用；无空槽的新版本返回413。实现先拉取并规范化新标注，再检查/发布配额，因此满额时会阻止新的本地版本写入，但不承诺省掉此前的远端读取。

## 数据流

1. **建立本地数据。** MlIntegration.create(agentDir)创建本地DatasetStore；Label Studio缺配置或配置损坏不会阻止本地数据读取。上传数据保存在agentDir/ml/datasets/。
2. **预览并绑定目标。** preview(datasetId)刷新profile配置，检查health与whoami；固定确切project/tasks payload，存放在agentDir/ml/label-studio/operations/<previewId>/preview.json。首次preview同时写状态文件和agentDir/ml/label-studio/active/<datasetId>.json。
3. **逐步确认写入。** 第一次sync创建project，读回验证marker、owner与label config后停在prepared tasks；下一次显式确认才导入tasks。发送前写submitted并用flag wx创建project.claim或tasks.claim。task导入后读取远端项目和所有task，核对内容、来源与返回ID，完整匹配才confirmed。
4. **恢复与切换目标。** submitted或uncertain操作的reconcile只做GET。项目必须恰好匹配一个marker；任务必须与本地完整样本一一对应。拒绝后的retry会复用通过核对的项目，仅提交缺失task。列表的active sync指针和pendingOperations历史分别读取，旧目标的核对不会改写新目标意图。
5. **拉取人工标注。** annotations()要求当前active操作已confirmed，重新核对目标、项目与task map，然后最多8个worker读取标注。每task最多100项、总计5,000项；只接受正确task/project关联、未取消、合法时间戳，以及label到text的单选Choices结果。结果为unlabeled、consistent或conflict；原始数据label不是人工标注。
6. **保存与读取不可变快照。** 内容和来源均参与annotationVersionId；每dataset配额最多1,000个版本。快照发布在agentDir/ml/label-studio/annotations/<datasetId>/slots/。列表复用已读取的dataset，并按槽位逐条读取历史文件，避免并行加载全部大快照。状态文件、预览最大3 MiB；request payload最大2 MiB；annotation序列化最大8 MiB，单个历史文件读上限10 MiB。
7. **关闭服务。** MlIntegration.settle()拒绝新工作并等待所有已登记操作结束。HTTP host关闭期间再由server共享唯一closePromise，等待平台settle和Pi dispose真正完成。

## 设计取舍

- **结果不明时保守停下。** 例：POST可能已落库但响应丢失，重发风险高于暂时不能继续；只读回查若不能证明唯一且完整，就留在uncertain交给后续恢复。
- **稳定重试链而非改写旧操作。** 明确拒绝的每次重试获得新的内容寻址ID，旧预览和拒绝记录保留；task retry只导入确认缺失部分，并验证同一project。
- **title兼容迁移不改历史字节。** 新预览按50 Unicode码点预算生成短title，完整数据集名仍留在manifest。读取旧的project-stage rejected预览时，只对精确匹配的旧title开放兼容路径，然后重新核验其余预览、marker和目标绑定；新的retry分配新ID和新consent。旧preview/state/claim文件不改写。
- **用两层并发控制。** 同一进程对相同preview合并Promise；跨进程由排他claim阻止重复POST。Promise map不是跨进程锁，claim也不是通用任务队列。
- **active与ledger独立。** active指针表达用户当前意图，pendingOperations表达历史未决网络状态；后台恢复不会抢走用户刚选择的目标。
- **快照不覆盖输入。** 标注变化产生新ID和新槽位，参考label保持原样；冲突保留多人的结果，不投票消歧。
- **限制内存、磁盘和平台读取。** 2MiB请求、3MiB操作记录、标注条数/字节数、并发数与1000版本配额均给出明确失败；列表历史读取按序进行。
- **仅凭hash不能抵御恶意本机修改。** SHA可检测数据错配或损坏；没有密钥的散列可由本机写入者重算，不等同于签名或HMAC。

## 真实源码路径与关键符号

- [integration.ts](../../packages/personal-web/src/ml/integration.ts)：`projectTitleMaxCodePoints`、`projectTitlePrefix` 与 `buildPreview()` 预算标题Unicode码点；`MlIntegration`的preview/sync/reconcile流程生成并验证远端操作；旧 `rejected` project预览仅在精确匹配 legacy title 时走兼容读回；新 retry 由 `retryId()` 使用新 operation/preview ID。旧preview/state/claim不改写。其余签名、读回与标注符号见下文。
- [label-studio.ts](../../packages/personal-web/src/ml/label-studio.ts)：`LabelStudioClient.project()`读取并校验项目ID；`tasks(projectId)`在首个tasks页请求前确认项目，首屏404只在`taskCount===0`且404后重读仍为0时返回空数组；后续满页之后的404沿用分页终止语义。`parseProject()`从wire字段`task_number`映射本地`taskCount`，从`created_by.id`映射`ownerId`，其余状态/HTTP异常不会降级为空列表。
- [platform-types.ts](../../packages/personal-web/src/ml/platform-types.ts)：`LabelStudioProject.taskCount`和`ownerId`是可选、经解析器验证的project读取字段；不把wire字段直接暴露为未校验数据。
- [integration-types.ts](../../packages/personal-web/src/ml/integration-types.ts)：MlSyncState为带kind的状态联合；MlDatasetView分离sync与pendingOperations；定义目标、task map、预览和标注DTO。
- [annotations.ts](../../packages/personal-web/src/ml/annotations.ts)：StoredAnnotationVersion/StoredAnnotationSource与annotationVersionId；哈希输入包括operationId、rows及远端来源。
- [annotation-quota.ts](../../packages/personal-web/src/ml/annotation-quota.ts)：AnnotationVersionQuota.inspect/publish/entries/pathFor；refresh和固定编号槽位管理；并发竞争由不可覆盖的link处理。
- [config.ts](../../packages/personal-web/src/ml/config.ts)：readLabelStudioConfig只允许loopback HTTP endpoint，并要求服务端引用tokenEnv或绝对tokenFile；readLabelStudioToken读取凭证，不返回给浏览器。
- [test/ml-integration.test.ts](../../packages/personal-web/test/ml-integration.test.ts)：32项faux REST测试覆盖既有预览/重试/并发/标注边界和shutdown；新增长Unicode名称的标题截短及历史rejected预览的重启兼容回归。
- [test/label-studio.test.ts](../../packages/personal-web/test/label-studio.test.ts)：22项faux REST测试覆盖空project首屏404处理及反例，包括缺失/异常计数、项目在确认时被删除、ID不匹配和其他服务错误；既有后续页满页404结束语义保留。
- [test/ml-annotation-quota.test.ts](../../packages/personal-web/test/ml-annotation-quota.test.ts)：1项测试让两个quota实例争抢最后一个槽位，并验证相同快照在并发下只占一个槽。
- [固定版本REST契约](../research/2026-12-02-label-studio-contract.md)：Label Studio 1.23.2源码及REST行为来源。固定checkout未被本模块修改。

## 已执行验证与当前限制

- 空项目首屏404修复新增的四项负向场景覆盖空首屏404、非法计数、项目删除及响应ID不匹配；独立spec/quality审查通过。83项D2定向测试（ml-integration 32、ml-client 21、label-studio REST 22、ml-http 8）、完整`npm run check`和personal-web build通过；REST 22项独立复跑两次均通过。
- 第四次真实运行的远端project/tasks/annotation写入与读回通过，重复sync和新adapter实例恢复均未增加写入；停服务期间faux chat与new session断言通过，随后服务恢复healthy。独立GET/auth-refresh tail exit0；所有响应200，fresh/repeat adapter均读回project2/tasks1,2/annotation1及绑定信息，复用version `9cec676b9c4f818f116b3dbdb852eae4bc158af0f39581de3cd5f27a5fb813d5`。六类请求计数为refresh4/health3/identity3/project6/task3/annotation6，writes/blocked/non-auth mutation attempts均为0。主TEMP验收脚本因缺少`getCounts` helper退出1，scenario尾部adapter复读跳过，原main mapping/blocked聚合值未知；helper仅在TEMP中修复，单文件Node检查为1 file checked/0 errors，没有重跑真实写入流程。
- 先前空project首屏404历史仍保留：project 1的task_number为0、tasks第一页GET返回404；该次没有发送task/annotation POST，30项prepared tasks与无`tasks.claim`状态全部保留。最新第四次运行是在另一profile/project 2，不能混算为旧批数据被导入。API数据闭环、同容器stop/start后的恢复读回及独立只读/auth-refresh尾部均已验；人工GUI、容器重建/主机重启/断电恢复仍待验，D2整体完成日期保持—。
- Browser TrustedRPC未配置，UI实现已有测试但尚未人工点击验收。D2整体完成日期保持—。

## 常见失败模式

- 网络超时后重发同一POST：可能重复创建task；应先按operation ID只读核对。
- 将“HTTP拒绝”与“写入结果未知”当成同一状态：前者可生成新attempt并只补缺失项，后者必须保留claim并停下。
- 只按project标题或sample_id匹配远端：标题不是稳定来源，sample_id没有Label Studio唯一约束。
- 将active target当作所有operation的唯一记录：切换A/B后旧A可能仍未决，必须保留pending ledger并按目标核对。
- 把参考label写成已完成人工标注，或将多人冲突合并成一类。
- 把进程内Promise map当成跨进程排它；实际跨实例保证来自持久claim和原子槽位创建。
- 将SHA-256称作带密钥的安全签名；本实现未引入HMAC。
- 将任意tasks列表404当成空页：固定源码中空project的第一页也可返回404。当前逻辑只在project GET核对身份/ID且`task_number=0`，404后再次核对project仍存在且仍为0时，才返回空列表；计数缺失/非零、资源变化或任意认证/HTTP错误必须失败。该逻辑已通过spec/quality及22项REST测试。
- 把临时scenario汇总脚本的exit 1当成生产adapter失败，或反过来因部分断言通过就忽略汇总失败。第四次运行的写入、远端读回、重复sync、新实例恢复和停服聊天断言均通过；之后主TEMP脚本因缺少`getCounts` helper两次触发ReferenceError，aggregate counts未知，不能据此声称整份验收脚本通过。

## 可学习点与可选练习

沿一条任务追踪prepared → submitted → uncertain → confirmed，区分本地状态与远端事实。比较同进程Promise去重、跨进程永久claim和不可变hard link分别解决的问题。观察为什么确认拒绝可以retry、未知结果却不能自动重发。比较原始label、人工annotation、规范化snapshot和来源operation ID的语义。

可选练习：阅读test/ml-integration.test.ts中的lost-after与known-rejection用例，画出各自的状态转移；模拟切换目标A/B并核对A，说明active指针为何仍指向B；改变annotation顺序后验证ID稳定，再改变operationId观察ID改变；解释1,000槽位满时已有版本可读回而新版本被拒绝。练习不是工程推进条件。

## 后续：固定版本本地只读入口

后续E2前置已在`MlIntegration`增加公开`annotationVersion(datasetId, versionId)`包装，复用`run()`和既有`readAnnotationVersion()`；按ID读取本地快照，不刷新Label Studio、不创建新版本，错误与关闭生命周期保持原reader保证。task ID校验限于有效性、唯一性和row/source自洽，不与独立历史task map核对；该入口也不证明远端confirmation、GUI或人工来源。细节、边界与精确验证记录见[0032 精确标注版本 reader](0032-ml-exact-annotation-reader.md)。此后续入口不改变本卡上方历史验收日期和计数，也不表示D2整体或E2闭环已完成。
