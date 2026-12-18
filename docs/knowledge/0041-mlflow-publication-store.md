# 0041：MLflow publication store

完成日期：2026-12-10

**状态：完成（2026-12-10，本地source-only A子模块；完整E2未完成）。** 补测前19/19与完整`npm run check` session81150 EXIT0作为基线保留。SOURCE SPEC的P2是receipt读回测试覆盖缺口，不是生产缺陷；作者新增`linkExperiment`与`linkRun`两项测试，最终21/21 EXIT0及check44258 EXIT0。新用例在receipt已发布后注入一次真实路径`lstat` EIO witness，当前调用返回500，再由新实例读出同一ID的linked状态。生产源码未改、没有产品RED；原`luna_max_evaluation_integration_quality`的SOURCE SPEC窄复核最终PASS并关闭该项。独立QUALITY由`luna_max_mlflow_publication_store_quality`最终PASS、无actionable defects；审查者全文读取840行源码、1156行测试、兄弟实现、冻结合同与计划，核对Node 22类型和双SHA，未重跑测试/check。作者执行21项和check；root核对原始输出及哈希，但没有亲自重跑。当前生产源码SHA为`DBC860C20780691F65E2E341713C4918E772709F9E2EB200D1FDA6971459EBA7`，补测后test SHA为`DDD50F3C7FDDE48F9B364575F8B98BF565D3215486CE4C6D6E52A15EC6E870C8`（48919 bytes）。

前置：[0039 本地评测运行持久化](0039-ml-evaluation-persistence.md)、[0040 MLflow Tracking窄客户端](0040-mlflow-tracking-client.md)、[A合同](../superpowers/specs/2026-12-08-mlflow-publication-store-design.md)、[实施计划](../superpowers/plans/2026-12-08-mlflow-publication-store.md)。验证归档见[README](../validation/2026-12-10-mlflow-publication-store/README.md)。

## 解决的问题

创建MLflow experiment或run属于远端写入。若客户端已经获得发送资格，接着进程退出或响应丢失，本地无法证明服务端没有创建对象。若重启后再次发送，可能重复创建。publication store在本地固定记录intent、一次性claim和调用层后置关联的receipt；存在claim而缺receipt时，状态永久保持`outcome_unknown`，不会因为重试而重新发放发送资格。

此模块不发HTTP请求；它会校验experiment/run ID的本地值域，但不请求远端验证对象或身份。B层负责执行请求并按固定的name/marker/lifecycle核对响应；只有B确认ID后才调用`linkExperiment()`或`linkRun()`。receipt表示本地保存了已核对ID的关联记录，不证明远端对象现在仍存在。

## 核心概念

### Intent绑定本地胜者

`createIntent(evaluationId, origin)`通过真实的`MlEvaluationRunStore.read()`读取0039已保存记录，再绑定其`runId`、`contentHash`和`createdAt`。生成的intent包含固定experiment名、`personal-agent-eval-<evaluationId>` runName、`startTime`和派生`intentHash`。`localRunContentHash`是本地记录内容hash；它不等于原始预测文件的`predictionFileSha256`，也不等于结果中的规范化预测`result.predictionSha256`。

evaluation ID须是规范小写UUIDv4。origin须是原样规范的HTTP loopback origin：仅`127.0.0.1`或小写`localhost`，不含路径、斜线、userinfo、query、fragment、空白或反斜线；可选端口为1–65535且省略默认80。`localhost`和`127.0.0.1`作为不同目标。无效输入返回400且不创建存储目录。远端experiment ID按ASCII子集最多64字符，run ID最多128字符。

固定共享experiment名为`personal-agent-ml-evaluation-v1`。合同中的共享marker为`personal_agent_e2_kind=classification_evaluation`与`personal_agent_schema_version=1`；store的experiment payload hash以这些固定值参与身份计算，但不生成MLflow请求或实际写marker。后续B须按精确名称与marker核对experiment；CreateRun请求也须带这两个marker、本地`personal_agent_run_content_hash`，以及由0040注入的evaluation ID tag。

### Experiment共享claim与独立run claim

store导出八个异步方法：

| 方法 | 本地职责 |
| --- | --- |
| `createIntent` | 读取0039真实记录并创建/复用绑定intent |
| `readIntent` | 读取intent并重新核对本地source绑定 |
| `claimExperiment` | 为同一canonical origin和固定experiment名竞争共享一次性claim |
| `readExperiment` | 读取共享experiment的missing/unknown/linked状态 |
| `linkExperiment` | 保存调用层已核对的远端experiment ID |
| `claimRun` | 仅在experiment已linked后，为一个evaluation ID领取独立claim |
| `readRun` | 读取该run claim及其parent experiment关联状态 |
| `linkRun` | 保存调用层已核对的远端run ID |

experiment operation ID由`sha256(JSON.stringify(["personal-agent:mlflow-operation",1,"experiment_create",origin,experimentName]))`派生，所以同一`agentDir`内多个评测共用experiment claim；run operation ID由`sha256(JSON.stringify(["personal-agent:mlflow-operation",1,"run_create",evaluationId]))`派生，所以每个评测run独立。origin/目标或本地绑定发生变化时，不能创建第二份发送许可。

关键状态为：

| 磁盘状态 | API状态 | 含义 |
| --- | --- | --- |
| claim与receipt均缺失 | `missing` | 尚未领取资格 |
| claim存在、receipt缺失 | `outcome_unknown` | 可能已发送，永久不重新授予资格 |
| claim与一致receipt都存在 | `linked` | 返回本地保存的远端ID；不证明远端当前存在 |
| receipt孤立，或run缺少/不匹配linked experiment parent | 500 | 磁盘记录损坏，不降级成missing |

只有首次原子发布claim的调用可得到`first_claim`；后续调用得到`existing`及当前状态。没有claim便link、experiment未linked便claimRun、同一claim试图关联不同远端ID均为409。相同ID重复link幂等。

### 文件、hash与fail-closed读取

存储位于`<agentDir>/ml/evaluation/mlflow-publications/`：`intents/<evaluationId>.json`及`operations/<operationId>.claim.json`、`operations/<operationId>.linked.json`。intent、claim、receipt均有固定schema与派生字段。

每个JSON文件最大16 KiB：16384字节接受，16385字节拒绝；UTF-8采用fatal解码。磁盘内容先从`unknown`解析，再校验精确字段、类型、ID、时间、hash、descriptor和关联。JSON语法使用原生`JSON.parse`：重复同名key依标准解析语义保留最后一个值，不提供重复key检测。只有确实缺失的路径返回missing/null；损坏、超限、坏UTF-8/JSON、非普通文件、目录链异常和其他IO错误都fail closed为500。路径链检查避免Windows将“文件挡住应为目录的位置”报告成ENOENT后误当missing。

原子发布在同目录创建随机临时文件，`open("wx", 0o600)`后写入并关闭，再用真实hard link发布最终名；父目录权限为0700。只有EEXIST作为竞争信号，随后完整读取并校验已有胜者；其他发布错误为500，失败清理只删除本次实际创建的临时文件。claim发布成功但读回失败时，当前调用返回500，磁盘claim保留；新实例读出`outcome_unknown`，不能重新claim。receipt发布成功但读回失败时，当前调用也返回500，已存在的receipt保留；新实例读出同一远端ID的`linked`状态。两条receipt路径已有`linkExperiment`和`linkRun`补测，独立SPEC复核PASS。

sha256对固定UTF-8紧凑`JSON.stringify(array)`配方计算，用于身份和完整性摘要；对象相等性仍逐字段比较。store只保证同一个`agentDir`下的本地协调；不同目录不互相防重。本片不提供事务、fsync/断电保证、跨文件系统原子性、lease、自动重试、claim清除或远端状态恢复。

## 数据流

```text
0039 MlEvaluationRunStore.read(evaluationId)
    → createIntent：绑定实际winner的contentHash和固定发布目标
    → claimExperiment：同origin共享的不可变claim
    → B层完成远端请求并核对response（不属于本模块）
    → linkExperiment：本地receipt记录已核对experiment ID
    → claimRun：按evaluation ID单独领取run claim
    → B层创建并核对run（不属于本模块）
    → linkRun：本地receipt记录已核对run ID
```

claim/receipt的原子发布不是跨文件事务。调用层若在claim后、发送前取消或退出，本地仍保留unknown；这牺牲自动恢复发送的便利，以避免在无法判定远端副作用时重复写入。

## 设计取舍

- 实验claim按canonical origin共享，run claim按evaluation ID分开；实验descriptor不绑定run独有字段，run descriptor绑定intentHash与已linked experiment ID。
- 后置关联与调用层已核对事实合并为一条不可变linked receipt；claim仍单独永久保存，避免另设confirmation文件及额外中间状态。receipt表示本地调用层记录了关联，不宣称MLflow对象仍在线。
- 沿0039实际winner读取contentHash，不从候选重建或重用raw/normalized prediction hash；不重新生成本地evaluation ID。
- 同目录hard-link首次发布提供本目录内竞争仲裁；EEXIST后必须验证胜者。没有远端lease或多`agentDir`协调。
- 固定origin、name、schema和错误映射，避免本地状态任意重解释。400为调用值域错误，404为必要source/intent缺失，409为绑定/操作顺序冲突，500为损坏或IO问题；错误消息不回显路径、URL、JSON、secret或原始cause。
- 纪元时间0合法；合法纪元前source时间不能生成非负startTime，映射为500而非修改旧评测记录。

## 真实源码与关键符号

| 文件 | 符号与职责 |
| --- | --- |
| [mlflow-publication-store.ts](../../packages/personal-web/src/ml/evaluation/mlflow-publication-store.ts) | `MlflowPublicationStore`八个方法；`MlflowPublicationIntent`、experiment/run state与claim result tagged unions；`MlflowPublicationStoreError`固定400/404/409/500错误；`createIntent()`和`readSource()`绑定0039胜者；`experimentOperationId()`、`runOperationId()`生成operation身份；`readExperimentRecords()`、`readRunRecords()`恢复本地状态；`parseIntent()`/`parseClaim()`/`parseReceipt()`/`parseDescriptor()`校验磁盘unknown；`readStoredFile()`、`hasDirectoryChain()`、`publishImmutable()`实施fail-closed读取与原子发布 |
| [mlflow-publication-store.test.ts](../../packages/personal-web/test/mlflow-publication-store.test.ts) | 最终21个定向case；`seedEvaluation()`用真实0039 store保存本地winner；`runConcurrentNativeEexist()`安排两个store实例竞争并记录真实native EEXIST；`retryAgainstTamperedWinner()`验证胜者消失/损坏后不重建；`runWithOneReadbackFailure()`验证claim及receipt的post-link readback故障恢复 |
| [冻结合同](../superpowers/specs/2026-12-08-mlflow-publication-store-design.md) | 共享目标、身份配方、schema、状态、错误、边界和验收矩阵 |
| [实施计划](../superpowers/plans/2026-12-08-mlflow-publication-store.md) | 独占范围、TDD顺序、测试和审查交接 |

## 补测前基线与补测后作者验证

- 补测前作者定向测试19/19 EXIT0；完整`npm run check` session81150 EXIT0，Biome为2907 files/39s/No fixes，仅保留既有npm配置warnings。root全文读取两份原始stdout并核对源码/test基线SHA与日志SHA，但没有亲自重跑19项或check；这些结果不能代替后续补测。
- 补测前源码基线：28494 bytes，SHA-256 `DBC860C20780691F65E2E341713C4918E772709F9E2EB200D1FDA6971459EBA7`。补测前test基线：46568 bytes，SHA-256 `E9E51337BB4226BA2B31D6D1499DC25C0B0B7D8AD9771CC8BE889EC88A87D8B9`。
- 19项test基线raw来自TEMP `C:\Users\14290\AppData\Local\Temp\mlflow-publication-store-final-test-4a4fb97f-e88c-4cd9-b514-f65aa06d8743.log`，1820 bytes、SHA-256 `C92F4C0BD5DC78CBF96AED2FC3C86CDEF3259FE8B82D9AC9CD192F7324B96AB4`，按字节归档为[final-test.stdout.txt](../validation/2026-12-10-mlflow-publication-store/final-test.stdout.txt)。文件名沿用原件；其内容是补测前基线。
- 补测前check raw来自TEMP `C:\Users\14290\AppData\Local\Temp\mlflow-publication-store-npm-check-final-8677089f-30b2-47a2-ab1e-b0c5ebb45af4.log`，3968 bytes、SHA-256 `3F59E969D4F89C4B88C4E7997296FB48A6AFE1F068B6ED94EEFEB7EA7DE10B1F`，按字节归档为[baseline check stdout](../validation/2026-12-10-mlflow-publication-store/npm-run-check.stdout.txt)。退出码来自作者执行记录；raw本身不是重建输出，后续不覆盖此基线。
- receipt补测后作者报告定向21/21 EXIT0；完整`npm run check` session44258 EXIT0，Biome 2907 files/38s/No fixes，仅既有npm配置warning。root全文读取作者最终raw并核对source/test双SHA和两个新loghash，没有亲自运行21项或check。
- 最终源码仍为28494 bytes、SHA-256 `DBC860C20780691F65E2E341713C4918E772709F9E2EB200D1FDA6971459EBA7`；补测后test为48919 bytes、SHA-256 `DDD50F3C7FDDE48F9B364575F8B98BF565D3215486CE4C6D6E52A15EC6E870C8`。两项新receipt readback用例保持生产源码不变。
- 补测后test raw来自TEMP `C:\Users\14290\AppData\Local\Temp\mlflow-publication-store-receipt-test-886e32cb-3d42-42a1-879e-723ec822a424.log`，1970 bytes、SHA-256 `9EDEBB9AA6162140A1E529C6201D051401F0A7BA583C38010600B58616884BEF`，按字节归档为[receipt-test.stdout.txt](../validation/2026-12-10-mlflow-publication-store/receipt-test.stdout.txt)。
- 补测后check raw来自TEMP `C:\Users\14290\AppData\Local\Temp\mlflow-publication-store-receipt-npm-check-3a9d7fd1-dd82-4364-8a8f-9b9d3cd7432d.log`，3968 bytes、SHA-256 `CF08A243C349BA6CA65A8DC61F708A8CB08817E9124D47F83D5ECCF2D096F5C1`，按字节归档为[receipt check stdout](../validation/2026-12-10-mlflow-publication-store/receipt-npm-run-check.stdout.txt)。root核对源/副本hash一致。新归档与19项/check81150基线分开保存，不覆盖。
- SOURCE SPEC对补测后版本窄复核PASS，确认缺口关闭且没有生产源码修复或产品RED。独立QUALITY最终PASS、无actionable defects。作者21/21、完整check44258均EXIT0；本卡于2026-12-10完成并登记INDEX。

## 失败模式与验收范围

- 创建请求前若本地已有claim，应把它理解为已经消耗发送资格；无receipt是永久unknown，不能删除后重试。
- `first_claim`只报告本地唯一首次claim；它不是网络发送、远端成功或MLflow事务确认。linked receipt也不证明远端对象当前存在。
- run claim必须有一致的linked experiment parent；parent/receipt丢失或损坏是500，不能静默降级到missing。
- 竞争测试必须证明确实发生native `link()` EEXIST。仅mock一个EEXIST响应无法证明文件系统竞争路径；胜者消失/变坏也不能让败者重建claim。
- claim发布后的readback失败已验证：当前返回500，磁盘claim仍在，新实例读出unknown而不能重领。receipt发布后的readback失败也已由两项补测验证：本次调用500，真实路径`lstat`抛出一次EIO后，新实例仍读出同ID的linked状态；SOURCE SPEC已窄复核PASS。两者均未发现需要修改生产源码的缺陷。
- JSON repeated-key合同沿原生`JSON.parse`语义；不要把本实现描述为拒绝重复key的JSON parser。
- 一次`record.record` fixture重构错误EXIT1已修复，不是产品缺陷；contention断言曾从`existing.operationId`误读字段，正确路径是`existing.state.operationId`，修正后两种native EEXIST竞争通过。最初完整check因两处test `lstat` mock重载签名类型冲突EXIT1；收窄为path-only并加说明性cast后，作者最终完整check通过。这些测试/类型失败不代表生产行为缺陷。
- 最初缺模块RED EXIT1；intent从1/1扩展到4/4 GREEN；缺experiment方法的RED后5/5 GREEN；缺run方法的RED后8/8 GREEN。各阶段的作者TEMP日志不在本次最终raw归档里，不将其混同为最终19项日志。

## 可学习点与可选练习

可沿`claimExperiment()`追踪同一origin的operation ID、hard-link首次发布、EEXIST读回以及`outcome_unknown`；再沿`linkExperiment()`→`claimRun()`→`linkRun()`观察共享parent如何限制每个evaluation的run写入。

可选练习，仅供学习，不是模块验收或后续开发前置：

1. 画出intent、claim和receipt的文件状态图，并解释进程在claim后任意位置退出时为什么不能重新领取。
2. 对比experiment operation ID和run operation ID的hash输入，说明为何前者跨评测共享、后者按本地evaluation ID区分。
3. 解释`record.contentHash`、`predictionFileSha256`和`result.predictionSha256`的来源与用途，指出替换其中任一值会破坏哪项绑定。
4. 对比native EEXIST、胜者随后消失、post-link readback失败三个场景，分别写出返回结果和磁盘留下的状态。

## 未实现与未验范围

本片仅为本地source store，不接网络B/C编排、真实MLflow请求或产品HTTP/UI。B的CreateExperiment创建与只读恢复、CreateRun全页唯一搜索、GetRun与取消/所有权、C的完整metric history和禁止盲重放尚未由此模块实现；inputs/工件、终态、容量/有界历史及完整E2仍未验。没有部署、读取用户profile/env/secret、训练/GPU或真实平台写入；也没有证明主机断电、fsync或跨`agentDir`协调。源码SPEC与QUALITY均已PASS，这仅验收0041本地A子模块，不代表完整E2完成。
