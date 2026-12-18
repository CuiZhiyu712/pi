# 0044：MLflow 本地结果发布 claim store

完成日期：2026-12-10

**状态：完成（2026-12-10；本地 source-only C2 持久结果状态/claim/receipt；C3 与完整 C/E2 未完成）。** C2 从 0039 已验证的 winner、0041 的只读 publication intent/run link 和 0043 的固定投影构造本地发送 claim，并保存独立的确认 receipt。它不执行 LogBatch，也不访问 MLflow。作者最终定向测试 15/15 EXIT0，完整 npm run check session 34512 EXIT0（2913 files/39s/No fixes，既有 npm 配置 warnings）；原 SOURCE SPEC 与独立 QUALITY 均最终 PASS。作者执行测试与 check；root 全文读取源码、测试和两代原始验证输出并核 SHA，没有亲自运行。源码/test SHA 与原始日志见[验证 README](../validation/2026-12-10-mlflow-result-store/README.md)。

前置：[0039 本地评测运行持久化](0039-ml-evaluation-persistence.md)、[0041 MLflow 本地 publication store](0041-mlflow-publication-store.md)、[0043 MLflow 固定结果投影](0043-mlflow-result-projection.md)。设计见[C 固定发布合同](../superpowers/specs/2026-12-10-mlflow-result-publication-design.md)；C3 尚未实现。

## 解决的问题

C3 发送指标前需要固定“这个本地评测、这份payload、唯一一次LogBatch许可”。如果LogBatch部分写入后超时，不能把C2的本地记录当作服务端回滚，也不能因为一次调用失败就重发整批。

C2只提供本地store。它把不可变发送claim与确认receipt分开保存，并在每次读取时重新验证0039 source、0041 intent/run link和0043确定投影之间的绑定。它不会从本地confirmed状态推断远端对象仍存在。

## 核心概念

### 状态与调用结果

MlflowResultPublicationState是tagged union：

| 状态 | 含义 |
| --- | --- |
| missing | source与A绑定有效，但还没有C2 claim/receipt。 |
| outcome_unknown | 永久claim存在且没有receipt；C2不会再次授予首次发送许可。 |
| confirmed | claim与receipt都存在，且当前source/A绑定和重建后的C1投影仍匹配。 |

claim()只有在本调用赢得首次发布，随后重读仍为outcome_unknown，且claim与本次预期字段完全匹配时才返回first_claim。若记录已存在（包括confirmed）则返回existing，不重新授权。只有first_claim给未来C3提供一次性发送资格；C2本身不发送。confirm()要求claim已存在；成功后再调用返回相同confirmed状态，claim仍保留。

### 稳定操作身份与两份本地文件

operationId是版本化SHA-256：JSON.stringify(["personal-agent:mlflow-operation", 1, "result_log_batch", evaluationId])。它只由本地evaluationId与operation kind决定，不把payloadHash放进路径以另取发送许可。payload改变时，旧claim会因绑定不一致而失败，不会生成新的重试资格。

固定目录为agentDir/ml/evaluation/mlflow-result-publications/operations/。claim文件含完整0043 projection、evaluationId、intentHash、experimentId、remoteRunId和claimedAt。confirmed receipt单独记录operationId、evaluationId、intentHash、payloadHash和confirmedAt。receipt不取代claim，也不保存远端当前状态。

### 严格磁盘边界与首次发布

文件内容来自磁盘unknown信任边界。readStoredFile()检查目录链，以lstat要求目标是普通文件，限制每文件16 KiB，使用fatal UTF-8与JSON.parse。parseClaim()/parseReceipt()/parseProjection()/parsePayload()校验版本、kind、精确键、UUID/hash/ID/时间及固定的两指标、八参数、空tags配方。C2重建当前0043投影并逐字段比较claim，不能只比较payloadHash。

publishImmutable()创建本地临时文件，用open("wx")写入并关闭，再以hard-link发布目标文件，finally只清理自己成功打开的临时文件。两个实例竞争时，只有真正写入目标的一方获得first_claim；另一方遇到原生EEXIST后重新读取winner并返回existing。代码不覆盖已有记录、不承诺fsync、不自动重试。确认receipt使用同样的首次发布模式。

## 数据流

MlflowResultStore.read/claim/confirm(evaluationId)
→ 校验UUID
→ MlEvaluationRunStore.read()读取0039 winner
→ MlflowPublicationStore.readIntent()/readRun()只读0041绑定
→ 核对winner contentHash与intent、run linked状态
→ projectMlflowResult(record, remoteRunId)重建0043 payload
→ 读取并严格解析C2 claim/receipt
→ 返回missing / outcome_unknown / confirmed

claim()在missing时原子发布完整claim，随后重新读取当前状态。只有本调用赢得首次发布且读回claim与预期字段完全相同时才返回first_claim。confirm()先读当前状态并要求claim存在，发布独立receipt，再重新读取状态。读回失败时当前调用返回安全500；文件已发布不会回滚，新实例随后从磁盘恢复unknown或confirmed。

## 错误与故障边界

- 非法evaluationId返回400；缺少0039 source或A intent返回404；A run尚未linked或confirm时缺少claim返回409。
- 存储损坏、未知/额外wire字段、坏UTF-8/JSON、超限/非普通文件、来源或绑定冲突均映射为固定安全500，不降级成missing，也不回显路径、原JSON或系统异常。
- A.readIntent/readRun的409表示既有绑定和当前0039 source冲突，C2将它转换为安全500，而不是把它当作需重新关联的用户冲突。
- claim发布后读回触发一次真实lstat EIO witness时，当前调用为500；新实例读到outcome_unknown，重复claim返回existing。
- receipt发布后读回触发一次真实lstat EIO witness时，当前confirm为500；新实例仍读到confirmed，claim仍为existing。这是本地文件恢复事实，不是远端存在证明。
- 两个source替换用例分别覆盖无C2 claim和已有C2 claim：测试用另一个有效0039 winner替换同一evaluationId的本地记录，先由真实A.readIntent产生409 witness，再确认C2安全返回500。

## 设计取舍

- C2不调用A的createIntent/claim/link，也不新建远端对象；只读取A的既有intent/run link。C2不调用Tracking client，不做HTTP，不拥有LogBatch。
- claim永久记录已领取的一次性发送资格；任何已有claim都不会重授，即使原调用尚未尝试LogBatch。outcome_unknown只表示本地没有receipt，不能说明POST已经发生或未发生。receipt表示本地调用层调用了confirm并写入记录；C2不验证调用方是否完成远端读回，receipt不能证明远端对象或history仍存在。
- claim保存完整projection，便于恢复时精确核对；receipt只保存与claim/投影关联所需的本地标量。
- 16 KiB上限、严格精确键和逐字段比较限制磁盘解析成本，也避免把损坏/冲突伪装成首次写入。
- EEXIST必须来自真实文件系统link竞争；post-link EIO测试须先证明文件已发布再注入读回失败，不能用发布前异常冒充持久化故障。
- QUALITY最终要求只删除test中已被assert.ok/assert.equal类型收窄后的冗余guard；生产源码未改，没有产品行为RED。

## 真实源码与关键符号

| 文件 | 关键符号与职责 |
| --- | --- |
| [mlflow-result-store.ts](../../packages/personal-web/src/ml/evaluation/mlflow-result-store.ts) | MlflowResultStore.read()/claim()/confirm()；readCurrent()统一读取并核对source、A binding、C1 projection、claim与receipt；operationIdForEvaluation()生成固定身份；publishImmutable()执行open(wx)+hard-link；readStoredFile()、parseClaim()/parseReceipt()/parseProjection()/parsePayload()检查unknown磁盘边界；sameClaim()/sameProjection()/samePayload()逐字段比较。 |
| [mlflow-result-store.test.ts](../../packages/personal-web/test/mlflow-result-store.test.ts) | 15个Node顶层测试；真实0039/A fixture、19个claim-wire与8个receipt-wire循环、native EEXIST两实例竞争、source替换、claim/receipt发布后EIO读回witness、16 KiB与目录/文件异常。 |
| [mlflow-publication-store.ts](../../packages/personal-web/src/ml/evaluation/mlflow-publication-store.ts) | MlflowPublicationStore.readIntent()/readRun()读取0041已保存绑定；C2不调用其create/claim/link写方法。 |
| [mlflow-result-projection.ts](../../packages/personal-web/src/ml/evaluation/mlflow-result-projection.ts) | MlflowResultProjection与projectMlflowResult()构造C2保存并重算核对的两指标/八参数payload。 |
| [run-store.ts](../../packages/personal-web/src/ml/evaluation/run-store.ts) | MlEvaluationRunStore.read()提供0039已验证winner与contentHash；C2每次都检查source仍绑定。 |
| [验证 README](../validation/2026-12-10-mlflow-result-store/README.md) | 冻结前baseline和post-QUALITY最终验证分目录归档，保留原始TEMP路径、退出码来源和每份文件长度/SHA。 |

## 验证与归属

- 最终生产源码SHA-256：839892E29490CEB5211637865073354272D9EF4535819C0ABB569360C52FDC84（19,741 bytes）；test-only清理前后源码未变。
- 最终测试SHA-256：E0F04EFC4AC036BB63C062A40C9DFF0D4DC341E8D1EC7CC2ED83498ED821E7B5（31,068 bytes）。清理前测试SHA 88E1EC8C7148DB3BE09E64A178638EB427EE792C8FED8E7B57CA18952893611E（31,240 bytes）保留在baseline归档，不覆盖。
- 作者在packages/personal-web执行node --test test/mlflow-result-store.test.ts，15/15 EXIT0；作者在仓库根目录执行npm run check，session34512 EXIT0，2913 files/39s/No fixes，只有既有npm配置warnings。
- 原contract_audit的SOURCE SPEC与独立QUALITY均对最终双SHA最终PASS，无剩余发现。root全文读取当前源码、测试、baseline/post-QUALITY原始stdout/stderr/meta/exit并核SHA，并独立逐字节核对44份归档副本；没有亲自运行测试/check。
- 原始日志、作者捕获的数值exit、own TEMP来源及全部raw SHA见[验证 README](../validation/2026-12-10-mlflow-result-store/README.md)。baseline 15/15/check39833与post-QUALITY 15/15/check34512分别归档。

## 常见失败模式

- 把15个顶层测试加上19/8个mutation loop子案例说成42个测试；Node实际报告的是15个顶层测试。
- 把C2 confirmed或本地receipt称为远端当前存在、真实MLflow完整读回或外部身份认证；C2本身不发请求也不验证调用方做过什么。
- 只比较payloadHash，忽略claim中的实际projection、顺序、run ID、source contentHash或A intent/run绑定；摘要不能代替结构校验。
- receipt没有claim时返回missing；本合同要求按坏持久状态映射安全500。
- 遇到EEXIST就直接假定自己的数据已写成功，或在先读missing后让每个并发调用都返回first_claim；必须读回唯一winner并比较绑定。
- 把发布后lstat的EIO说成写入失败或文件不存在；native witness确认文件已存在，读回失败不会回滚hard-link。
- 把最初ERR_MODULE_NOT_FOUND或red-expanded中尚未实现的claim()/confirm()失败说成最终产品bug；它们是实现前TDD RED。
- 把首次npm run check的fixture UUID模板类型问题说成生产失败；显式string标注后完整check通过。
- 把QUALITY的测试断言清理写成生产行为修复；生产源码SHA未变。

## 可学习点与可选练习

可以顺着readCurrent()追一遍：为什么先读取并核对0039/A，再解析C2 claim/receipt；如果只看到文件存在就返回confirmed，会漏掉哪些身份变化。

可选练习，仅供学习，不是后续开发前置：

1. 画出两个store实例竞争一次claim的时序，标出两个调用到达link、内核EEXIST、winner readback和first_claim/existing的分界。
2. 列出claim和receipt各自字段，并解释为什么确认记录不能替代永久claim。
3. 修改本地测试fixture中的payloadHash或source contentHash，追踪错误如何从A/C1绑定检查映射成安全500。
4. 说明本地receipt能证明哪些本地事实，不能证明哪些远端事实。

## 未实现与未验范围

C2只提供本地read/claim/confirm store。C3的LogBatch唯一发送、MLflow run/history网络核对、取消与关闭drain尚未实现；per-class指标、inputs/工件、run终态、总容量/有界历史、产品HTTP/Web、跨run比较、真实MLflow请求/部署与完整E2均未验收。C2完成不代表指标已发送或远端provenance已认证。
