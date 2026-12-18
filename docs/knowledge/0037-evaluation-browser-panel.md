# 0037：E1 独立评测浏览器 controller 与面板 mount

记录日期：2026-12-07。**状态：完成（独立 `EvaluationPanelController` 与 `mountEvaluationPanel()` 源码模块；共享页面接入、真实浏览器验收、真实平台流程和完整 E1 未完成）**。本片记录固定版本评测浏览器侧的数据状态、请求生命周期和内部 DOM 构造。它调用已验收的 0035 facade DTO 与 0036 同源 HTTP 路由；不表示共享工作台已挂载，也不表示真实 Opik 或模型调用通过。

后续接入（2026-12-07）：[0038](0038-evaluation-workbench-ui.md)已完成共享导航/dialog/CSS挂载和隔离Chrome合成fixture验收，包含自然poll重绘保焦、关闭超过poll周期不再读、短屏真实滚动/点击与亮暗错误色；本卡B两文件SHA未变。下文“共享页面未挂载/浏览器未验”保留B初验时点；具体浏览器边界以0038为准，不能外推到所有焦点路径、真实Pi/平台或完整E1端到端。

前置知识：[0009 Web 工作台](0009-web-workbench.md)、[0033 持久启动请求身份](0033-evaluation-run-request-identity.md)、[0034 发布预览与目标确认](0034-evaluation-publication-consent.md)、[0035 E1 facade 与安全 DTO](0035-evaluation-integration-facade.md)、[0036 同源 HTTP 与宿主接入](0036-evaluation-http-host.md)。实现计划：[E1 独立评测面板](../superpowers/plans/2026-12-07-evaluation-browser-panel.md)。

## 解决的问题

HTTP 服务已经提供固定版本评测路由，但页面需要一个独立的 controller 来管理用户选择、请求、存储恢复、轮询与 DOM 生命周期。把这些职责直接放进共享页面会让 E1 依赖聊天/SSE/ML 状态，也容易把外部 JSON 当成已验证 DTO，或在页面关闭时误把“停止读取”显示成“取消服务器任务”。

具体例子：用户选择固定 dataset/version 并显式预检后启动。若浏览器先 POST、再保存 request ID，POST 可能已被服务端接受而浏览器没收到响应；此时刷新后新 UUID 会创建第二个 run。面板先把最小 `clientRequestId` 与 `snapshotId` 写入当前 tab 的 `sessionStorage`，POST 丢响应时保留身份，恢复时先 GET 同 ID，只有用户显式选择后才用同一身份重试。

另一个输入边界是参考答案。用户输入 `gold` 后按退格清空，不能把普通输入框中的空值误当成“有意提交空答案”。普通清空会恢复成“未填写”；只有独立的“明确标记为空答案”操作才保存空字符串。

## 核心概念与数据流

### 独立状态与 HTTP 信任边界

`EvaluationPanelController` 自己保存配置、catalog/version 选择、固定 snapshot、手工 task-set、发布预览/结果、run summary/detail、比较选择/结果、启动恢复身份、当前 operation 和 error。API DTO 通过 type-only imports 引入；fetch 返回 JSON 先作为 `unknown`，由对应解析函数投影允许字段后才进入 state。controller 用注入的 `transport` 发送请求，并先保存为局部变量后普通调用，避免浏览器 `fetch` 对错误 receiver 的限制。

数据路径概览：

```text
mountEvaluationPanel()
  → EvaluationPanelController
  → 固定路由 GET/POST（0036 的同源 HTTP）
  → fetch JSON: unknown
  → parseConfiguration / parseRunDetail / 其他 parse* 白名单解码
  → controller state
  → renderPanel() / DOM textContent
```

不请求 chat context、SSE 或 ML API，不自动选择 `latest`，不把 typed controller state 再做一遍运行时 shape 检查。文本通过 `textContent` 写入；Opik 链接只在配置目标解析为 loopback HTTP 后显示，并设置 `noopener noreferrer`。

### 固定版本选择与运行启动身份

打开面板后分别读取配置、catalog 与本地 run history；catalog 失败不会抹去成功读取的历史。选择 dataset 后才读取 versions，选择 version 后才允许显式 preflight。snapshot 必须与选中的 dataset/version 及当前配置目标一致，之后才能启动。

当前 tab 的启动存储键为 `personal-agent:evaluation:pending-start:v1`，JSON 只含 `schemaVersion`、`snapshotId`、`clientRequestId`。首次 start 在 POST 前同步保存这三个字段；sessionStorage 读取/写入失败时显示错误并阻止新的启动 POST。constructor 恢复只校验并读入本地记录；打开面板后的refresh也会用 GET 查询原 ID，用户还可显式查询，不自动 POST；显式重试复用相同 snapshot 和 ID。已读回服务端 run 后清理恢复键。损坏或未知版本的记录不会被用来构造请求。

该保证只覆盖同一 tab 的 reload 或新 controller 重建时仍可读取该 tab 的 sessionStorage；不承诺独立新 tab 共享身份。放弃本地启动身份只清浏览器记录，不代表取消服务器任务。

### 手工任务集与明确空答案

草稿只由用户填写 name、sample ID、input 和 expected output。普通 `setDraftSample(index, "expectedOutput", "")` 将 expected output 设为 `undefined`，所以校验要求用户继续填写或点明确空答案按钮。`markDraftExpectedOutputEmpty(index)` 是不同的操作，会存储 `""`；`validateDraft()` 只把 `undefined` 判为缺失。字节上限按 UTF-8 `TextEncoder` 计算，服务端仍会再次校验。

保存后可以先请求 server preview。preview 展示确切 task-set、目标和 project；草稿内容或 target 改变会使 preview/consent 失效。publish 只发送 `taskSetId` 和 `consentId`，不重发数据集 payload。若 publish POST 的响应未知，页面废弃旧 preview 并阻止再次 publish，必须由用户单独 reconcile。

成功 HTTP 响应若不能解析 JSON，不保留 `200` 作为业务错误状态：这表示服务端可能已经完成副作用但浏览器不能确认，所以同样进入 `publicationResponseUnknown`。已知 4xx 保留 preview 供修正/重试；网络错误和 5xx 按未知结果处理。

### 读取代际与 poll 生命周期

`beginRead()` 增加 generation、abort 旧的面板读取、清除 poll timer 并为新读取创建 AbortController。`pollRun()` 每次读取结束后先检查 generation、当前选中 run ID 和响应内 run ID；只有仍属当前代际的结果能进入 state，只有该代际的 finally 才会安排下一次轮询。下一次 poll 在当前 GET 完成后才用 `setTimeout` 排程，避免同一 run 的 GET 重叠。切换对象、close 或 dispose 会让旧读取失效；浏览器 close 只释放自己的 timer/读取请求，不会发送服务器 cancel。

run action 使用独立 POST 路由，POST 不绑定读取 AbortSignal。action 结束后仍保留现有 `schedulePolling()` 和 `refreshIfOpen()` 行为。原 QUALITY 将“旧 poll 在 cancel POST 完成后覆盖 cancelled detail”列为 P2；源码时序复核发现打开态下 finally 会同步调用 `refreshIfOpen()`，而 `refresh()` 在首个 await 前就调用 `beginRead()`，先让旧 generation 失效；close/dispose 也会递增 generation。原 QUALITY 随后撤回该项。没有为这条错误时序添加测试或改源码。活动 run 的长 POST 期间轮询 timer 仍可能发起进度 GET；审查认为这符合活动详情持续轮询合同，没有证据表明额外 GET 是错误或造成损害。

### 历史、运行动作与比较

历史详情保留 `score: 0`、`accuracy: 0`、没有 scored 项时的 `accuracy: null`、server 已记录的 duration，以及 `token usage 未记录`。UI 明确说明 `pi-sdk-faux v1 + exact_match v1` 是确定性执行链基线，不代表 LLM 能力得分。recovery-required 状态不接管未知 lease；cancel/resume/finalize 是独立显式 POST，不把页面关闭当成取消。

比较只针对一个 eligible run 或同一 snapshot 的两条不同 run。结果保留 `local_run_record`、`association_only` 和 `not_asserted`，父 experiment 状态不会被说成远端结果完成。只显示已确认的 loopback 平台入口和真实 experiment ID，不猜平台深链接。

### mount 合同与 C 包交接

```ts
mountEvaluationPanel(open: (id: string) => void): {
  refresh: () => void;
  dispose: () => void;
}
```

mount 需要页面提供三个容器：按钮 `evaluation-open`、dialog `evaluation-dialog`、内容根 `evaluation-panel`。点击入口时由调用方的 `open(dialog.id)` 打开原生 dialog，再调用 controller.open。dialog close/cancel 事件调用 controller.close。dispose 移除本 mount 注册的 listeners、dispose controller、清空自身 root，并在必要时关闭 dialog。

内部 `className` 由 `buildPanel()`/render helpers 构造，供 C 后续写共享页 CSS：

| 区域 | 现有 class |
| --- | --- |
| 通用与状态 | `evaluation-header`、`evaluation-refresh`、`evaluation-status`、`evaluation-target`、`evaluation-link`、`evaluation-error`、`evaluation-empty` |
| 数据集与固定版本 | `evaluation-selection`、`evaluation-dataset-list`、`evaluation-dataset`、`evaluation-version-list`、`evaluation-version`、`evaluation-preflight`、`evaluation-snapshot` |
| 手工任务集 | `evaluation-manual`、`evaluation-draft-name`、`evaluation-samples`、`evaluation-sample`、`evaluation-sample-id`、`evaluation-sample-input`、`evaluation-sample-expected`、`evaluation-expected-status`、`evaluation-empty-answer`、`evaluation-remove-sample`、`evaluation-add-sample`、`evaluation-save-task-set` |
| 发布确认 | `evaluation-publication`、`evaluation-publication-state`、`evaluation-preview`、`evaluation-preview-publication`、`evaluation-publish`、`evaluation-reconcile-publication` |
| 运行与详情 | `evaluation-runs`、`evaluation-start`、`evaluation-restore-start`、`evaluation-retry-start`、`evaluation-abandon-start`、`evaluation-run-list`、`evaluation-run-group`、`evaluation-run`、`evaluation-run-open`、`evaluation-detail-summary`、`evaluation-item-list`、`evaluation-item`、`evaluation-item-${state.kind}`、`evaluation-item-input`、`evaluation-item-expected`、`evaluation-item-output`、`evaluation-cancel`、`evaluation-resume`、`evaluation-finalize` |
| 比较 | `evaluation-comparison`、`evaluation-comparison-summary`、`evaluation-comparison-result`、`evaluation-compare`、`evaluation-compare-single`、`evaluation-compare-left`、`evaluation-compare-right` |

当前 fake DOM 的 `querySelector()` 固定返回 `null`，不会模拟真实焦点。因此现有测试不能证明轮询重绘后焦点与光标选择位置得以保留；C 需要在真实浏览器 fixture 中验证该项。共享导航/静态壳/CSS、真实浏览器 fixture 和 build 均属于 C，不属于本片已完成范围。

## 设计取舍

- **把 UI controller 与服务器 DTO 分开。** fetch/storage 都是信任边界，`unknown` 经白名单解析后才进入 typed state；避免把意外新增的服务端字段透传进浏览器。
- **固定版本必须显式选取。** 不默认为 latest、不自动 preflight；snapshot 绑定准确的 dataset/version/target 后才允许启动。
- **恢复依赖稳定请求身份。** 先持久化当前 tab 的最小 ID，再 POST；丢响应时 GET 或显式同 ID 重试，不生成“可能重复”的新请求身份。
- **有意空答案单独表达。** 普通文本框的空值是未填写状态，按钮操作才表示用户确认空答案。
- **副作用确认只用 server consent ID。** preview 绑定数据和目标；publish 只发送两个 ID，遇到未知结果不自动重发。
- **abort 与 generation 都保留。** abort 是尽力停止 fetch，generation 才是旧读取不可写 state 的判据；这两者都不等同于服务器任务取消。
- **不扩展外部服务范围。** 本包只调用本机 E1 同源路由，不直连真实 Opik/模型，不配置 provider，不启动真实评测服务。

## 真实源码路径与关键符号

- [evaluation-client.ts](../../packages/personal-web/src/evaluation-client.ts)：`EvaluationPanelController`、`EvaluationStartStorage`、`EvaluationPendingStart`、`EvaluationDraftSample`、tagged `EvaluationOperation`；公开 getters 包括 `canPreflight`、`canStart`、`canSaveTaskSet`、`canPreviewPublication`、`canPublish`、`canCancel`、`canResume`、`canFinalize`、`canCompare`。关键方法包括 `beginRead()`、`schedulePolling()`、`pollRun()`、`close()`、`dispose()`、`start()`、`restorePendingStart()`、`retryPendingStart()`、`setDraftSample()`、`markDraftExpectedOutputEmpty()`、`publish()`、`reconcilePublication()`、`runAction()` 与 `compare()`。mount/render 入口为 `mountEvaluationPanel()`、`buildPanel()`、`renderPanel()`、`renderRunList()` 和 `renderRunItems()`。
- [evaluation-client.test.ts](../../packages/personal-web/test/evaluation-client.test.ts)：19 个 Node `node:test` case；用 faux fetch、memory session storage、typed DTO fixture 和 fake DOM 验证 controller/mount 行为。不是浏览器自动化测试。
- [api-types.ts](../../packages/personal-web/src/evaluation/api-types.ts)：使用的浏览器 DTO 与 start request 类型；client 以 type-only imports 复用该合同，不在本包重定义 wire JSON。
- [evaluation-http.ts](../../packages/personal-web/src/evaluation-http.ts) 与 [server.ts](../../packages/personal-web/src/server.ts)：0036 提供 client 所调用的固定同源 API 路由及宿主安全边界；本片没有修改它们。
- [ml-client.ts](../../packages/personal-web/src/ml-client.ts)：只复用既有 `renderButtonListPreservingFocus()` 列表 DOM helper；本片不改变 ML client。

## 验证记录与证据来源

以下记录来自实现与审查过程；写本卡时没有重跑测试或完整检查。

- **TDD 起点：** 先写定向用例，再由缺失的 `evaluation-client.ts` 导入失败形成 RED。实现最初版本后，B 定向测试为 16/16；只检查两个目标文件的 scoped Biome 通过。
- **类型检查历史：** root 完整 `npm run check` session `32886` exit 1，Biome 检查 2,899 个文件、36 秒、No fixes；pinned/runtime deps、TS imports、entry graph、install-lock 通过。TypeScript 报四处 B 类型错误：`projectId` 的 string/null/error 推导；comparison cell association 和 parent status 被拓宽为 string；storage fixture helper 默认参数过窄。第一次修正后作者 check `32442` 仍报两处 comparison literal widening。按真实 DTO union 逐分支赋值并明确测试 helper 的 `EvaluationStartStorage` 类型后，16/16 与 scoped Biome 通过；作者完整 check session `49195` exit 0，检查 2,899 个文件/36 秒、No fixes，后续完整链通过。该 check 是行为修复前的历史证据，不替代下面的最终 check。
- **SOURCE SPEC 两项真实阻断与 RED：** 普通 expected textarea 输入 `gold` 后清空，旧码仍可保存空字符串；HTTP 200 返回不可解析 JSON 时旧码没设 publication unknown，仍保留 preview 并允许重复 publish。补充 direct controller 与 DOM 测试后，旧码三个断言真实 RED：`canSaveTaskSet` 实际 true/预期 false；`publicationResponseUnknown` 实际 false/预期 true；DOM 清空后仍显示“期望输出已由用户填写”/预期“未填写期望输出”。修复为普通清空设 `undefined`、独立 `markDraftExpectedOutputEmpty()` 写入空串；2xx JSON parse error 不携带成功 HTTP status，从而进入未知结果处理。已知 4xx 保持可修正重试，网络/5xx 仍按未知结果处理。
- **最终定向验证：** `node --test --test-timeout=30000 packages/personal-web/test/evaluation-client.test.ts` 最终 19/19，0 fail；两个目标文件 scoped Biome 通过，无自动修改。用例包含上述两类阻断、publish 的 400/503 分流、同 ID 启动恢复、score 0/null、cancel/resume/finalize/compare、迟到读取/关闭以及 fake DOM 输入与安全文本。
- **最终完整检查：** 首次行为修复后的完整 check session `54948` exit 1，只报告测试 fake 用 `{ target, preventDefault } as Event` 造成 TS2352。改为 Node 原生 `Event` 并用 `Object.defineProperty(event, "target", ...)` 设置目标；没有删断言或改测试语义。最终 `npm run check` session `41222` exit 0：Biome 检查 2,899 文件、No fixes，依赖/导入/entry/install-lock 检查、主 TypeScript、examples TypeScript 与 browser smoke 全链通过；输出包含既有 npm `min-release-age` 配置 warning。
- **双审与撤回项：** 两项真实 SPEC 阻断修复后，原 SOURCE SPEC 对最终 SHA 窄复核 PASS。QUALITY 最初提出 poll/cancel P2；作者据 `runAction.finally → refreshIfOpen() → refresh() → beginRead()` 的同步时序反证，QUALITY 完整复核后撤回。该 P2 是审查过程中的静态误判，未通过 gate 测试复现；作者在此期间没有改源码/测试，也没有新 RED/GREEN 或新 check。长 POST 期间的轮询读取被审查者视为活动详情合同的一部分，未认定为错误。
- **最终文件 SHA-256：**

| 文件 | SHA-256 |
| --- | --- |
| `packages/personal-web/src/evaluation-client.ts` | `F4C333FFD0BDE76B444D8B54A6933C113241DF011AF7A9C8F2A0C5D58E2FDB38` |
| `packages/personal-web/test/evaluation-client.test.ts` | `B18BEC33F55EFC430E6C05B3AEC3CE1F30B67BF0531C87486F947BB63D6C1C27` |

验证仅使用 faux fetch/storage/DOM 和明确 fixture；没有读取真实 profile/env/key，没有启动真实服务、访问平台、调用 provider/模型或产生付费请求，也没有运行 build/install。共享页面尚未挂载，浏览器焦点、真实 Opik 写入及完整产品链仍未验证。

## 常见失败模式

- 将 JSON `response.json()` 直接断言成 DTO：未知字段、缺失字段或错误 tag 会污染浏览器 state。响应先作为 `unknown`，按信任边界 parse。
- `fetch` 通过对象属性 receiver 调用：部分实现会因 `this` 不符合要求而失败。先保存局部 transport，再普通函数调用。
- 把正常清空文本框当有意空答案：用户不需要的空值会意外进入 task-set；空答案必须有单独、可见的明确动作。
- 200 响应解析失败仍把 status 200 作为“确定失败”：副作用可能已发生，页面可能保留旧 consent 并再次 publish。成功响应无法解码属于 unknown result，需单独核对。
- POST 丢响应后生成新 run ID：可能重复创建同一评测。先保存 request identity，查询与重试始终绑定原 ID。
- 只依赖 `AbortController` 判断读取是否过期：faux transport 或某些响应可能忽略 abort。generation 与当前 run ID 检查才阻止旧结果写 state。
- 将 close 或 UI cancel 按钮混为一谈：close 只释放本面板读取/timer；服务器任务取消必须使用独立 cancel route。
- 把 fake DOM 测试说成真实浏览器焦点验证：当前 fixture 的 `querySelector()` 恒返回 null，无法验证 focus restore 或 selection range。
- 把 P2 反证审查写成“已复现并修复”：最终 QUALITY 撤回了该 P2；没有相应 RED、代码变更或新增验证。
- 将 faux routes、faux runner、full check 说成真实平台/model 端到端：它们证明的是 browser client 与本机HTTP合同的局部边界。

## 可学习点与可选练习

可顺着 `mountEvaluationPanel()` → controller state → `request()` → `parse*()` → `renderPanel()` 追一条固定版本读取，标出每个外部 JSON 在哪里从 `unknown` 变成 typed DTO。再看 `beginRead()` / `pollRun()`，逐步标出 generation、abort signal、selected run ID、timer 的关系。

可选练习（未执行，不是本项目继续开发的前置条件）：

1. 画出一次 start 在“storage set → POST → 响应丢失 → GET 同 ID → 用户显式重试”中的消息顺序，说明为什么两个 tab 不保证共享 sessionStorage。
2. 给 expected output 的三种状态（未填写、有意空字符串、有非空字符串）分别找对应 UI 操作与状态值。
3. 对 200 坏 JSON、400 明确拒绝、503 服务错误和网络断开，写出 publish preview 是否保留、是否允许重发、何时需要 reconcile。
4. 用真实浏览器 fixture 检查 `renderDraftSamples()` 重建节点后焦点和 selection range；不要用现有 fake DOM 结果替代该验证。
5. 比较 action POST 与 poll GET 的生命周期：区分“页面关闭取消本地读取”和“用户显式请求服务器取消”。

这张卡只做工程交接，不要求先学习或完成练习；共享页面接入和真实浏览器验证由 C 后续完成。
