# 0040：MLflow Tracking 窄客户端

完成日期：2026-12-07

**状态：完成（MLflow Tracking source-only客户端子模块；完整E2未完成）。** 独立SOURCE SPEC与QUALITY最终PASS，无阻断；Sol已全文核验本卡。最初关于JS `$`锚点的P2判断已正式撤回：五个regex均无`m`，`$`匹配整个输入末尾，不存在该末尾换行缺陷。作者新增两个边界用例后23/23 EXIT0；完整check33000 EXIT0。production source未改。source SHA为`CE88379C9F241E3216A7514C9489C18CF5BA83A67EE28404406B84E7CB545217`，final test SHA为`DF75DF31654B572C1ADC3D2A3F6A137E96EDF1C906FC8C27D5A3C95CF71CBDC3`。本卡由Luna max文档作者交接，Sol已登记INDEX并同步UPSTREAM、ROADMAP、研究头与计划。

前置：[0039 本地评测运行持久化](0039-ml-evaluation-persistence.md)、[0033 E1持久请求身份](0033-evaluation-run-request-identity.md)、TypeScript `fetch`/Promise、`AbortSignal`、JSON 与 UTF-8。合同见[设计](../superpowers/specs/2026-12-07-mlflow-tracking-client-design.md)，实施边界见[计划](../superpowers/plans/2026-12-07-mlflow-tracking-client.md)。

## 解决的问题

本地模块已有稳定评测 UUID，但它不是 MLflow 的远端 run ID。若创建 run 的 HTTP 响应丢失，服务端可能已经创建；客户端不能把本地 UUID 当远端 ID，也不能因普通超时自动再发一次。后续恢复编排需要用创建请求附带的稳定 identity tag 查找远端 run。本片只实现固定 Tracking 协议的安全传输和 DTO，不实现这层持久化 claim 或恢复编排。

例如 `createRun()` 已把请求发给服务端后连接断开，返回错误的 `writeEffect` 是 `unknown`：远端可能写入，也可能没写入。调用方不能把它解释成失败未写或自动重试。成功返回也只代表收到并核对了协议响应，不代表持久 claim 已确认。

## 核心概念与数据流

### 本地身份和远端身份

- 调用者提供规范小写 UUIDv4 `evaluationId`；客户端把它作为 `personal_agent_eval_id` tag 注入 `createRun` 请求，调用者不能覆盖该保留 tag。
- MLflow 的 `runId` 是远端生成的 opaque ID。客户端按项目便携子集限制实验 ID 最多64字符、run ID最多128字符，不将任一 ID 转成数字。
- `createRun` 请求不发送 `run_id`。以后编排可用单 experiment、identity tag 的 SearchRuns 页面恢复，但本片只返回一页，不证明结果唯一或完整。

### 单次请求

```text
调用方
  → 以loopback origin与parent AbortSignal构造MlflowTrackingClient
  → 方法先验证输入并投影固定字段
  → 固定路径/查询或JSON body，单次原生fetch
  → 要求HTTP 200，限量读取body并严格解码JSON为unknown
  → 白名单解析为DTO、核对响应身份
  → DTO/void ack，或MlflowTrackingError
```

构造器只接受字面量 `http://127.0.0.1[:port]` 或 `http://localhost[:port]`，可有一个末尾斜线；检查原始文本后再规范化 URL，拒绝路径、认证信息、query、fragment、反斜线、空白、非HTTP和非法端口。客户端不读取配置或凭证，不发送 Authorization/cookie；fetch 固定 `redirect: "manual"` 与 `credentials: "omit"`。

请求超时固定5秒，覆盖响应头和完整成功 body 读取，并与必需的 parent signal 组合。成功 body 按真实 stream chunk 计数，上限4 MiB；错误 body最多64 KiB且只提取受限 `error_code`，解析失败仍保留已知HTTP状态。HTTP成功状态仅接受200。请求 body 默认最多64 KiB，LogBatch最多1,000,000 UTF-8字节。

### 九个方法

| 方法 | 用途 |
| --- | --- |
| `getExperimentByName` | 按原名读取；404保留为typed HTTP错误，不自动转为null或触发创建 |
| `createExperiment` | 创建并返回远端ID；ack不等于恢复确认 |
| `getExperiment` | 按远端experiment ID读取 |
| `createRun` | 创建run并附加唯一稳定identity tag |
| `getRun` | 按远端run ID读取 |
| `searchRunsPage` | 单experiment和UUID tag过滤，只读一页，`max_results=100` |
| `logBatch` | 写入metrics/params/tags；仅精确空JSON对象 `{}` 是合法ack |
| `getMetricHistoryPage` | 读取一个metric的一页历史，`max_results=100` |
| `updateRun` | 更新终态和正安全整数`endTime`，核对返回ID/status |

所有方法最多调用一次 fetch；没有自动重试。search/history 返回的 page token 原样保留，由未来编排决定如何续页。history中的重复metric tuple 是追加事实，不能去重；response中的单个run data数组则拒绝重复key以避免歧义。

### 错误与写入效果

`MlflowTrackingError.failure.kind`区分 `invalid_input`、`aborted`、`timeout`、`unavailable`、`invalid_response`、`response_limit` 和带状态码的 `http`。message固定，不回显请求URL、远端message或body；HTTP错误只可附合法 `error_code`。

`writeEffect`刻画当前请求可能产生的副作用：输入验证失败或发送前已取消为`none`；GET及只读SearchRuns即使失败也为`none`；mutation一旦调用fetch，之后包括HTTP错误、超时、取消和坏响应在内的失败均为`unknown`。它不代表事务状态或远端恢复结果。

## 输入与wire边界

- experiment name是合法Unicode scalar文本，1–500个scalar；按Python `str.strip()`空白集合拒绝纯空白，但其他名称原文发送和核对、不trim。集合包含NEL和U+001C..U+0020；U+FEFF不在集合内。
- runName最多250 UTF-8字节；写入 key使用项目便携字符集，value最多250 UTF-8字节。LogBatch最多1000 metrics、100 params、100 tags、三者合计不超过1000且至少有一项。metrics、params、tags各自数组内key唯一；不同类别之间可有相同key。
- `createRun`的UUID必须是小写UUIDv4。起始时间、metric时间戳和step允许0；终态 `updateRun.endTime` 必须为正安全整数。
- `logBatch`、experiment tags/params 和所有请求对象均逐字段构造，不透传typed对象上额外属性。
- 成功JSON从`unknown`边界解析，只投影合同字段。缺省repeated数组按proto空数组；显式null拒绝。run缺省`end_time`或值0投影为null，不填当前时间；metric缺省step为0。响应历史保留重复tuple。
- SearchRuns和metric history最多各返回一页100项。存在next token即表示仍可能有后续页；单页结果不能证明全量匹配或唯一性。

## 设计取舍

- 使用原生fetch和固定path/query/DTO，避免新SDK依赖、通用传输选项和凭证读取；协议依据固定MLflow v3.18.0源代码及冻结设计，不以最新在线文档猜测字段。
- 将传输与本地store分开。客户端负责HTTP、schema投影和本请求writeEffect；永久claim、恢复、重试决定和终态协调留给后续编排。
- 使用稳定UUID tag作为未来恢复搜索键，但不把tag本身、create ack或LogBatch ack说成已持久确认。
- 只做单页读取，明确将全量分页、重复token/跨页ID处理留给后续编排，避免客户端暗中扩大请求数或隐藏结果。

## 真实源码与关键符号

| 文件 | 符号与职责 |
| --- | --- |
| [mlflow-tracking-client.ts](../../packages/personal-web/src/ml/evaluation/mlflow-tracking-client.ts) | `MlflowTrackingClient`及九个公开方法；`requestJson()`固定请求、取消、超时和单次fetch；`MlflowTrackingError`/`MlflowTrackingFailure`及`writeEffect`；`parseExperiment()`、`parseRun()`、`parseRunInfo()`、`parseRunPage()`、`parseMetricPage()`从unknown投影；`readSuccessBody()`/`readErrorCode()`限量读取；`isExperimentName()`实现Python空白规则 |
| [mlflow-tracking-client.test.ts](../../packages/personal-web/test/mlflow-tracking-client.test.ts) | 当前23项定向case，含两个新增regex末尾边界；`startFauxServer()`只监听随机loopback端口，`observeFetchBody()`保留原生fetch并观察response/首chunk，`assertFailure()`核对错误union和副作用标签 |
| [冻结设计](../superpowers/specs/2026-12-07-mlflow-tracking-client-design.md) | DTO/wire契约、输入和响应边界、错误与副作用语义、固定上游来源 |
| [实施计划](../superpowers/plans/2026-12-07-mlflow-tracking-client.md) | TDD顺序、定向验证矩阵、作者检查及后续SOURCE SPEC→QUALITY交接 |

## 已执行验证与来源

- 最初有效RED由缺失整个模块导致：`getExperimentByName`测试报`ERR_MODULE_NOT_FOUND`。模块出现后，加入`createExperiment`用例又得到该方法缺失的RED；修前组合21/21 EXIT0。作者新增两个regex末尾边界用例后回报23/23 GREEN；Sol独立执行同一23项也为EXIT0。测试stdout未归档，结果来自作者与Sol执行记录。
- 唯一作者在21项修前基线上运行完整`npm run check`并报告EXIT0。直接捕获的[修前原始stdout](../validation/2026-12-07-mlflow-tracking-client/npm-run-check.stdout.txt)记录2905 files/37s、Fixed 1 file（仅本片test格式），其余完整检查链通过；固定的npm配置warning仍出现。该日志仅代表21项基线。
- 最终作者check33000 EXIT0（2905 files/38s、Fixed 1 file，仅本片test格式），raw stdout为[新归档日志](../validation/2026-12-07-mlflow-tracking-client/npm-run-check-33000.stdout.txt)，与旧21项日志分开保存。作者全文复读格式化后的新test并复跑23项EXIT0。Sol独立23/23发生在最终Biome格式化之前；root核对最终双SHA和完整raw check，没有声称自己执行了最终SHA对应的23项。
- 原SOURCE SPEC已正式撤回P2并对最终双SHA和新增两用例窄复核PASS：MDN与运行结果确认五个regex不带`m`时JavaScript `$`匹配整个输入末尾。Sol先独立运行新增边界用例23/23 EXIT0；作者最终test也23/23 EXIT0。没有生产源码修复或已复现产品失败。独立QUALITY最终PASS、无阻断；Sol已登记INDEX并同步来源/路线图/计划。
- 独立QUALITY最终PASS、无阻断，双SHA匹配。非阻断覆盖说明：64 KiB+1错误响应测试使用`response.end()`，证明已知HTTP status可保留，但没有证明错误流仍开放时会提前cancel/close。实现的`readErrorCode()`按字节限额并调用取消逻辑已被审查；“开放错误流提前释放”仍属可选后续测试覆盖，不记为本轮实测。

## 常见失败模式

- 将本地evaluation UUID直接当作MLflow run ID，或在响应丢失后自动重发mutation：前者混淆两种身份，后者可能重复写入。应把`unknown`保留给恢复编排处理。
- 脱离正则实际flags判断`$`语义：本模块的五个模式没有`m`，`$`匹配输入末尾；对跨语言的静态结论应核规范并用边界用例确认，不能仅凭直觉改生产代码。
- 把HTTP 4xx、body解析失败或timeout等同于“服务端肯定未写”：mutation调用fetch后都只能标`unknown`。
- 把200 ack称为永久claim确认：本客户端没有durable claim，也不负责核远端写入后的完整恢复状态。
- 将get-by-name的404自动当成可安全创建，或从CreateExperiment冲突错误推出存在目标experiment：错误仍需由调用层按固定流程核实。
- 只取SearchRuns/metric history第一页就断言唯一或完整，或自动翻页造成意料之外请求数。
- 对experiment name直接trim或只用JS `trim()`：会改变用户输入，且与Python空白集合不完全一致；合同仅拒绝纯Python空白名，其余原样保留。
- 对history metric去重：history是追加记录；即使key/value/timestamp/step完全相同也必须保留重复项。
- 读取/传播原始JSON错误文本、artifact URI、user、inputs/outputs等未开放字段：会越过白名单DTO和固定安全错误边界。

## 最终冻结SHA-256与修前基线

| 文件（相对`packages/personal-web`） | SHA-256 | 版本 |
| --- | --- | --- |
| `src/ml/evaluation/mlflow-tracking-client.ts` | `CE88379C9F241E3216A7514C9489C18CF5BA83A67EE28404406B84E7CB545217` | 最终作者冻结；production source未改 |
| `test/mlflow-tracking-client.test.ts` | `DF75DF31654B572C1ADC3D2A3F6A137E96EDF1C906FC8C27D5A3C95CF71CBDC3` | 最终作者冻结，23项 |
| `test/mlflow-tracking-client.test.ts` | `B712707928CDDB328FAC7DB4D26CADFDCAB89B95EEA064E07EBD766E4B4D804E` | 两个末尾边界case之前，21项基线 |

## 可学习点与可选练习

可从`getExperimentByName()`追到`requestJson()`、`readSuccessBody()`和`parseExperiment()`，观察“typed参数→固定wire→unknown解析→DTO投影”的边界。再比较 `getRun()`、`searchRunsPage()`、`createRun()`的`writeEffect`，理解本次请求能否被重试不等同于本地运行是否成功。

可选练习，仅作后续学习参考，不是模块验收或开发前置：

1. 画出`createRun`请求已到达服务端、响应丢失的时序，标明客户端能证明什么、不能证明什么。
2. 用一个超时错误说明为什么mutation返回`unknown`，而同样超时的GET仍是`none`。
3. 对比空页带next token与重复history tuple，说明单页读取和追加事实的语义。
4. 列出一次调用从原始name到query参数、再从unknown响应到白名单DTO所经过的验证边界。

## 未实现与未验范围

本片是独立source客户端，没有把它接入产品main或HTTP/Web页面，也没有实现durable claim、远端run恢复、跨页完整性、inputs/工件上传、容量限制或有界历史。没有运行真实MLflow部署、真实请求或远端写入；没有做训练/GPU或真实模型调用。产品HTTP/UI和完整E2仍未完成。修前本地基线及最终本地loopback测试/check不能证明真实平台语义、远端数据持久性、主机重启或断电恢复。下一项是先制定durable claim/恢复正式合同；此卡完成不代表完整E2。
