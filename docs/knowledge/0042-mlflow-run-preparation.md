# 0042：MLflow run preparation

**状态：完成（2026-12-10；MLflow B本地source子模块，完整E2未完成）。** 最终源码SHA为`87FB762E435F83F2E7B7F3199DBE7B6F7665A62C23B31173E87B1B06087DA742`，测试SHA为`C0005627CF8809054AFDDEB927B4E9E3D2A221069CD2735DE43873A50EEB7926`。作者最终定向测试67/67 EXIT0、完整`npm run check` session21243 EXIT0（2909 files/36s/No fixes；保留既有npm配置warning）；SOURCE SPEC与独立QUALITY对最终双SHA均PASS。实现只覆盖MLflow experiment/run创建、只读恢复和本地关联，不包含真实MLflow部署/请求或完整E2。原始日志来源、hash及历史失败见[验证归档README](../validation/2026-12-10-mlflow-run-preparation/README.md)。

实现作者：`/root/luna_max_mlflow_run_preparation_impl`（Luna max）。

前置：[0039 本地评测运行持久化](0039-ml-evaluation-persistence.md)、[0040 MLflow Tracking窄客户端](0040-mlflow-tracking-client.md)、[0041 MLflow本地publication store A](0041-mlflow-publication-store.md)、[冻结合同](../superpowers/specs/2026-12-10-mlflow-run-preparation-design.md)、[实施计划](../superpowers/plans/2026-12-10-mlflow-run-preparation.md)。验证原始输出及来源见[验证归档README](../validation/2026-12-10-mlflow-run-preparation/README.md)。

## 解决的问题

CreateExperiment或CreateRun可能已经在MLflow端成功，但客户端没有收到响应。进程重启后只看到本地claim，没有远端成功/失败的确定结论。重新发送CreateRun可能产生重复run；只按evaluation tag找到一个run，也无法证明它绑定了正确的experiment、本地评测内容和运行身份。

B复用A保存的永久claim，仅当`claimExperiment()`或`claimRun()`返回`first_claim`时发起该对象的创建请求。写入结果不确定时，保留claim并用只读读取恢复；永不因重试重新取得创建许可。读取到并核验了远端ID后，通过A写入本地linked receipt。claim属于持久本地决策，receipt只记录本地调用层已核对过的关联，不证明远端对象目前仍存在。

## 核心概念

### 输入与调用结果

输入只有`evaluationId`、`baseUrl`和调用方`AbortSignal`。evaluation ID须为规范小写UUIDv4；base URL用0040 `MlflowTrackingClient`构造器做同一边界验证，再从原始URL提取origin绑定本地intent。构造`MlflowRunPreparer`本身不访问磁盘或网络。调用方不能传experiment名、tags、远端ID、请求payload或文件路径。

`prepare()`成功返回`prepared`（evaluation、experiment和run IDs）；它不返回`awaiting_explicit_prepare`。`reconcile()`成功返回`confirmed`（还带远端实际status），缺少必要intent或claim时返回分`intent`、`experiment`、`run`阶段的`awaiting_explicit_prepare`。失败/不确定结果用tagged union表示：`cancelled`，或带stage和reason的`outcome_unknown`。`outcome_unknown`不说明MLflow对象一定存在；以A当前磁盘状态为准。`prepared`只说明本次核验到active、RUNNING且`endTime=null`，不是长期有效的C阶段授权。

Unknown reason为：

| reason | 含义 |
| --- | --- |
| `remote_unavailable` | 普通Get读取时网络、HTTP、坏wire或单请求timeout失败 |
| `remote_missing` | 指定ID读不到，或完整有界搜索没有候选；不授权再次创建 |
| `identity_conflict` | 远端身份字段和本地intent/parent不一致 |
| `inactive` | 对象已deleted，或prepare需要RUNNING却读到其他状态 |
| `ambiguous` | 完整搜索观察到多个候选 |
| `incomplete_search` | 分页、token、页数/总量上限或搜索请求失败，不能证明完整性 |
| `write_unconfirmed` | CreateExperiment/CreateRun请求调用失败（内部`invalid_input`异常仍走安全500）；成功Create后的Get回查按对应读取/身份reason处理 |
| `deadline` | 30秒总操作期限结束 |

### `prepare`创建或恢复

`MlflowRunPreparer.prepare()`绑定0039已有的本地评测winner，再按experiment、run两层处理状态：

| A状态 | B行为 |
| --- | --- |
| `experiment=missing` | 先按name读取；合法现存对象经claim、按ID核验后link而不Create；只有合法不存在且赢得`first_claim`时才CreateExperiment |
| `experiment=outcome_unknown` | 按name只读恢复；不重发CreateExperiment |
| `experiment=linked` | 按保存ID重新读取并核验；缺失或身份变化时报告unknown，不替换ID |
| `run=missing` | 直接claimRun；只有`first_claim`允许CreateRun，然后GetRun核验再link，不预先Search/GetRun |
| `run=outcome_unknown` | 有界search后按ID只读核验；不重发CreateRun |
| `run=linked` | 按保存ID重新读取并核验；缺失或身份变化时报告unknown，不替换ID |

experiment按canonical origin和固定experiment名称共享一次claim；run按本地`evaluationId`各自领取claim。两层分开存储，run claim必须绑定已linked的experiment ID。

### `reconcile`只读恢复

`reconcile()`不会创建远端experiment或run。没有intent、experiment claim或run claim时，返回`awaiting_explicit_prepare`对应阶段。对已有unknown状态，它可以查询并link已经完整核对的ID；这只会写本地receipt。experiment恢复后若run claim缺失，reconcile停在`awaiting_explicit_prepare/run`，只有后续显式prepare才可以继续创建。

### 固定的身份配方

共享experiment名为`personal-agent-ml-evaluation-v1`，要求name精确匹配、lifecycle为active，并具有以下两个必需marker：

- `personal_agent_e2_kind=classification_evaluation`
- `personal_agent_schema_version=1`

这些marker只用于匹配本项目的schema配方，不认证创建者身份。

Run需要精确匹配parent experiment ID、`personal-agent-eval-<evaluationId>` runName、本地winner `createdAt`派生的startTime，以及四个必需tag：两个experiment marker、`personal_agent_run_content_hash`和由0040注入的`personal_agent_eval_id`。prepare只有在run active、状态`RUNNING`且`endTime=null`时返回`prepared`。reconcile可报告身份一致的终态，但不改变状态，也不代表metrics或工件已经发布。

只有HTTP 404且error code精确为`RESOURCE_DOES_NOT_EXIST`才是合法missing。普通404、缺失code、错误marker、错误name或deleted对象都不能授权创建替代对象。CreateExperiment名称竞争返回400/`RESOURCE_ALREADY_EXISTS`时，本次保留claim并报告write unknown；之后显式调用仍须按name、marker和ID读取并核对，不能凭错误码直接link。

`MlflowRunPreparationError`只暴露固定状态和固定消息：400 `Invalid MLflow preparation input`；404 `MLflow preparation source or intent not found`；409 `MLflow preparation binding conflict`；500 `MLflow preparation storage operation failed`；503 `MLflow preparation service is closing`。不会回显path、URL、JSON、cause或MLflow原始错误。操作返回时先判调用方cancel，再判总deadline；其后再按创建/读取/身份/分页结果映射unknown reason。0040单请求timeout按调用路径归类：普通Get为`remote_unavailable`、Search页为`incomplete_search`、Create调用失败为`write_unconfirmed`；调用方取消和30秒总deadline优先。

### 有界搜索不等于远端快照

Unknown run通过0040固定的`searchRunsPage()`查询。最多读10页、累计最多1000条；必须读完整个有界搜索后才能确认0/1/多候选。重复page token、跨页重复run ID、分页失败、超过上限或10页后仍有next token，都不能证明唯一性，返回`incomplete_search`。唯一候选还要通过GetRun按ID二次核验后才能link。原“单页1001条”用例已改为101条单页坏wire用例：它只证明0040拒绝超过100条的单页并使B返回`incomplete_search`，不命中B累计`runCount > 1000`保护。固定10页×100的合法上界内累计超过1000不可达，因此不能声称该累计分支已执行。

完整分页只代表本次请求遍历观察到的结果，不是数据库快照。固定SQL/FileStore实现可能在页面间发生外部增删，导致遗漏但没有重复ID；B不以全局唯一性或外部并发下无遗漏作保证，也不增加全局锁、重扫或自动重试。

### 取消、期限与关闭

每次prepare/reconcile有一个30秒总期限；0040每个HTTP请求仍有5秒限制。`track()`在同步接受调用时创建context/deadline，再排入操作；父方法在末端helper await返回后复查取消/期限，调用方取消优先于deadline。有效RED证明旧实现可能在该恢复窗口返回`prepared`、`confirmed`或`awaiting_explicit_prepare/run`，而不是`cancelled`；修复后对应结果为`cancelled`。取消不回滚claim或receipt，也不释放创建资格；已开始的本地IO允许结束。`settle()`仍drain已接受操作，并以固定503拒绝关闭后的新入口。

`settle()`关闭新入口并等待所有已接受的promise结束。关闭后新的prepare/reconcile以固定503错误拒绝；已接受操作不留后台请求。

## 数据流

```text
prepare
  → createIntent：绑定0039已保存winner
  → readExperiment
      missing：get-by-name
        合法现存对象：claimExperiment → 按claim状态核验/恢复 → link，不Create
        合法不存在：claimExperiment
          first_claim：CreateExperiment → GetExperiment(id) → linkExperiment
          existing：按claim当前状态读取/恢复
      unknown：get-by-name → 核验 → GetExperiment(id) → linkExperiment
      linked：GetExperiment(保存的ID)并重新核验
  → readRun
      missing：claimRun → first_claim时CreateRun → 核验响应 → GetRun(id) → linkRun
      unknown：完整search分页 → 唯一候选GetRun(id) → linkRun
      linked：GetRun(保存的ID)并重新核验
  → 返回prepared，或返回阶段/原因明确的pending结果

reconcile
  → readIntent；无intent则awaiting_explicit_prepare/intent
  → 只读恢复experiment和run
  → 可写已核验ID的本地receipt，不发送CreateExperiment/CreateRun
```

## 设计取舍

- B是编排层：用0041 `MlflowPublicationStore`管理intent、claim和receipt，用0040 `MlflowTrackingClient`执行固定协议；不复制fetch、不修改A/0040/0039。
- `first_claim`是本地唯一写入许可，不是远端事务承诺。Create请求结果不确定时保持unknown，宁可要求显式恢复，也不自动重复POST。
- Experiment和run分层核验，run身份含experiment parent；按ID读取已linked对象，绝不改选同tag的另一个对象。
- 只在同一`agentDir`的协议参与者之间使用A的原子claim；不同目录、外部手动创建及外部同时增删不受本地唯一性保证。
- 不加入后台恢复、重试、lease、clock/transport注入、磁盘schema、UI或新依赖。没有LogBatch、UpdateRun、metrics、inputs、工件、终态、容量/历史和真实平台调用。

## 真实源码与关键符号

| 文件 | 关键符号 |
| --- | --- |
| [mlflow-run-preparation.ts](../../packages/personal-web/src/ml/evaluation/mlflow-run-preparation.ts) | `MlflowRunPreparationInput`、结果与pending tagged unions、`MlflowRunPreparationError`；`MlflowRunPreparer.prepare/reconcile/settle`；`prepareOnce/reconcileOnce`；`prepareMissingExperiment/recoverExperiment/readAndLinkExperiment`；`prepareMissingRun/recoverUnknownRun/verifyLinkedRun`；`createContext/callStore/callTracking/pendingFor`；`experimentIdentityReason/runIdentityReason/findTag` |
| [mlflow-run-preparation.test.ts](../../packages/personal-web/test/mlflow-run-preparation.test.ts) | `seedEvaluation()`用真实0039 store创建winner；`startFauxServer()`提供loopback HTTP；`runFixture()`构造完整MLflow wire run；`claimUnknownRun()`建立本地claim；取消测试以原Promise和`.then()`观察器构造确定时序；`createGate()/waitForGate()`控制并发与关闭边界。最终测试为67/67。 |
| [0041本地publication store](../../packages/personal-web/src/ml/evaluation/mlflow-publication-store.ts) | `createIntent/readIntent/claimExperiment/readExperiment/linkExperiment/claimRun/readRun/linkRun`；持久本地状态与B层关联边界。 |
| [0040 Tracking客户端](../../packages/personal-web/src/ml/evaluation/mlflow-tracking-client.ts) | `getExperimentByName/createExperiment/getExperiment/createRun/getRun/searchRunsPage`；固定wire传输与每次请求timeout。 |

## 作者验证与证据

P2修复前的SOURCE SPEC通过基线为：源码28,213 bytes、SHA-256 `30BE688A5DBC07C6BD14EDB45B392AD71B3712D72CDECFB2F88033DA17AC0A3C`；测试126,548 bytes、SHA-256 `189D6C9526EF8D4251FB8C9FD925EEDAD27E764A13622622B09BDA0B3C04628D`。作者在`packages/personal-web`运行定向测试，65/65通过；完整check session42998 EXIT0，Biome 2909 files/36s/Fixed 1 file（仅track参数行格式），格式化后全文复读源码并重跑65项。该版本SOURCE SPEC最终PASS，但QUALITY随后发现P2；此处作为修前历史，不是最终验收。

更早60/60与完整check历史及14份post-spec记录均保留，具体执行者、TEMP来源和哈希见[验证归档](../validation/2026-12-10-mlflow-run-preparation/README.md)。root全文读取相应日志并核SHA，没有亲自运行这些测试或check。

### 最终冻结版本与双审验收

最终源码SHA-256为`87FB762E435F83F2E7B7F3199DBE7B6F7665A62C23B31173E87B1B06087DA742`（28,230 bytes），测试SHA-256为`C0005627CF8809054AFDDEB927B4E9E3D2A221069CD2735DE43873A50EEB7926`（133,163 bytes）。原作者最终运行`node --test test/mlflow-run-preparation.test.ts`，67/67 EXIT0；作者完整`npm run check` session21243 EXIT0，Biome 2909 files/36s/No fixes，保留既有npm配置warning。作者格式调整后全文复读source并重跑67项。root全文读取最终测试/check原始输出及本轮有效RED，核对SHA；没有亲自运行测试或check。

最终测试stdout、最终check stdout、P2 RED及首次失败check均按字节保存于[post-quality归档](../validation/2026-12-10-mlflow-run-preparation/README.md)。session21243的check原始输出SHA恰与更早60项历史check相同，但它来自此次新执行的TEMP文件和独立归档，不能把两次执行合并。SOURCE SPEC窄复核与独立QUALITY最终PASS，P2关闭；二审没有要求重跑67项或check。

### SOURCE SPEC复核与确定性修复

原`contract_audit`的SOURCE SPEC先发现末端helper await返回后父方法未再次检查signal。旧`linked-raw.log`来自额外包一层async/await的monkeypatch，完整脚本未保留；reviewer已正式撤回它可证明原生竞态的结论。该raw只作为扰动时序的历史观察保留，路径为`C:\Users\14290\AppData\Local\Temp\mlflow-b-cancel-boundary-0c0edf0be8394a63857490eea7572794\linked-raw.log`，SHA-256 `4CC9D677CC00B703EB94BC7AF1494AA6F3EF08CE39BA968592058F4D0F0C3625`，不用于证明产品缺陷。

之后的有效RED没有改写被测异步调用：普通function返回同一个原始Promise，只挂`.then()`观察器并在microtask中abort；测试先确认Promise identity、observer触发和signal已aborted，再比较结果。四条取消RED覆盖prepare/reconcile返回前的Tracking `getRun()`及A store `linkRun()`/`readRun()`恢复窗口；旧实现可在取消已发生后返回`prepared`、`confirmed`或`awaiting_explicit_prepare/run`。修复在每个末端helper await之后重新应用取消/期限决策，使调用方signal优先于这些公开结果。第五条独立RED用`AbortSignal.timeout(30_000)`同步计数证明旧`prepare()`返回前context尚未创建（0次、期望1次）；修复为接受调用时同步创建context/deadline，再排入操作。Promise错误传播及`closing`/`settle()`语义保持原合同。

另补一条连续状态测试：`reconcile`恢复experiment并停在`awaiting_explicit_prepare/run`后，同一存储的显式`prepare`继续创建缺少的run。单页覆盖由原1001条改为101条坏wire，证明0040的单页100条上限映射成`incomplete_search`；不声称触发B累计1000条保护。最终SOURCE SPEC确认上述修复和覆盖满足合同；随后QUALITY报告另一项独立P2，见下节。

### QUALITY P2与最小修复（已关闭）

fresh独立QUALITY报告一项P2：`track()`创建的context仍保存调用方传入的可变input对象。调用方在`prepare()`/`reconcile()`已接受后修改`evaluationId`，后续intent和请求可能采用新ID；替换`input.signal`后再abort原signal，取消状态可能被映射成`remote_unavailable`而非`cancelled`。这与前述父await取消窗口问题不同，也不能由额外包装`await`的旧reviewer raw证明。

作者取得的有效RED是在真实0039/A store与loopback faux中，接受操作后修改evaluation ID，观察到新ID进入intent/wire/DTO；另一个用例替换`input.signal`并abort原signal，旧实现返回unknown且落本地intent，预期是`cancelled`且没有intent。总计67 cases中旧65通过、新增2失败。有效RED原始输出见[post-quality/target-file-red.stdout.txt](../validation/2026-12-10-mlflow-run-preparation/post-quality/target-file-red.stdout.txt)，SHA-256 `567BE7BFACF9B8855A433BC524E0E35802D55385AB6285FD151585801605B536`；root全文读取并核hash，未亲自运行。

最小修复在同步接受操作时将`evaluationId`、`baseUrl`和原始`AbortSignal`引用解构进私有context；后续执行、返回结果与`pendingFor`读取这些固定值，不再从可变DTO取值。它没有克隆signal、深度冻结input或增加API。修后新增两条测试使最终套件达到67/67，完整check session21243 EXIT0；原SOURCE SPEC与独立QUALITY对最终双SHA窄复核均PASS。reviewer曾报告的两项探索probe已清理且没有数值exit/artifact，不是RED或本次修复依据，不重建。旧`linked-raw.log`额外引入await，reviewer已正式撤回其能证明原生竞态的结论。

### 阶段失败与修正记录

- 首次定向运行因目标模块不存在报`ERR_MODULE_NOT_FOUND`、EXIT1；最小输入用例1/1后，Task1 input/no-intent定向集为5/5。它们是TDD阶段结果，不是最终60项结果。
- Task2首次创建RED展示实现前返回固定safe 500。一个后续green失败是测试fixture遗漏0040会自动注入的eval tag；修正fixture后创建路径6/6。该组也覆盖linked ID复验和采用现存marked experiment。
- Task3 run reconcile首轮11/11。第二页覆盖补测的RED显示缺少第二次SearchRuns，GREEN读取第二页后该阶段共12/12。此补测对齐B的分页合同覆盖；既有unknown/identity_conflict结果没有证明错误link或重放。
- `fixture漏evaltag`、`nullpageToken`、receipt fixture漏`operationId`、第二个CreateExperiment gate和5秒timeout断言等被作者核实为测试fixture/断言问题，不据此声称生产缺陷。
- 两次中间完整check失败后分别修正Biome的两个`noFallthroughSwitchClause`问题和测试代码的7个TypeScript类型问题（handler返回类型、await后收窄、link mock漏return等）；随后移除typed值上多余guard，修前60/60及完整check通过。它们是旧基线的代码格式/测试类型收口过程，不等于产品行为失败。
- SOURCE SPEC阶段新增4条有效取消RED与1条deadline同步起算RED。取消用例保持同一Promise，先核observer和signal，再观察到旧实现返回非cancelled的公开结果；对应7份独立GREEN日志覆盖四条取消修复、deadline起算、reconcile后显式prepare及101条单页边界。SPEC最终复核PASS；QUALITY另发现可变input P2，已由作者有效RED、最小修复和最终双审关闭，见上节。

## 常见失败模式

- 看到`outcome_unknown`就再次CreateExperiment/CreateRun会重复副作用；unknown状态只允许按合同读取和恢复。
- `RESOURCE_ALREADY_EXISTS`只说明名称竞争，不证明竞争对象符合本地配方；必须后续读取并核验。
- 提前在第一页找到一个run并link，会漏掉后续页的身份冲突、deleted候选或第二个匹配项。只有完整分页后才判断唯一候选。
- 一旦linked对象失踪就按name或eval tag挑另一个对象，会破坏已记录ID绑定；应报告remote_missing/unknown，不替换。
- 把`cancelled`当作回滚或把`settle()`当作强制终止文件IO，会忽视已持久化claim和已开始本地IO。
- 把本地receipt当作远端最新事实，会漏掉对象删除或身份变化；每次操作都重新按保存ID读取。
- 把faux loopback测试、源码SPEC或作者完整check说成真实MLflow部署或完整E2验收，超出当前证据。

## 可学习点与可选练习

可从`MlflowRunPreparer.prepare()`追踪一次首次创建，逐步标出每个await、signal检查、claim落盘和receipt写入；再从`reconcile()`追踪同一个unknown run只读恢复。

可选练习，仅用于学习，不是当前模块验收或开发前置：

1. 为experiment和run分别画出`missing`、`outcome_unknown`、`linked`状态图，并标出唯一允许Create的`first_claim`转移。
2. 解释Get-by-name的404为什么只有带`RESOURCE_DOES_NOT_EXIST`才可视为missing；说明`RESOURCE_ALREADY_EXISTS`为什么不能直接link。
3. 根据10页/1000条上限推演：重复token、跨页重复ID、第二页冲突与第10页仍有token分别返回什么结果。
4. 对照取消前后claim、CreateRun响应丢失、receipt已经保存三个场景，指出下次显式prepare/reconcile可做什么、不能做什么。

## 尚未实现或尚未验收

本卡记录的B本地source子模块于2026-12-10完成验收：源码/test双SHA冻结，作者67/67和check21243通过，SOURCE SPEC及QUALITY最终PASS，P2关闭。没有真实MLflow API/部署/写入，没有产品HTTP/UI挂接，没有C指标发布、inputs/工件、终态、容量/有界历史或跨run比较，也没有验证机器断电/fsync/跨agentDir协调。因此该模块完成不代表完整E2。
