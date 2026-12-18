# 0048：MLflow Web 最小接线

状态：源码接线、定向测试、完整检查和构建已通过；独立 SOURCE SPEC 复审通过，按用户要求由主对话直接完成质量核查，未发现新的阻断项。浏览器操作验收待用户分配，因此不登记完整模块完成日期。最终原始证据和审阅边界见[源码交付记录](../validation/2026-12-12-mlflow-web-handoff/README.md)。

记录日期：2026-12-12。依据已确认设计：[MLflow Web 工作流设计](../superpowers/specs/2026-12-12-mlflow-web-workflow-design.md)与[实施计划](../superpowers/plans/2026-12-12-mlflow-web-wiring.md)。

## 解决的问题

本地分类评测 A 已保存完整结果，MLflow 准备关联 B 与固定指标发布/核对 C3 也已独立实现，但 Web 结果卡没有调用入口。用户无法从某个准确的本地运行 ID 发起操作，也没有浏览器请求中断后的恢复路径。

本模块增加配置读取、常驻 facade、严格 HTTP 路由和独立浏览器 controller，把当前本地结果 ID 传给已有 B/C3。没有重写 A/B/C3 的算法或改变其发送资格规则。

## 模块边界与来源

| 能力 | 来源 |
| --- | --- |
| 固定本地数据评测与运行持久化 | 已有 A：`src/ml/evaluation/service.ts`、`src/ml/evaluation/run-store.ts` |
| 创建/恢复 MLflow experiment 与 run | 已有 B：`src/ml/evaluation/mlflow-run-preparation.ts`、`src/ml/evaluation/mlflow-publication-store.ts` |
| 发布固定指标与只读核对 | 已有 C3：`src/ml/evaluation/mlflow-result-publication.ts`、`src/ml/evaluation/mlflow-result-store.ts` |
| 本次新增的 Web 接线 | `src/ml/evaluation/mlflow-config.ts`、`src/ml/evaluation/mlflow-integration.ts`、`src/ml/evaluation/mlflow-http.ts`、`src/mlflow-client.ts`、`src/server.ts` 与本地结果 client bridge |

## 核心概念

- **captured target**：服务启动时读取 `<agentDir>/platforms.json` 的 `mlflow` section，把 loopback HTTP origin 规范化后，计算 SHA-256 `targetId`。浏览器只回传 `targetId`，不提交 URL；配置改动需重启 Web。
- **安全 DTO**：facade 将 B/C3 的 tagged result 映射到固定返回字段。内部 `reason`、payload hash、磁盘路径、异常 cause 与 Tracking 原始数据不返回。
- **显式动作**：状态 GET 只返回配置；prepare 可能创建远端资源，publish 由用户显式发起，reconcile 是只读操作。刷新页面不会自动执行远端动作。
- **恢复指针**：浏览器 `sessionStorage` 仅记录 `{schemaVersion, kind, evaluationId, targetId}`。未知或 cancelled 结果保留指针并阻止该运行再次写入，直到用户显式只读核对。
- **生命周期**：页面隐藏只 abort 可重读的 status GET，不 abort 正在运行的 MLflow POST；返回页面不重发 action。用户显式停止或控制器销毁会 abort 浏览器等待，恢复指针保留，不能据此断言远端未写入。
- **页内替换确认**：pending 状态捕获旧/新评测 ID、双方 targetId、动作和选择代次。确认时先 GET 当前配置，再重新核对选择、恢复指针、target 与空闲状态；GET失败、target变化或期间选择改变都会保留 A、不发 POST、不覆盖指针。
- **target drift 专用拒绝**：GET 后、POST 前服务可能重启到新 target。真实 `requireTarget()` 在调用 B/C3 前拒绝旧 target，HTTP 只将 `409` + `kind: "target_changed"` 投影为固定 `{error, code: "target_changed"}`。客户端只在精确匹配状态、code、固定消息和字段的响应下恢复本次显式替换前的 A 指针及其 `requiresReconcile` 值；普通 409、断连或畸形 code 保留 B 并标为 unknown。
- **迟到结果作用域**：旧运行响应仍可按旧 ID 更新/清理恢复指针及 reconcile 要求，但结果和错误只在选择代次仍匹配时更新可见状态。

## 数据流

1. Web 主进程创建 `MlflowIntegration`，从 agent profile 读取一次配置，构造已有 `MlflowRunPreparer` 和 `MlflowResultPublisher`。
2. `GET /api/ml/mlflow/status` 返回 captured config DTO，不连接 Tracking 服务。
3. `POST /api/ml/evaluations/runs/:uuid/mlflow/{prepare|publish|reconcile}` 校验 UUIDv4、空 query、精确 `{targetId}` 与目标身份后调用 facade。请求体上限为 16 KiB；同源、Content-Type 与 UTF-8 检查复用现有 host 边界。
4. facade 将调用转到 B/C3，并投影为安全 tagged DTO；HTTP dispatcher 对异常返回固定文案和保留的安全 HTTP 状态。
5. 浏览器 controller 在新写操作之前同步保存最小恢复指针，再发送 POST。刷新只恢复该指针；用户可通过本地评测 panel 已有的 `readRun(runId)` GET 入口读取对应 A 结果。
6. 已知确认结果按身份清理对应指针；prepared 保留指针但只表示远端关联已准备，不表示指标发布。unknown/cancelled/请求中断保留指针，后续必须显式 reconcile。跨运行替换前再次GET状态；目标在 GET 与 POST 间漂移时，只有服务端专用且明确在 B/C3 前拒绝的 `target_changed` 错误能恢复 A；其他失败继续保留 B 的未知结果。

## 设计取舍

- 单独新增 MLflow config reader，避免把 Opik-only reader 扩成通用平台配置层。
- facade 组合现有 B/C3；不修改其内部 claim、receipt、幂等、核对和目标 origin 规则。
- GET 状态不做远端健康探测，避免页面打开产生额外请求或让“配置已捕获”冒充“服务健康”。
- 浏览器恢复 ID 独立于本地评测恢复 ID，避免把 prediction、样本文本或凭据写入 MLflow 指针。
- 目标漂移在 B/C3 前返回 409。跨运行替换未解决的恢复指针使用页内显式确认；旧/新 ID 与目标身份一并展示，陈旧选择/目标会取消确认且不发新请求。
- 导航隐藏、显式取消和 controller 销毁是不同生命周期事件：只有显式取消或销毁会 abort action；status 读取可在隐藏时取消。

## 源码路径与关键符号

- `packages/personal-web/src/ml/evaluation/mlflow-config.ts`：`readMlflowConfig` 读取并校验 loopback URL；`normalizeTarget` 规范化 origin 并派生 `targetId`。
- `packages/personal-web/src/ml/evaluation/mlflow-integration.ts`：`MlflowIntegration.create/status/prepare/publish/reconcile/settle` 捕获配置、调用 B/C3 与安全投影；`MlflowIntegrationError` 只携带固定状态。
- `packages/personal-web/src/ml/evaluation/mlflow-http.ts`：`dispatchMlflowHttp` 负责精确路由、UUIDv4/query/body 验证和安全错误映射；只有 facade 的 target drift 拒绝返回专用 `target_changed` code。
- `packages/personal-web/src/server.ts`：`isMlflowRoute` 在旧 ML evaluation catch-all 之前分发；每个请求单独创建 `AbortController`，shutdown 等待 `mlflow.settle()`。
- `packages/personal-web/src/mlflow-client.ts`：`MlflowClientController.activate/deactivate` 区分状态读取与 action；`cancel/dispose` 明确中止等待；`confirmRecoveryReplacement` 先刷新状态再验证身份；`parseTargetChangedCode/restoreReplacementRecovery` 只为专用服务端拒绝恢复旧 A；`mountMlflowPanel` 禁止重复确认并显示目标读取进度。
- `packages/personal-web/src/ml-evaluation-client.ts`：`mountMlEvaluationPanel` 返回 `currentRun/readRun/activate/deactivate` 窄桥；本地评测仍拥有自己的存储和请求，已移除旧 `ml-dialog` 依赖。MLflow mount 提供 `activate/deactivate/dispose`，页面打开可重读 status，隐藏保留 action，真正销毁时取消 action。
- `packages/personal-web/public/index.html` 的 `mlflow-replacement-confirmation`、`mlflow-replacement-summary`、`mlflow-replacement-confirm`、`mlflow-replacement-cancel` 与 `.mlflow-replacement-confirmation` 样式提供页内确认。
- `packages/personal-web/src/client.ts` 与 `workspace-navigation.ts` 将 MLflow `activate/deactivate` 接到 ML 评测页导航生命周期；局部隐藏不会 dispose panel。

## 验证记录

首轮接线定向测试均单独执行并通过；完整原始 stdout/stderr 与退出码保存在 `TEMP/task-mlflow-web-wiring-20261212/final-*.{stdout,stderr,exit-code}.txt`：

- `node --test test/mlflow-config.test.ts`：3/3，exit 0。
- `node --test test/mlflow-http.test.ts`：4/4，exit 0。
- `node --test test/mlflow-server.test.ts`：2/2，exit 0。
- `node --test test/mlflow-client.test.ts`：首轮 11/11，exit 0。

总计 20/20。独立整合检查发现 server faux DTO 的两个 `awaiting_explicit_prepare` 缺少必需 `stage`，已补为 `intent` 并再次执行 `mlflow-server.test.ts`：2/2，exit 0；该次记录为 `post-review-server.*`。导航整合的 Biome `--write` 对本卡源码/测试中的 9 个文件做格式化；随后按最终内容重算 SHA-256 源码快照，位于 `TEMP/task-mlflow-web-wiring-20261212/source-hashes.txt`。测试不访问真实 MLflow、真实 provider、用户 profile 或浏览器完整验收。

独立 SPEC 审查要求修复 lifecycle、替换确认、迟到 A 结果的状态作用域，以及服务重启导致的 GET/POST 目标漂移。本轮新增检查确认：未手动刷新时发现新 target 后不 POST；异步状态读取期间切换本地运行不发请求；专用 `target_changed` 错误恢复 A 及旧 `requiresReconcile`；普通 409、带错误文案的伪造 code 和断连保留 B unknown。格式化后四个定向文件均重跑通过，完整输出和退出码位于 `TEMP/task-mlflow-web-wiring-20261212/review-fixes-target-drift-20261212/`：

- `mlflow-client-final.stdout.txt` / `.stderr.txt` / `.exit-code.txt`：21/21，exit 0。
- `mlflow-http-final.stdout.txt` / `.stderr.txt` / `.exit-code.txt`：4/4，exit 0；固定 target drift DTO 与普通 409 不带专用 code。
- `mlflow-config-final.stdout.txt` / `.stderr.txt` / `.exit-code.txt`：3/3，exit 0；真实 facade 的 `requireTarget()` 目标拒绝分类已断言。
- `mlflow-server-final.stdout.txt` / `.stderr.txt` / `.exit-code.txt`：2/2，exit 0；HTTP host 原样传递安全 target drift 错误 DTO。
- `npm-run-check-final.stdout.txt` / `.stderr.txt` / `.exit-code.txt`：exit 0；Biome 检查 2929 files、58s、修正 2 个格式文件（本模块的 client 与测试）；依赖、TypeScript、entry graph、install-lock 与 browser smoke 检查通过。stderr 有 npm 对 `min-release-age` 与 `min-release-age-exclude` 项目/env 配置的既有警告。
- `personal-web-build-final.stdout.txt` / `.stderr.txt` / `.exit-code.txt`：exit 0；TypeScript build 与 `build.mjs` 通过，stderr 同样记录 npm 配置警告。
- `source-hashes.txt`：34 个本轮冻结源码、测试和设计文档的 SHA-256；独立复审前不标记模块完成。

## 常见失败模式

- **把 status 配置 DTO 当成远端健康检查**：status 不调用 MLflow，服务是否健康要由后续明确操作观察。
- **把 prepare 当作发布成功**：prepared 只说明远端关联可用，不能显示指标已写入。
- **对 unknown/cancelled 自动重发**：网络中断可能发生在远端部分写入后；必须保留 ID 并让用户显式 reconcile。
- **用浏览器 URL 选择目标**：可导致旧标签页把 intent 发送到新目标；请求只带 captured `targetId`，服务端决定 origin。
- **只保存恢复 ID 而丢失本地评测关联**：应调用本地结果 `readRun`，不解析页面文本或从 DOM 猜 ID。
- **把页面隐藏等同取消请求**：切换页面不代表用户停止了 MLflow 操作；隐藏只取消 status 读取，action 保持并在原 controller 上结算。
- **让迟到 A 结果更新共享错误栏**：旧结果仍可维护 A 的恢复指针，但可见结果和错误必须按 selection sequence 限定到 A 的当前视图。
- **在异步确认后直接写入**：确认事件必须重新验证 A/B ID、targetId 和选择代次，避免切换运行或换目标后误发。
- **把任意 409 当作无副作用拒绝**：只有 `requireTarget()` 在 B/C3 前抛出的专用 `target_changed` 码允许回滚这次显式替换；普通409、网络断连和畸形错误DTO都必须保留新 B 指针并只读核对。

## 学习要点与练习建议

- 阅读 `dispatchMlflowHttp`，分别标记路由解析、wire trust boundary 与业务 facade 三层，并解释为什么 path UUID 校验不能替代目标身份校验。
- 画出一次 publish 503、浏览器 abort、刷新、只读 reconcile 的状态序列，区分“请求未确认”和“远端一定没写入”。
- 修改一个 faux transport 测试，让它在读取 recovery 指针后模拟连接中断；验证第二次写请求被阻止，reconcile 后才恢复动作权限。
- 对比 A/B/C3 与 Web controller 各自的持久化对象：本地完整结果、服务端 intent/claim/receipt、浏览器最小恢复指针。

## 后续状态

- **已做**：独立 SOURCE SPEC 复审及主对话质量核查；34项冻结身份和31份归档副本核验。主对话核查不称为第二名独立审阅者的结论。
- **待做**：用户选择 AI 或手动浏览器操作验收，见[完整清单](../WEB-ACCEPTANCE-CHECKLIST.md)。
- **不在本模块已完成声明内**：真实 MLflow/provider 行为、真实浏览器 UI 完整验收与任何远端部署。
