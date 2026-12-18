# 0046：本地 ML 评测 HTTP 与宿主接入

完成日期：2026-12-10

**状态：完成（Task A HTTP/host 模块）。** 两个本地接口复用已验收的 `MlEvaluationService` 与同一 `agentDir`；作者最终定向测试5/5，独立 SOURCE SPEC 与 QUALITY 对最终源码/test 双 PASS，原B作者执行统一 `npm run check` EXIT0。后续同批 build 已 EXIT0，当前新版浏览器闭环仍待验，不能据此称完整 Web 或 E2 完成。

前置：[0039 本地评测运行持久化](0039-ml-evaluation-persistence.md)、[0036 同源 HTTP 与宿主接入](0036-evaluation-http-host.md)、[0016 ML 工作台与本地 HTTP 边界](0016-ml-workbench-http.md)。本模块没有使用 MLflow 网络能力，也不依赖0044。

## 解决的问题

已有 `MlEvaluationService` 能用固定本地数据集和标注版本计算指标，并将结果写入持久运行存储；但浏览器还没有 HTTP 调用入口。现在 loopback host 对外提供创建与按 ID 读取两条严格路由，仍由原 service 承担校验、计算和持久化。

一次新建的短流程是：浏览器 POST `{runId, predictionJson}` → host 校验同源、JSON、UTF-8 和 wire 大小 → dispatcher 校验精确字段及 UUIDv4 → service 对解码后的预测 JSON 执行 1 MiB 限制、解析、固定来源读取、指标计算和持久化 → 返回白名单运行记录。已有记录的重试返回相同输入对应的结果，不同输入返回 `409`，不再读取来源或计算；首次并发请求仍可能各自计算后竞争持久化 winner，不承诺只计算一次。刷新后 GET 同一个 UUID 从本地 store 读取记录，不重跑计算，也不访问数据源。

## 固定接口与边界

| 请求 | 合同 | 成功与错误 |
| --- | --- | --- |
| `POST /api/ml/evaluations/runs` | JSON 精确包含 `runId`（UUIDv4）与 `predictionJson`（字符串） | `200` 返回现有运行记录；相同 ID/字节重试读回原结果；同 ID 不同输入为 `409` |
| `GET /api/ml/evaluations/runs/:runId` | UUIDv4；无 query 与 body | `200` 返回记录；缺失 `404`，非法 ID 为 `400` |

dispatcher 只暴露 `Pick<MlEvaluationService, "evaluate" | "get">`。它拒绝多余/缺失字段、任何 query、GET body、错误 method、非法 UUID 和未知路径；空 query（包括裸 `?` 经 `URLSearchParams` 解析后的空集合）按既有 sibling 语义接受。错误只返回固定安全文本，未知异常映射为 `500 ML evaluation operation failed`，不回显路径或 cause。无本地 evaluation service 时返回固定 `503`。

HTTP 与解码后的输入各有一层上限：该 POST 路由在 host 层允许最多 7 MiB 的 JSON wire body，以容纳 JSON 转义；`MlEvaluationService` 仍把解码后的 `predictionJson` 限制在 1 MiB。测试把恰好 7 MiB 的 wire body 送到 service 并由第二层拒绝，超过 7 MiB 则由 host 拒绝。7 MiB 限制仅应用于新路由；普通 ML POST 仍使用原 64 KiB 限制，数据集创建仍保留自己的 8 MiB 限制。

`MlEvaluationService` 将 prediction JSON 的 SHA 与 run ID 一起用于稳定重试。新请求先解析预测、读固定 dataset 和 annotation version、计算指标，再由 `MlEvaluationRunStore` 原子创建或读回 winner。记录含 `provenance.kind: "unknown"`；本地读取不证明人工标注或远端来源已认证。响应没有磁盘路径或原始预测文件，不过结果行仍包含 sample ID、gold/predicted label 与正确性。

host 关闭时先调用 `MlEvaluationService.settle()` 等待已接收评测完成，再调用其所依赖的 `MlIntegration.settle()`。并行清理从启动时就被 promise observer 观察；即使另一项清理失败，也等评测 drain 和 ML 来源清理完成后再报告首个失败。新 service 操作在 `settle()` 后返回 `503`。

## 数据流

```text
同源浏览器
  → startServer.handle：loopback Host / Origin / path 检查
  → POST: application/json + strict UTF-8 + 7 MiB wire cap
  → dispatchMlEvaluationHttp：精确路由、query、UUID 和 DTO 检查
  → MlEvaluationService.evaluate：预测解析与 1 MiB decoded cap
  → MlEvaluationRunStore.read：相同 ID/输入返回原记录，不同输入 409
  → 仅新 ID 继续读固定 dataset / annotationVersion
  → evaluateMlPredictions + MlEvaluationRunStore 持久化
  → 白名单 record

刷新或重连
  → GET /runs/:runId
  → dispatchMlEvaluationHttp → MlEvaluationService.get
  → MlEvaluationRunStore.read（不再请求 dataset / annotation source）

关闭
  → host closing gate → MlEvaluationService.settle
  → MlIntegration.settle（在评测 drain 后）
```

## 设计取舍

- 复用0039的服务、source 与稳定 run store，只添加 dispatcher 和宿主分支；不复制指标算法或持久化实现。
- 将评测路由放在通用 `/api/ml/` 分支之前；它有自己的 GET/POST 合同与7 MiB POST 上限，不能通过扩大普通 ML body cap 顺带放宽其他操作。
- 同一条 `agentDir` 同时构造 `MlIntegration` 与 `MlEvaluationService`；`MlEvaluationService` 接收同一 `MlIntegration` 对象。主入口 `main()` 与 `startServer()` 测试入口走同一服务组合。
- GET 只读已经写好的结果，不要求当前 dataset/annotation source 可用；已完成评测在数据源离线后仍可恢复。
- 拒绝 query 与额外 DTO 字段，固定响应 schema；将未知错误折叠成安全错误，避免泄露底层文件系统信息。
- 关闭时按依赖顺序 drain。通过立即附加 `Promise.allSettled` observer 观察可并行的清理拒绝，同时仍保证评测结束后才关闭其 ML 来源。

## 真实源码与关键符号

| 文件 | 关键符号与职责 |
| --- | --- |
| [evaluation-http.ts](../../packages/personal-web/src/ml/evaluation-http.ts) | `MlEvaluationHttpPort` 最小接口；`dispatchMlEvaluationHttp()` 分派两条路由；`resolveRoute()`、`assertNoQuery()`、`requireCreateBody()`、`requireRunId()` 在 HTTP wire 边界验证；`errorResponse()` 输出固定错误。 |
| [server.ts](../../packages/personal-web/src/server.ts) | `ServerOptions.mlEvaluation` 注入服务；`mlEvaluationJsonBodyLimit` 是专用7 MiB边界；`startServer()` 在通用 ML 路由前挂 dispatcher，并在 `close()` 中先 drain 评测再 settle ML integration；`main()` 以相同 `agentDir` 构造两者。 |
| [service.ts](../../packages/personal-web/src/ml/evaluation/service.ts) | `MlEvaluationService.evaluate()`、`get()`、`settle()`；`track()` 拒绝关闭后的工作并跟踪 in-flight 操作；`evaluateOnce()` 调用现有解析器、指标和 run store。 |
| [run-store.ts](../../packages/personal-web/src/ml/evaluation/run-store.ts) | `MlEvaluationRunStore.createOrRead()` 负责同 run ID 的持久化 winner，`read()` 为按 ID 恢复提供只读路径。 |
| [ml-evaluation-http.test.ts](../../packages/personal-web/test/ml-evaluation-http.test.ts) | 五个真实 loopback host 测试：计算/重读/相同字节重试/冲突；method/query/DTO/UUID；Origin、Content-Type、UTF-8 和大小上限；缺失 service 与异常清理；关闭 drain、并行拒绝观察和持久结果。 |

## 验证与归属

- 最终作者定向测试：`node --test test/ml-evaluation-http.test.ts`，cwd `packages/personal-web`，作者最后一次运行 exit 0、5/5，UTC `2026-12-10T10:41:13.087Z`。由 Task A 作者执行；本知识卡编写者没有重跑测试。
- 原始独立 SOURCE SPEC 与独立 QUALITY 对最终文件版本分别最终 PASS。最终 SHA 与双 PASS 对应：`evaluation-http.ts` `C50904876E93282B86E7BE0CDE2C94BB7290E6509BF7E99A4F2CDE2ED82FE288`（4,452 bytes）；`server.ts` `9804723B845FCE22C99FBB42D5CFF5870E778B582955F7C2D7C1CC060B3F9AC7`（20,881 bytes）；测试 `BBC8A8598BBC809D9B83B0EA64F9DDB69480EEF1A8A708460FC1DA5046012963`（17,178 bytes）。
- 原B作者 `/root/luna_max_web_ml_panel_impl` 在仓库根目录执行统一 `npm run check`，`TEMP/task-b-ml-evaluation-client-20261210/unified-check-04` 记录 exit 0、2919 files/37s/No fixes；stdout、stderr、meta 与包含8项 SHA 的 pre/post 清单均归档。8个 SHA 的前后列表一致，A 的三项与最终测试元数据及当前文件 SHA 一致。stderr 只有重复的 npm `min-release-age` 配置 warnings。root 负责调度、全文读取完整输出/meta并核 SHA，没有亲自运行测试/check。此检查覆盖 A/B 同批最终文件；本卡只据此确认 A 三文件在 check 前后未变，不将 B 状态据为 A 的验收。
- 作者阶段1–16的48份原始 stdout/stderr/meta 与统一check的5份原始文件共53份已逐字节复制；manifest 保存每份源/目标字节长度、源 SHA-256、目标 SHA-256 与核验结果。完整执行身份、时间、阶段状态、日志位置和复制来源见[验证 README](../validation/2026-12-10-ml-evaluation-http/README.md)。
- root另用独立只读IO脚本按16阶段与5份check文件交叉核对53份副本，53/53字节、长度、双SHA一致；这只是归档核验，不是重新运行产品测试。
- 后续原B作者已执行同批 `personal-web` build EXIT0，root读取构建日志并核产物 SHA；该构建未改变上述冻结源码。新版浏览器验证仍待完成；真实 MLflow 请求、平台部署和完整 Web/E2 未验收。

## 常见失败模式

- 只检查7 MiB wire 限制，忘了解码后 service 仍需执行1 MiB预测上限；或把7 MiB上限加到所有 `/api/ml/` POST。
- GET 忽略 body/query、或接受多余 POST 字段，让重复/扩展输入悄悄改变合同。
- 同一 ID 不同预测字节仍返回旧 record；这会把不匹配的输入伪装成成功重试。
- 将 storage 中的记录当作标签来源认证；本模块明确返回 `provenance.kind: "unknown"`。
- 在评测 service 仍使用 `MlIntegration` 时先关闭它，导致关机期间已接受的请求失败。
- 并行清理 promise 的拒绝太晚才挂 observer。阶段10测试曾出现真实 `PromiseRejectionHandledWarning`；修复要求清理一启动就观察拒绝，并在评测 drain 后关闭其 ML 来源。
- 把阶段04测试里的 `fetch failed: other side closed` 当成产品缺陷；该次失败是测试没有观察预期的 shutdown socket close，阶段05先修正观察后5/5。阶段10则是另一类真实清理拒绝观察缺口，不能混为一谈。
- 将裸 `?` 视为非空 query 字面错误；经过 `URLSearchParams` 后它是空集合，沿用既有 E1 sibling 语义即可。

## 可学习点与可选练习

可以从 `startServer.handle()` 向下追一次 POST，分别标出原始 HTTP body 与解码后的 `predictionJson` 在哪个位置受限，以及为什么两个限制的单位不同。再从 `close()` 画出 `MlEvaluationService` 与 `MlIntegration` 的依赖顺序，标出拒绝观察和 source shutdown 的时点。

可选练习：

1. 给一个含大量 `\\uXXXX` 转义的预测 JSON 计算 wire bytes 与解码后 UTF-8 bytes，说明它可能通过一层上限、却被另一层拒绝。
2. 把测试中的 `dataset()` gate 画成时序图，标出 POST 被接受、`settle()` 关闭入口、source 被释放、store 写入和 ML source settle 的顺序。
3. 追踪两个相同 run ID 但不同 `predictionJson` 的 POST，说明 409 由哪一层产生，以及相同字节重试为何能稳定读回原记录。

## 未验范围

仅 Task A HTTP/host 层完成。新 ML 面板当前未由本卡验收，同批 build 已通过，当前产物浏览器操作结果仍待交回。真实 MLflow / Label Studio 网络操作、部署、付费模型、主机重启/断电、完整 Web 闭环和完整 E2 均未由本模块验证。
