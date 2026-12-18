# 0034：任务集发布预览与目标绑定

状态：完成（E1 source-only发布确认服务；产品HTTP/UI及完整E1未完成）。  
完成日期：2026-12-07（Asia/Shanghai）。代码和定向验证完成于2026-12-06，独立QUALITY在额度中断后于本日完成。  
前置知识：[0021任务集发布](0021-task-set-publication.md)、[0020永久claim](0020-opik-evaluation-claims.md)、[0013显式导出](0013-opik-data-export.md)。计划：[发布确认实施计划](../superpowers/plans/2026-12-06-evaluation-publication-consent.md)。

## 问题与例子

页面预览“将任务集T发布到项目A”后，服务重启且配置改成项目B。若确认请求只有taskSetId，首次发布intent可能绑定B。内容hash能确定任务集内容，但不能确定用户预览的目的地。

`EvaluationPublicationService`在原publisher前增加内容与目标的联合身份。预览返回固定配置的url/workspace、projectName、完整本地taskSet及consentId；发布时重新读取并核验任务集，再用当前服务固定配置计算consentId，旧确认不匹配就拒绝，尚未调用publisher，也没有网络请求或新publication文件。

## 核心概念与数据流

consentId是SHA-256，输入为按固定顺序编码的JSON数组：

```text
["personal-agent:opik:evaluation-publication-consent", 1,
 normalizedTarget.url, normalizedTarget.workspace, projectName,
 taskSet.taskSetId, taskSet.contentHash]
```

这里序列化用于建立一次内容身份，不是通过序列化比较两个对象。namespace与版本隔离其他用途的hash。taskSet存档已不可变，读取时会重新核内容hash，因此无需新增preview sidecar；同内容、同配置重启后会得到相同consentId。

```text
preview(taskSetId)
  → 校验ID值域 → 读本地taskSet并核hash → 计算consentId
  → 返回目标、项目、taskSet与consentId（零网络、零preview写入）

publish({taskSetId, consentId}, signal)
  → 校验两个ID值域 → 检查取消 → 读本地taskSet → 再检查取消
  → 用固定server配置重算并核对consentId
  → 原publisher.publish → 原intent/永久claim/远端读回/receipt协议

reconcile(taskSetId, signal)
  → 校验ID → 检查取消 → 读本地taskSet → 再检查取消
  → 原publisher.reconcile（独立恢复，不调用publish）
```

- 三个入口均要求taskSetId为64位小写十六进制；publish另要求consentId相同值域。格式错误用typed service error返回400，明确缺失用404，确认不匹配用409。
- 损坏存档、磁盘错误、已有intent目标冲突及远端故障保持原错误，不按message猜HTTP状态。未来HTTP对未知错误仍须通用500，不能泄露文件系统路径。
- 构造器通过已有normalizeEvaluationTarget固定loopback HTTP目标；projectName沿原publisher规则：非空且length不超过150，不trim。平台配置parser另有更窄规则，本模块不替换它。
- preview返回单独的target浅对象，修改返回值不会改变服务保有的目标。任务集仍由原store验证，不新增冻结、深拷贝或内容缓存。
- 有效确认后才允许原publisher检查已有intent及receipt。已存在不同目的地的intent仍拒绝重绑；即便为新目标生成了新预览，也不能覆盖旧intent。

consentId不是秘密、权限签名或用户点击证明；它解决预览内容与目标变化的问题。同源HTTP校验、页面显示及用户确认按钮属于后续产品层，本片尚未实现。

## 设计取舍与边界

复用[0021](0021-task-set-publication.md)的publisher，保留dataset/items写入、永久claim、读回及receipt的全部原语义。本片只新增两个文件，没有改publisher、持久schema、配置parser或run controller。

`reconcile`不要求consent，因为它不授权远端业务写入；它仍可能创建本地intent、claim或confirmation marker，不能称为零磁盘写入的只读服务。它也不能被用作发布确认的替代入口。

本service要求caller传AbortSignal，在taskset读取await后再次同步检查。它没有独立宿主生命周期；后续EvaluationIntegration必须跟踪已经接受的调用并在关闭时等待收敛。当前没有HTTP route、浏览器panel或新dist，也没有真实Opik/provider验收。

## 真实源码与关键符号

- [publication-service.ts](../../packages/personal-web/src/evaluation/publication-service.ts)：`EvaluationPublicationService`、`preview()`、`publish()`、`reconcile()`、`EvaluationPublicationPreview`、`EvaluationPublicationConfirmation`、`EvaluationPublicationServiceError`、`consentId()`。
- [task-set.ts](../../packages/personal-web/src/evaluation/task-set.ts)：`EvaluationTaskSetStore.read()`核验不可变taskSet及内容hash；`create()`仍只保存本地数据。
- [publication.ts](../../packages/personal-web/src/evaluation/publication.ts)：原`EvaluationTaskSetPublisher.publish/reconcile`、`assertRequestedBinding()`与`validateProjectName()`；本片没有改动这些函数。
- [publication-store.ts](../../packages/personal-web/src/evaluation/publication-store.ts)：原immutable intent/receipt绑定与读回。
- [D1 integration.ts](../../packages/personal-web/src/platforms/integration.ts)：既有`consentId()`是namespace/version/固定目标与内容hash的设计参照；没有复制D1导出调度。
- [定向测试](../../packages/personal-web/test/evaluation-publication-service.test.ts)：真实本地stores、自建短小loopback faux Opik、取消gate与归属受限的临时目录清理。

## 实际验证与审查

1. 作者先直接import缺失模块，得到`ERR_MODULE_NOT_FOUND`的TDD RED。初次实现后的fixture暴露items页size必须等于本页实际条数，作者仅修faux fixture，不改原reader/publisher合同。
2. 作者新增suite最终9/9；root独立初次也是9/9。root完整check15281 exit0，但Biome格式化两文件且留下5个useTemplate infos，没有据此验收。
3. 原作者清理五处模板字面量，内联仅调用一次的consent格式validator；取消测试改为保留实际gate引用，finally先释放所有gate、等待已启动operations收敛，再恢复prototype、关faux服务和清理自有目录。修后作者9/9，root独立最终9/9，0 fail/skip。
4. root修后完整`npm run check` session57863 EXIT0，Biome检查2892个文件、35秒、No fixes applied。deps/imports/entry/install-lock、TypeScript、examples与browser smoke均通过；保留既有npm min-release-age配置warnings，没有新增lint infos。
5. 独立SOURCE SPEC最终PASS；QUALITY先因额度中断，没有伪称完成，下一次调度核原任务无running及磁盘hash后仅恢复原代理一次，2026-12-07最终QUALITY PASS，无阻断。两个审查者均只读，没有额外运行test/check。

9个case覆盖稳定预览及新实例、构造器项目名边界、URL/workspace/project/taskset绑定、三个入口400/404与409、损坏存档原错、完整faux发布及receipt重用、已有intent变更零网络且字节不变、独立reconcile、预取消及读取gate后取消。它们不证明真实平台或完整浏览器流程，也不是断电/跨进程崩溃验收。

最终SHA-256：

| 文件 | SHA-256 |
| --- | --- |
| `packages/personal-web/src/evaluation/publication-service.ts` | `A6C8E0821587242621559EF303345C6D2A41E637EDAC36543D7FE1460375BC22` |
| `packages/personal-web/test/evaluation-publication-service.test.ts` | `DE26E770592F50F2272D7F761816EED0EFA97E8EDE61E6ED45B4924B9D145A74` |

未运行npm test/全Vitest、真实平台访问、付费provider、实际profile/密钥读取、build/install或commit/push。旧109/83等已通过套件没有重播。

## 常见失败模式

- 只确认taskSetId：目标配置变化后旧页面可能首次写入另一项目。
- 在receipt快速返回后才校验consent：重试会绕过当前目标与预览绑定。
- 用新确认覆盖已有intent：内容身份不授权改变已经固定的publication目的地。
- 把reconcile称为完全无副作用：它不做远端业务写入，但会使用原本地恢复marker协议。
- 只在读取之前检查signal：异步本地读取期间取消后仍可能进入publisher；await后检查必须保留。
- finally只释放nextGate：gate被取走并清空nextGate后，真实wait仍可能挂起。应持有实际gate引用并等待已启动操作再删fixture。
- 把hash说成权限证明：页面确认与HTTP边界仍有独立责任，且目前尚未接入。

## 可学习点与可选练习

可学习内容寻址、确认对象与目的地绑定、不可变intent与可重算preview的不同责任、typed错误和值域检查，以及AbortSignal跨await传播。

可选练习（未实施，不是后续开发的前置条件）：画出“预览A→宿主重启为B→旧确认”的时序；分别改变hash输入中的url/workspace/project/content，解释拒绝应发生在哪一步；对比preview、publish与reconcile各自允许的本地/远端副作用。
