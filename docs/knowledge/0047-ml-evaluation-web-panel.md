# 0047：ML 本地评测 Web 面板

完成日期：2026-12-12。**状态：本地 ML 评测 Web 子模块的源码、定向测试、完整检查、构建和两轮真实浏览器操作均通过。** 本卡记录用户从现有 ML 对话框显式提交预测 JSON、恢复本地运行 ID 和读取安全结果的前端模块。此状态只覆盖本地面板与合成数据闭环，不代表完整 Web/E2 覆盖、真实外部平台、真实数据或用户服务重启已验收。

前置阅读：[0016 ML 数据工作台与本地 HTTP 边界](0016-ml-workbench-http.md)、[0030 ML 预测与分类指标](0030-ml-local-evaluation-metrics.md)、[0037 独立评测浏览器面板](0037-evaluation-browser-panel.md)、[0039 本地评测运行持久化](0039-ml-evaluation-persistence.md)、[0046 本地评测 HTTP](0046-ml-evaluation-http.md)。源码与构建原始输出见[源码验证归档](../validation/2026-12-10-ml-evaluation-web-panel/README.md)；真实浏览器与 HTTP 操作证据见[浏览器验证归档](../validation/2026-12-12-ml-evaluation-browser/README.md)及[完整文件 manifest](../validation/2026-12-12-ml-evaluation-browser/manifest.json)。

## 解决的问题

后端已有本地评测服务后，仍需要明确的浏览器路径：用户选择固定数据集和标注版本，显式选择预测文件，提交一次新运行，随后查看结果。若 POST 响应丢失，浏览器不能猜测是否成功、悄悄创建新 ID 或把未知的旧运行身份无声覆盖。

手工读另一个运行 ID 也必须保留语义。例如浏览器保存的 A 尚未确认时，用户输入 B 并读到 404；页面上的文件重试按钮仍然绑定 A。错误文案需要说清楚保存的 A 与请求的 B，否则用户可能以为按钮会重试 B。现在 404 文案根据请求 ID 与保存身份分支；没有保存文件身份时，不展示文件重试入口。

## 核心概念与数据流

    现有 ML 对话框打开
      → GET /api/ml/datasets、必要时 GET /api/ml/evaluations/runs/:runId
      → 选择一个已列出的数据集与固定标注版本
      → 用户明确选取 predictions.json
      → fatal UTF-8、JSON/schema/source、大小与类别校验
      → 新 UUIDv4 + sessionStorage 恢复身份先保存
      → POST /api/ml/evaluations/runs { runId, predictionJson }
      → 本地持久化结果 DTO
      → 字段白名单解码，DOM 使用 textContent 展示指标、矩阵和样本行

GET /api/ml/datasets 只给出本地数据与已有标注版本摘要。面板不会自动同步远端标注平台，也不通过预测文件推断标注来源。预测 JSON 对应选定版本，限定 1 MiB、schemaVersion: 1、datasetId、annotationVersionId 与完整 test split；浏览器先做输入校验，服务端仍是最终信任边界。

浏览器的 sessionStorage 只保存一个最小恢复指针：版本、tag、run ID、数据集 ID、标注版本 ID 与预测文件字节 SHA-256。它不保存预测 JSON、样本文本、路径或凭据。存储写入失败时不发新 POST；读取失败时保留手工只读 GET，用户可重试读取存储；无效指针只能由用户显式清理。刷新页面只 GET 已保存的 ID，不会重新提交预测。需同 ID 重试时，用户重新选择原文件，客户端校验数据版本和文件原始字节摘要后才使用相同 ID 和字符串。

“开始新评测”本来就是用户显式动作，不代表自动重试。当保存的 A 没有与之绑定的已确认记录时，点击该按钮先用浏览器原生 confirm 告知将替换浏览器恢复指针、不会删除本地记录，并显示 A 的完整 ID。取消时不发送新 POST、也不覆盖 A；确认后才生成并保存新 B，再发送 POST。已有确认记录时，可以直接显式开始下一次评测，不再弹出替换确认。

关闭对话框会使迟到的 GET 失效，但不会取消已经被本地服务接受的评测 POST。重新打开后通过 GET 读取保存的 ID。结果以 accuracy、macro-F1、test count、类别 F1、混淆矩阵和折叠滚动样本行呈现。unknown 来源明确显示为“未确认”，不表示人工标注已认证。

## 设计取舍

- **扩展现有 ML 对话框。** mountMlEvaluationPanel() 与现有导航和 ML 数据工作流并置；没有新增导航、平台或前端框架。
- **把文件留给用户。** 恢复指针保留 UUID 和文件摘要，不复制预测文件。浏览器刷新后可读回结果；只有显式重试才要求再次选择原字节相同的文件。
- **区分读、重试和新运行。** GET 不产生评测；retry 使用原 ID；start new 在确认后产生新 UUID。UI 不做后台自动 POST。
- **保留未知状态。** POST 响应不明时保留原 ID；在读回或用户明确确认替换之前，不自动假设失败或成功。
- **按信任边界解析。** HTTP JSON、sessionStorage 和文件 JSON 都先作为 unknown 处理并做严格字段验证；服务端仍重新核验。
- **用普通文本构造结果视图。** 预测标签和样本 ID 走 textContent，恶意 HTML 样本文本仅作为文本显示。
- **最小确认交互。** 只在存在未确认恢复身份时，真实“开始新评测”按钮处理器调用 globalThis.confirm；测试替身只在单个 DOM 测试边界提供，不增加通用 dialog 状态或控制器 DI 参数。
- **内联单调用视图选择。** selectedAnnotations 单调用 helper 按项目规则内联；这是代码风格整理，没有对应行为 RED 或功能变化。

## 真实源码路径与关键符号

| 文件 | 符号与职责 |
| --- | --- |
| [ml-evaluation-client.ts](../../packages/personal-web/src/ml-evaluation-client.ts) | MlEvaluationClientController 管理固定来源选择、tagged operation、generation 和恢复身份；open()/close()/refresh() 控制读生命周期；startNew()/retry()/readRun() 区分新运行、相同请求重试与只读查询；persistPendingRun()/readStoredRun() 处理 sessionStorage；runReadError() 按 requested ID 和 pending ID 生成明确的 404 文案；readPredictionFile()/parsePredictionDocument() 验证原始字节与预测 schema；parseRunRecord()/parseEvaluationResult() 白名单解码；mountMlEvaluationPanel() 绑定既有 DOM；renderRunRecord()/renderConfusionMatrix() 以 DOM 文本构造结果。 |
| [client.ts](../../packages/personal-web/src/client.ts) | 顶层调用 mountMlEvaluationPanel()，与聊天、轨迹及其他 ML 模块共用页面但拥有独立状态。 |
| [index.html](../../packages/personal-web/public/index.html) | #ml-evaluation-panel、数据集/标注选择、显式文件 input、开始和原 ID retry、手工 ID 读取、存储恢复及结果区。 |
| [styles.css](../../packages/personal-web/public/styles.css) | .ml-evaluation-source-controls、.ml-evaluation-recovery、指标、可横向滚动矩阵、可折叠样本结果和小屏布局。 |
| [ml-evaluation-client.test.ts](../../packages/personal-web/test/ml-evaluation-client.test.ts) | 13 项定向测试：精确 DTO、存储先于 POST、同字节同 ID 重试、刷新只 GET、存储故障、文件边界、迟到响应、close/reopen、新运行确认、不同 ID 404 和安全文本呈现。 |
| [evaluation-http.ts](../../packages/personal-web/src/ml/evaluation-http.ts) 与 [server.ts](../../packages/personal-web/src/server.ts) | 本地 POST/GET HTTP 契约及服务路由见 [0046](0046-ml-evaluation-http.md)；本卡只描述浏览器端消费，不替代服务端最终验证。 |
| [evaluation service](../../packages/personal-web/src/ml/evaluation/service.ts) 与 [run store](../../packages/personal-web/src/ml/evaluation/run-store.ts) | 本地计算、不可变 run record 和 ID 查询见 [0039](0039-ml-evaluation-persistence.md)。 |

## 已执行验证与结果

本卡作者执行了 B 定向测试、统一检查和 personal-web 构建；独立 SOURCE SPEC 与 QUALITY 对最终源码 SHA 的窄复核均报告 PASS。浏览器 harness 作者执行两轮真实页面与本地 HTTP 操作，独立 browser evidence QUALITY 复核报告 PASS；root 读取了关键原始输出和截图，未把读取归为命令执行。原始 stdout、stderr、meta、源码/构建/服务资产 SHA、immutable run record 和截图均按字节归档。旧 RED 与修复阶段保留在源码归档中，不把中间错误写成最终行为结果。

- 最终 node --test test/ml-evaluation-client.test.ts，cwd packages/personal-web：13/13 通过，stderr 为空。也在最终 Biome 格式化后再次执行并通过。
- 最终全仓 npm run check：exit 0；Biome 检查 2919 个文件、37 秒、No fixes applied；完整 TypeScript、依赖与 browser-smoke 检查链通过。stderr 有既有 npm min-release-age 配置 warning。
- npm run build --workspace=personal-web：exit 0，personal-web 0.1.0 编译成功；八个冻结源文件构建前后 SHA 不变。关键构建 SHA 在验证 README 与 manifest。
- 本地假的 fetch、sessionStorage、file 与 DOM 测试覆盖了 13 个用例；它们不是浏览器、真实 HTTP 服务或外部 ML 平台操作证明。
- 两轮 headless Chrome 操作分别覆盖 1440×900 桌面与 390×320 短视口（171 个步骤、26 张截图），以及 390×844 手机视口补充（136 个步骤、22 张截图）；两轮均无横向溢出，独立实际证据复核通过。
- 两轮均验证了 44 个 loopback 请求与 44 个响应、两次有效评测 POST、三次已知 favicon 404；没有向外部主机发请求。长样本行在短视口通过真实滚轮分段到达标题与状态，在 390×844 视口整行可见。
- harness 运行的是当前构建后的 `dist/public` 三个实际 HTTP 资产，并通过批准 SHA 校验；host 使用源码服务路由与 `MlIntegration` / `MlEvaluationService`，不是合成 run record。两轮各有两个不可变本地记录；accuracy 为 0.75、macro-F1 原值为 0.7333333333333334、test count 为 4、confusion matrix 为 `[[1,1],[0,2]]`，来源显示为 unknown/“未确认”。
- 操作覆盖了两个明确创建的新运行、坏 JSON 在浏览器校验时被拒且不增加 POST、刷新与关闭再打开后按同一 ID 只读 GET、再次读取第二条结果、主题切换，以及 Label Studio 禁用时本地数据和评测仍可用。所有运行记录、源/产物/served asset 哈希、HTTP 记录、runner/host/wrapper、fixture、运行记录文件和全部截图见[浏览器归档](../validation/2026-12-12-ml-evaluation-browser/README.md)。
- 本次 UI 链路使用自有 loopback host、Chrome profile、agentDir、workspace 和四样本合成 fixture；没有触碰用户服务、真实数据、模型 provider、Label Studio 或 MLflow。它证明当前源服务与当前 dist 前端资产组合的本地面板流程，不证明 compiled CLI 服务入口、用户服务重启或完整 Web/E2 覆盖。
- 前期 harness 失败归因于 driver 坐标、长卡操作和初始滚动位置假设；最后两轮按真实目标位置操作并通过。独立 QUALITY 将这些识别为 harness 证据采集问题，不是产品行为回归。

## 常见失败模式

- POST 前没有保存 ID：服务已完成但响应丢失，刷新后不知道读取哪个 run。
- 把未知结果当失败并自动产生新 ID：同一次用户操作可能产生两条记录。
- 把 start new 说成自动重试：start new 是显式新实验；重试只用旧 ID 和原始文件字节。
- 手工读取 B 的 404 后把 A 的重试按钮称作“重试 B”：读取失败不改变 sessionStorage 里的 pending A；错误必须标出两个 ID，或在无 A 时说明没有可重试文件身份。
- 更新 recovery pointer 但不询问：用户可能丢失唯一的刷新恢复入口，即使本地 run record 没被删除。
- 把预测 JSON 或文件路径写进 sessionStorage：扩大浏览器持久数据范围；本面板只保存最小身份与摘要。
- 存储失败后仍发送 POST：页面刷新会丢失 run ID，无法稳定恢复；新 POST 应被阻止，而手工 GET 仍可用。
- 以 JSON 字符串类型断言代替运行时验证：sessionStorage、文件和 HTTP 都是信任边界，必须先 parse unknown。
- 把 unknown 来源写成“人工评测”：标签只是调用方声明，不认证标注主体。
- 把 fake DOM 测试或构建成功说成真实浏览器验收：本模块的浏览器结论应以本次 manifest 中的实际资产门禁、HTTP 记录和截图为准；历史聊天 dist 不替代本面板验收。

## 可学习点与可选练习

可以沿 mountMlEvaluationPanel() → controller.refresh() → parseSourceList() 跟踪一条只读来源加载；再沿 startNew() → persistPendingRun() → postPendingRun() 追踪 ID 为什么先于 POST 保存。对比 runReadError() 中“requested ID = pending ID”“不同 ID”“无 pending”三种情况，解释为什么一个通用“未找到”提示不足以指导下一步。

可选练习（未执行，不是日课或工程继续条件）：

1. 画出 unknown A 被取消替换、确认替换为 B、B 响应丢失后手工读 A/B 的请求与 sessionStorage 顺序。
2. 对照 readPredictionFile() 和 server POST 的验证，列出浏览器预检不能替代服务端验证的原因。
3. 将恶意 HTML 字符串作为 sample_id 追踪到 element(..., text)，说明为何不通过 innerHTML。

此卡记录已实现并经源码、定向测试、完整检查、构建与本地浏览器链路验证的 ML 评测面板。完成日期仅代表此本地子模块；真实外部标注平台、真实用户数据、付费模型与完整 Web/E2 仍不在本模块验收范围内。
