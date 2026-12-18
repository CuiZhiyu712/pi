# 0039：ML 本地评测运行持久化与稳定请求身份

完成日期：2026-12-07。**状态：完成（E2本地source组件；HTTP/Web、MLflow与完整E2未完成）。** 独立SOURCE SPEC与QUALITY、补测后的原SPEC→QUALITY窄复核均PASS。Sol已核源码、验证与本卡，登记[INDEX](INDEX.md)。

前置：[0014 本地数据集](0014-label-studio-ml-data.md)、[0030 预测与分类指标](0030-ml-local-evaluation-metrics.md)、[0032 精确标注版本读取](0032-ml-exact-annotation-reader.md)、[0033 请求身份](0033-evaluation-run-request-identity.md)。[设计合同](../superpowers/specs/2026-12-07-ml-evaluation-persistence-design.md)、[实施计划](../superpowers/plans/2026-12-07-ml-evaluation-persistence.md)、[验证记录与直接捕获日志](../validation/2026-12-07-ml-evaluation-persistence/README.md)。

## 解决的问题

0030能计算固定test样本的指标，但结果原来只在内存中。保存成功后若调用方丢失响应，重新生成运行ID可能创建第二次实验；用结果hash当运行ID又会把用户明确重跑的两次实验合并。

例如R已保存、响应丢失：调用方保留R与原预测JSON，重试返回原记录和创建时间；明确重跑改用新UUID S，保留第二份记录。若R改传另一份预测文件则409，原实验不被覆盖。

本片将一次本地计算保存为不可变JSON，并提供可等待关闭的组合服务。它复用已有数据、标注和指标计算，没有重写D2或加入训练执行器。

## 核心概念与数据流

### 请求身份与两个预测摘要

`runId`是调用方首次调用前生成的规范小写UUIDv4。`predictionFileSha256`对原始输入字符串的UTF-8字节计算；`result.predictionSha256`沿0030对dataset test顺序下的规范预测数组计算。二者职责不同。

同ID重试要求原文件字节相同；仅改JSON空白或预测行序也会冲突，虽然规范预测摘要可能不变。调用方须保存原文件与ID，不能在重试时悄悄格式化。新ID允许相同输入的独立实验。

```text
evaluate(runId, predictionJson)
  → 同步登记有限操作，检查关闭状态
  → UUID、1 MiB、既有严格parser、原文件SHA
  → store.read(runId)
      已保存：核文件/数据/标注身份与unknown来源，直接返回
      未保存：source.dataset(id) → source.annotationVersion(datasetId, versionId)
             → evaluateMlPredictions(..., { kind: "unknown" })
             → store.createOrRead(...) → 返回持久赢家
```

已保存运行的重试和`get()`都不访问D2；即使注入一个拒绝所有读取的port，仍能恢复记录。这是本地历史读取，不是重新认证远端平台、人工标签或模型结果。

### 原子首次发布

正式目录为`<agentDir>/ml/evaluation/runs/`。记录含schema版本、run ID、首次创建时间、文件SHA、完整`MlEvaluationResult`与内容hash，不保存源样本文本、原预测文件或路径。

store在同目录以`wx`/0600写完整随机临时文件，再用`link()`创建正式UUID文件。两个实例同时提交同一ID时，只有一个link成功；EEXIST败方严格读取赢家，同绑定返回赢家，异绑定409。创建时间以赢家为准。

EEXIST后赢家损坏或消失返回500，不能重新发布夺取同一身份。成功link后读回失败也不删除正式文件，调用方可以保留原ID恢复。finally只尝试移除本次临时文件。

### 磁盘是信任边界

`read()`检查普通文件、2 MiB实际字节上限、严格UTF-8及精确JSON schema。结果仍限1 MiB、100类和2000行；它重新核对行ID/标签/coverage、混淆矩阵、accuracy、逐类F1、macro-F1、两个规范摘要和完整封装hash。

内容hash固定为`sha256(JSON.stringify(["personal-agent:ml-evaluation-run", 1, payload]))`；payload和嵌套对象按合同字段顺序投影。序列化只用于一次性存储校验，不用于对象相等比较。篡改矩阵后重算外层hash仍被拒绝；但hash不是签名，不能证明真实来源。

`sample_id`必须非空且只含合法Unicode scalar，保持原文。新store不trim它；真实D2的规范化由DatasetStore负责。类标签继续遵守0030的类别规范。`metricVersion: 1`只在磁盘unknown解析时验证，不重复检查已typed字面量。

### 错误与关闭

`MlEvaluationRunError.status`区分400输入、409绑定冲突、413上传/存储上限、500存储错误和503关闭/来源不可用；合法缺失记录是null。D2的typed status被映射为固定安全文本，不回显原Error.message、路径或stack。

parser和evaluator的catch只包裹对应纯计算调用，不能把后续IO错误误报成400。预测超过1 MiB先413；现有evaluator对结果超限仍抛普通Error，所以本服务按既有合同返回固定400，没有按message猜状态。

service同步登记操作；`settle()`同步关闭新入口并循环等待已接受操作。关闭期间旧请求可完成发布，新evaluate/get返回503；重复settle安全。service不关闭注入D2，未来宿主应先等待E2收敛再关闭D2。本片没有运行取消状态机、后台轮询或远端写入。

## 设计取舍

- **使用UUID请求身份并保留两种摘要。** 解决“请求重试”与“明确新实验”的区别，避免内容去重吞掉重跑。
- **复用固定读取port。** 仅依赖`Pick<MlIntegration, "dataset" | "annotationVersion">`，不创建真实integration，不调用刷新标注、health或sync。
- **沿用同目录hard-link模式。** 完整文件首次发布、不覆盖赢家；没有额外mapping、锁或执行lease。
- **读盘重算结果关系。** checksum只能检查字节绑定，指标与逐行事实还须一致。
- **区分缺失与普通IO失败。** Windows上非目录父路径可能表现为ENOENT；store逐层核目录，避免把损坏目录树误报成“没有历史”。
- **首片只按ID读。** 无全目录扫描、历史列表、全局文件配额或自动清理。后续Web创建入口前须另交付容量和有界历史合同，2 MiB并不是整个目录的总容量保证。

## 真实源码与关键符号

| 文件 | 符号与职责 |
| --- | --- |
| [run-store.ts](../../packages/personal-web/src/ml/evaluation/run-store.ts) | `MlEvaluationRunRecord`、`MlEvaluationRunError`、`MlEvaluationRunStore.read()/createOrRead()`；`parseRecord()`、`parseResult()`、`matchesComputedMetrics()`、`assertSameBinding()`与`contentHash()`；`directoryExists()/isDirectory()`区分目录缺失和非目录错误 |
| [service.ts](../../packages/personal-web/src/ml/evaluation/service.ts) | `MlEvaluationService.evaluate()/get()/settle()`、`evaluateOnce()`与`track()`；`sourceFailure()/sourceStatusFailure()`固定错误投影 |
| [store tests](../../packages/personal-web/test/ml-evaluation-run-store.test.ts) | 13项，真实自有文件、双实例并发、损坏记录、原生EEXIST witness与内置mock恢复 |
| [service tests](../../packages/personal-web/test/ml-evaluation-service.test.ts) | 最终12项，typed faux source、手算、无D2重试、输入/错误边界、单/双deferred关闭gate |

直接复用：[predictions.ts](../../packages/personal-web/src/ml/evaluation/predictions.ts)、[metrics.ts](../../packages/personal-web/src/ml/evaluation/metrics.ts)、[D2 integration](../../packages/personal-web/src/ml/integration.ts)。这些旧模块、共享入口与依赖均未因本片修改。

## 已执行验证与来源

- 作者先运行两个新文件的缺模块RED，再实现；作者回报store13+service11共24/24、完整check89352 exit0。先前check40648因未使用helper失败，31100因mock回调隐式any失败，均在最终四文件中修正。
- 作者的stdout归档由原工具输出重建，末段npm header存在转录差异，不能称原始raw日志。Sol为补这一证据缺口实际独立执行一次完整`npm run check`，session19839 exit0；完整输出直接读取：2903files/35s/No fixes，依赖/import/entry/install-lock/TypeScript/examples/browser smoke全链通过，仅既有npm配置warning。没有为取session重复跑作者命令，也未修改该历史归档。
- Sol随后独立执行`node --test --test-timeout=30000 packages/personal-web/test/ml-evaluation-run-store.test.ts packages/personal-web/test/ml-evaluation-service.test.ts`：24/24、fail/skip/cancel均0、exit0；命令即时结束，无延续session。
- 手算四行矩阵`[[1,1],[0,2]]`、accuracy0.75、macro-F1约11/15；真实store重建、同ID恢复、新ID独立记录、raw空白/行序冲突、100类/2000行、超限/UTF-8/损坏schema和重算hash的矛盾矩阵均有用例。
- EEXIST用例先由原生link实际失败，再在自有目录移除/损坏赢家；witness为2次，finally恢复mock及ESM binding。两个实例并发只保留一个完整赢家。关闭用entered/release gate观察，不用sleep猜进度。
- 独立SOURCE SPEC和初轮QUALITY均PASS；QUALITY提醒计划中的“同tick多操作drain”缺少直接用例。原作者仅增双gate测试，生产源码和store测试未动。Sol复读发现按source到达序分gate却固定await第一调用的调度假设，要求改为`Promise.race`观察任一完成者，再释放另一gate并`Promise.all`核各自ID。该项为补测自身收口，未实测产品失败，不称为生产竞态修复。
- 最终service文件由作者运行12/12、exit0，无延续session。check33542曾因测试`includes`的UUID template literal类型错误exit1；改显式`===`后最终check63110 exit0，2903files/35s/No fixes，完整链通过。原始输出由PowerShell直接捕获到自有TEMP，Sol已全文读取；这次只重跑受影响service，没有重跑未变store13项。root较早24/24和check19839是补充测试前证据，不能冒称root执行最终25项组合。
- 最终补测原SPEC→QUALITY窄复核均PASS，覆盖缺口关闭，生产源码没有因此修改。Sol已全文读四文件并复读新增case、核最终SHA；没有build、旧19/109或全测试重复执行。check63110的直接捕获日志已按原字节归档，TEMP与副本SHA均为`1593BAB5B416E81D44C59E55E1B8D3ADC4C3E7F74B7AB68EFAAB9B8D6F2C2E0C`。

| 文件 | 最终SHA-256 |
| --- | --- |
| run-store.ts | `9CEE4148C6268842951A0998DC2F7AED2BBFD06735C7D7B65CC29B9C69BD61AA` |
| service.ts | `08F89DB07E2526FB833FAD9CBB1EDEF220F208B75469C4974F8515AE10A9DC0E` |
| ml-evaluation-run-store.test.ts | `4EE58600237ABC9712DD92A3235D35EFB0218DC2996AA7A59C0CF941DE9BF370` |
| ml-evaluation-service.test.ts | `5565F65D78AF101842375B2144850E3A28CCE2F239FBABDF7DFE6C494F123A24` |

## 常见失败模式

- 重试时生成新UUID，或重排JSON后仍认为是原文件：分别可能新增实验或触发409；调用方要保留原请求身份。
- 以内容hash作为run ID：同输入明确重跑会被误合并。
- 将ENOENT一概当“没有记录”：Windows非目录父路径的IO失败可能被隐藏。
- EEXIST后文件坏了就重写：会破坏永久赢家；应返回500并保留事实。
- 只验证外层hash，不核指标与rows关系：重算hash的矛盾记录会被当有效。
- 直接透传D2错误文本：即使是typed错误，也不能假设任意message可安全返回。
- 关闭仅设置boolean却不登记/等待promise：宿主退出可能早于已接受的文件发布。
- 把新实例读取成功说成断电持久性或MLflow成功：本次没有这些运行证据。

## 可学习点与可选练习

可沿`evaluateOnce()`追踪“先读既有记录”与“读取D2再计算”两条路径，再沿store的link/EEXIST/strict read观察请求身份怎样落到文件协议。理解异常处理范围：输入、数据源与文件错误的catch属于不同边界。

可选练习，不是继续开发或验收前置：

1. 画出同ID两实例并发的link赢家/败方时序，指出原创建时间来自哪里。
2. 对同一预测JSON增加换行，说明两个预测摘要分别是否变化，以及为何新ID仍可运行。
3. 用既有EEXIST测试解释“read包装”与“原生错误witness”的证据差别。
4. 对照关闭gate说明原请求可保存、新请求却503为何不矛盾。

## 未验与后续

没有HTTP/Web入口、MLflow客户端/部署/写入、跨run比较、训练/GPU或真实模型调用；没有读取用户密钥/profile/env、启停真实服务或commit/push。文件协议的原子发布与新实例恢复不证明OS kill、fsync、主机重启或断电。完成本地组件后仍需容量/历史、平台客户端及持久写入恢复、产品接入的独立交付；完整E2未完成。
