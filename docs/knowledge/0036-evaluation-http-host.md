# 0036：E1 同源 HTTP 路由与宿主接入

记录日期：2026-12-07。**状态：完成（E1 HTTP/host source 模块；浏览器面板、真实平台流程和完整 E1 未完成）**。本片把0035的source-only `EvaluationIntegration` 接到个人 Web 宿主，通过同源 HTTP 提供评测路由，并让关闭宿主时等待该 integration 收敛。

后续接入（2026-12-07）：[0037](0037-evaluation-browser-panel.md)已完成浏览器controller；[0038](0038-evaluation-workbench-ui.md)已完成共享页面挂载、新dist及隔离Chrome合成fixture验收，CSS收口后check83910/build与窄SPEC/QUALITY通过。本卡“未build/未挂面板”等描述仅限本片初验时点，不代表当前缺少界面；本卡三个源码/测试SHA未变。真实产品服务未被本次启停，合成fixture没有验证真实HTTP→平台业务端到端。

前置知识：[0009 Web 工作台](0009-web-workbench.md)、[0018 固定 Opik 快照](0018-opik-evaluation-snapshot.md)、[0026 评测 controller 生命周期](0026-evaluation-controller-lifecycle.md)、[0033 持久启动请求身份](0033-evaluation-run-request-identity.md)、[0034 发布确认](0034-evaluation-publication-consent.md)、[0035 integration facade 与安全 DTO](0035-evaluation-integration-facade.md)。实施计划：[E1 同源 HTTP 与宿主接入](../superpowers/plans/2026-12-07-evaluation-http-host.md)。

## 解决的问题

0035已有安全、类型化的评测 facade，但尚无实际 HTTP 路由。直接在 `server.ts` 另起一套解析器，会绕过现有 loopback Host、Origin、Sec-Fetch-Site、路径和关闭检查；将 facade 对象直接序列化，则可能泄漏 snapshot 原始数据、内部 lease 路径或错误文本。

例如，一个有效的 `POST /api/evaluations/runs` 应先经过宿主的本机来源限制、JSON/UTF-8解析和64 KiB限制，再验证仅含 `snapshotId` 与 `clientRequestId`，最后按原值调用 `EvaluationIntegration.start()`。未知底层错误若包含 `C:\...\runs\...`，响应只返回固定的500文本，不能把路径和stack送到客户端。

本片增加单独的E1 HTTP dispatcher，并让 `startServer()` 只在原有安全网关之后调用它。DTO由0035 facade显式构造，HTTP层不重新投影或展开内部记录。

## 核心概念与数据流

### typed port 与信任边界

`EvaluationHttpPort` 从 `EvaluationIntegration` 的公开方法中选取HTTP需要的能力。`dispatchEvaluationHttp()`只接收结构化请求与该port，路由解析完成后才调用port。外部HTTP路径、query、JSON body均是信任边界；port的返回值是已类型化的facade结果，不再重复遍历做形状检查。

未提供integration时，`GET /api/evaluations/status`返回`{ kind: "disabled" }`；其余已知业务路由返回503。未知路径仍为404。没有本地执行的fallback。

### 请求处理顺序

```text
Node request
  → 原有 Host / Origin / Sec-Fetch-Site 检查
  → 原有 path 解码、dot-segment 检查、closing 检查
  → E1 原始 request target 与 raw query 编码检查
  → POST Content-Type、严格 UTF-8/JSON object 与 body size 检查
  → 固定路由、方法、query keys、body keys 和 ID 值域验证
  → typed EvaluationHttpPort 调用
  → 直接返回 facade DTO；typed 错误映射安全状态，unknown 错误固定500
```

原始query先用`decodeURIComponent(rawQuery.replace(/\+/g, " "))`检查编码有效性，之后才交给`URLSearchParams`解析。解码后的query不再作为分割输入。这样可拒绝孤立`%`、`%GG`、无效或截断UTF-8以及原始`#`，同时保留URLSearchParams的键解析语义。重复键、额外键和POST query均拒绝。

宿主沿用原body reader：普通E1 POST最多64 KiB；仅手工task-set创建最多8 MiB。reader严格拒绝非法UTF-8、非JSON对象和不匹配的Content-Type。传输或body边界错误可先返回400/413/415；404/405针对已经通过适用传输/body边界的请求。

### 路由与错误边界

支持固定的status、catalog、versions、preflight、task-set create/preview/publish/reconcile、run list/detail/start/cancel/resume/finalize及single/pair compare路由。成功响应均为200和facade直接DTO。start请求不会在HTTP层生成新的身份；请求中的`clientRequestId`原样传递给facade。

路由与语义ID解析失败返回安全的400/404/405；`EvaluationIntegrationError`保留其typed安全状态及消息；task-set parser只在该解析点被catch并转为固定400。其他异常统一返回`{ error: "Evaluation operation failed" }`，不回显错误message、路径或stack。客户端断开不会隐式取消已接受的run；取消使用显式路由，宿主关闭时由settle处理。

### 宿主启动与关闭

`main()`以`createPiSdkEvaluationRunner()`创建固定的本机faux runner，再创建`EvaluationIntegration`并交给`startServer()`。close同步设置closing标记，然后调用所有清理动作，使用`Promise.allSettled`等待HTTP server、platform、ML、evaluation及聊天service；某个清理动作同步抛错也不会阻止其他清理动作启动。宿主启动失败的catch路径同样settle已经创建的资源。

## 设计取舍

- **必须复用原宿主网关。** 新路由只能在Host/Origin/Sec-Fetch-Site、path与closing检查之后分派；否则loopback服务会意外接受跨站或错误Host请求。
- **必须先验证原始query编码。** `URLSearchParams`适合解析键值，但单独使用会把部分坏编码转成替代字符，无法表达严格的原始UTF-8边界。
- **必须限定输入与响应字段。** allowlist route/schema防止加入未批准的URL、provider、tool参数；DTO来自0035白名单，不以整对象spread扩展。
- **必须区分typed错误和unknown错误。** typed facade错误的状态稳定且已安全；任意底层`Error.message`可能包含文件路径，不能按文本猜业务状态或直接返回。
- **必须同时等待所有关闭动作。** 关闭有多个独立资源；使用`Promise.allSettled`并同步发起每项清理，避免一个同步throw跳过聊天service或评测integration。
- **保留现有body reader和大小策略。** 不为新路由增加前置预分类器；畸形body可先得到传输层错误，避免额外解析和规则分叉。
- **本片仅接HTTP。** 浏览器面板挂载、静态资源、真实Opik写入、provider配置和E1全流程端到端验证属于后续工作。

## 真实源码路径与关键符号

- [evaluation-http.ts](../../packages/personal-web/src/evaluation-http.ts)：`EvaluationHttpPort`、`EvaluationHttpRequest`、`EvaluationHttpResponse`、`EvaluationRoute`、`EvaluationHttpError`、`dispatchEvaluationHttp()`；其内`resolveRoute()`、`methodAllowed()`、`collectQuery()`、`assertQueryKeys()`、`requireBodyKeys()`、`parseTaskSet()`、`requireOpikId()`、`requireHashId()`、`requireClientRequestId()`和`requireRunId()`实施封闭路由和边界解析。
- [server.ts](../../packages/personal-web/src/server.ts)：`ServerOptions.evaluation`、`startServer()`内的E1 `handle()`分支、`readBody()`、`invokeCleanup()`与`main()`。E1分支负责rawQuery检查、body limits、unknown错误固定500和await后的closing检查；`main()`创建固定faux runner；close与启动失败路径等待integration及既有资源。
- [evaluation-http.test.ts](../../packages/personal-web/test/evaluation-http.test.ts)：8个Node测试，包含真实随机loopback `startServer()`、类型完整的faux port、真实disabled facade与本机faux聊天service、收敛gate和自有`mkdtemp`目录。
- [integration.ts](../../packages/personal-web/src/evaluation/integration.ts)：既有0035 `EvaluationIntegration`、`EvaluationIntegrationError`及被HTTP port委托的方法。本片没有修改facade或DTO。
- [api-types.ts](../../packages/personal-web/src/evaluation/api-types.ts)：既有安全DTO和请求类型，本片通过facade直接返回，不另造wire DTO。

## 验证记录与证据来源

这是实现和审查留下的证据；编写本卡时没有重跑测试或完整检查。

- TDD从新测试import缺失模块的`ERR_MODULE_NOT_FOUND`开始。实现期间，未知run action误映射成400而不是404；专门测试将其固定为unknown route 404。关闭路径的同步throw回归曾显示聊天`dispose`未执行（`false !== true`）；修复后，`invokeCleanup()`同步调用并捕获同步throw，所有资源清理仍会被启动和等待。曾尝试用`Promise.resolve().then(...)`推迟清理后，现有server回归揭示重入close时序变化；最终保留同步启动的清理顺序。
- A作者定向命令：`node --test --test-timeout=30000 packages/personal-web/test/evaluation-http.test.ts` 8/8；`node --test --test-timeout=30000 packages/personal-web/test/server.test.ts` 3/3；`node --test --test-timeout=30000 packages/personal-web/test/ml-http.test.ts` 8/8。三目标scoped Biome通过，检查3个文件、无自动修复。root之后独立组合A8、B16、旧server3和ML HTTP8，共35/35。
- A独立SOURCE SPEC最终PASS；独立QUALITY最终PASS，无阻断。三文件最终SHA：

| 文件 | SHA-256 |
| --- | --- |
| `packages/personal-web/src/evaluation-http.ts` | `765E07303B1C37C0E69596CB508A6947EB48E4E72498D5F1FB33BE73733E245C` |
| `packages/personal-web/src/server.ts` | `4A75F7394DE59DE71A37D0CD8F247C931066BEA55D4C548BD70FB40C3A6161F3` |
| `packages/personal-web/test/evaluation-http.test.ts` | `B1FFA28B9521D4317B97E6B471A9CFC9414D1B9670F15EBF93E040FCAB007543` |

- root首次完整check session32886因B的四处类型错误EXIT1，Biome 2899文件/36秒/No fixes，TypeScript未通过。B类型修正后，B作者在唯一窗口执行完整`npm run check` session49195 EXIT0：2899文件/36秒/No fixes，完整链通过，仅既有npm配置warning。此check覆盖本卡三个冻结SHA，但B随后行为修复尚未发生，因此不是当前B源码的检查证据；B修复需要自己的定向验证和新的完整check。

这些测试没有启动产品`main()`，没有读取真实profile、环境密钥或用户配置，没有访问真实Opik/Label Studio/模型，也没有执行真实provider调用。真实loopback仅绑定自有随机本机端口，评测行为使用typed faux port或本机faux provider。未build、未挂载浏览器面板、未做浏览器端到端或主机断电/进程崩溃验证。

## 常见失败模式

- 只在`URLSearchParams`解析后验证query：原始坏百分号/UTF-8可能已被替换，测试没有覆盖真实request target。
- 在Host/Origin/path检查之前直接调用dispatcher：新API可能绕过宿主的loopback和来源边界。
- 让任意unknown `Error.message`进入响应：文件路径、凭证相关描述或stack可能泄漏。
- 用字符串内容猜typed业务错误：磁盘错误文本不是稳定状态类型，且可能包含本机路径。
- 检查task-set解析和创建操作时共用一个catch：schema错误应是固定400，磁盘失败则必须走unknown 500。
- 只关闭HTTP socket，遗漏已接受的evaluation operation；或者一个`settle()`同步throw就跳过其他资源清理。
- 用Promise microtask延后清理调用，改变已有close重入顺序。同步调用每个清理入口，单独捕获同步throw，再统一等待结果。
- 把faux loopback成功说成真实Opik或浏览器UI可用；这只是HTTP边界、委托和资源生命周期验证。

## 可学习点与可选练习

可沿`server.ts`的`handle()` → `dispatchEvaluationHttp()` → `EvaluationHttpPort`追一条`POST /runs`请求，分别标出外部输入验证、共享网关、语义ID检查、facade委托和安全响应。再沿`main()` → `EvaluationIntegration.create()` → `startServer()`及close路径，追踪固定runner如何进入宿主，以及同步异常时如何等待剩余清理。

可选练习（未执行、不是后续实现的前置条件）：

1. 将一次畸形query请求画成时序图，标出rawQuery检查与`URLSearchParams`解析位置，并解释为什么`%FF`不能只在解码后的键值层测试。
2. 给一个typed `EvaluationIntegrationError`和一个包含临时目录路径的普通`Error`各写出预期响应，说明何者可传安全状态、何者必须固定500。
3. 为close的五个资源列出“同步throw / reject / resolve”组合，说明`invokeCleanup()`与`Promise.allSettled()`各解决哪一段问题。
4. 阅读`evaluation-http.test.ts`的实际路由表，逐项指出哪些失败应在port调用前拦截，哪些状态必须由facade决定。

这张卡用于工程交接，不要求先完成练习，也不声称真实平台或完整E1已经可用。
