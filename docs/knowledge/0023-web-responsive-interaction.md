# 0023：Web 响应式布局与交互收尾

日期：2026-12-04（Asia/Shanghai）。状态：完成（本地 Web 响应式布局与交互子模块）。浏览器验证使用合成 HTTP/SSE fixture，不代表真实 Pi、Opik 或 Label Studio 端到端验收；0009、0013、0016 的整体验收日期仍留空。

完成日期：2026-12-04。

前置：0009、HTML/CSS、TypeScript DOM、HTTP/SSE 与异步状态。

## 解决的问题与复现轨迹

本轮完成已批准的 Web 工作台布局与交互收尾，并修复 Opik、机器学习面板在浏览器中的原生 `fetch` 调用问题。Pi SDK、服务端 HTTP/SSE、只读工具与既有平台 API 保持原样；新界面只展示真实 snapshot、平台预览和已记录指标。视觉借鉴 DSH 的侧栏、页签和执行记录布局，使用 Personal Agent 自己的样式，没有复制 DSH 源码或品牌素材。

浏览器旧 dist 的隔离基线记录了三条问题轨迹：

1. 在 `390×320` 下，外层容器 `overflow:hidden`，而只有 `.sessions` 可滚动，侧栏底部与主工作区长错误/草稿后的发送控件因此不可达。这个 baseline 已移除旧的 `560px` 硬最小高度；问题是外层裁切与滚动容器选择，不是该最小高度仍在生效。
2. Opik/ML controller 把浏览器原生 `fetch` 存入 `this.fetch` 后用 `this.fetch(...)` 调用，浏览器将 controller 当作 receiver，抛出 `Illegal invocation`，请求尚未到达本机 faux API。Node 箭头函数 mock 不暴露 `this`，因此旧测试会漏掉这个错误。
3. 深色主题主按钮曾以白字显示在浅蓝底上，基线 computed contrast 约 `2.12:1`，正常文字难以辨认。

修复后，两个 HTTP controller 都先保存 `const transport = this.fetch`，再以普通函数调用 `transport(...)`。低高度 CSS 允许侧栏和主工作区分别滚动，并把低窗口 composer 最小高度调到 `44px`。新 dist 的 Chrome computed 主按钮文字/背景色为 `#171b22` / `#8eb2fb`；390×844 截图中正常态对比为 `8.15:1`、hover 为 `9.66:1`。

## 核心概念与数据流

- **窄屏抽屉与页签可访问性：** `900px` 以下侧栏转成抽屉。对话、轨迹和详情页签用左右方向键及 Home/End 移动焦点；roving tabindex 让 Tab 序列只保留当前页签。抽屉同步 `aria-expanded`，Escape 只在窄屏抽屉打开且原生 dialog 未打开时关闭，并把焦点还给菜单按钮。
- **按内容扩展的 composer：** 输入、建议填充与草稿恢复后调用 `syncComposerHeight()`；高度随内容增长，最高 `200px`，超出部分在 textarea 内滚动。低窗口由 CSS 放宽最小高度到 `44px`。
- **草稿生命周期：** POST 接受只表示任务已接受，不立即清空草稿。等待对应的成功结束状态；仅当提交后草稿未被编辑时才清空。拒绝、取消、失败或编辑过的文本会保留，避免异步结束覆盖用户的新输入。
- **只读轨迹：** SSE snapshot → `renderTrace()` 筛选并按服务端源顺序显示轮次、步骤、类型、状态、预览和实际记录耗时 → 选中记录后 `renderInspector()` 展示输入、输出、错误、token 与元数据。缺失指标显示未知，不由浏览器估算；长输入输出以文本节点呈现。
- **平台边界：** Opik 与 Label Studio 仍是独立面板和真实接口。完整 JSON 预览及显式确认保留；确认流程继续由原 HTTP API 执行。E1 评测尚无产品运行 UI，本轮没有加入假数据或伪运行入口。

## 设计取舍

沿用现有 HTML、CSS、TypeScript DOM、Node HTTP/SSE、esbuild 和原生 dialog，不加框架或依赖。CSS 处理响应式滚动与主题 token，纯交互规则集中在可单测 helper；HTTP controller 仅改变 `fetch` 的调用 receiver，不改变 endpoint、preview/confirm、target 或 generation 协议。验证使用 receiver 敏感的普通函数 fake，而非忽略 `this` 的箭头函数。低窗口的 textarea 测试使用可写普通对象模拟 `scrollHeight`，只在 helper 调用边界转换成 DOM 类型，不能向真实 DOM 的只读 `scrollHeight` 赋值。

## 真实源码路径与关键符号

| 文件 | 符号与职责 |
| --- | --- |
| `packages/personal-web/public/index.html` | `sidebar`、`menu-toggle`、对话/轨迹 tab 与 panel、`trace-list`、`inspector-content`、`composer-form`；Opik 与 Label Studio 的独立预览及确认控件 |
| `packages/personal-web/public/styles.css` | `@media (max-width: 900px)` 抽屉、`@media (max-height: 560px)` 侧栏/主区滚动及 44px 输入下限、深色主题主按钮文字色、减少动画偏好 |
| `packages/personal-web/src/client.ts` | `renderTrace()`、`renderInspector()`、`switchView()`、`sendPrompt()`、`wireControls()`；绑定页签、抽屉、草稿与真实 snapshot |
| `packages/personal-web/src/client-helpers.ts` | `tabNavigationIndex()`、`setRovingTabState()`、`connectTabPanel()`、`wireRovingTabNavigation()`、`shouldDismissSidebar()`、`setSidebarOpen()`、`syncComposerHeight()`、`settleDraft()` |
| `packages/personal-web/src/platform-client.ts` | `PlatformPanelController.request()`；局部 `transport` 普通调用，维持 Opik preview/confirm 数据协议 |
| `packages/personal-web/src/ml-client.ts` | `MlPanelController.request()`；相同 receiver 修复，保留错误转换和 ML 接口行为 |
| `packages/personal-web/test/client-helpers.test.ts` | 键盘页签、ARIA 关系、Escape 边界、抽屉同步、44px/200px composer 高度与草稿规则 |
| `packages/personal-web/test/platform-client.test.ts` | receiver 敏感 fake 验证 refresh 不把 controller 当作 fetch receiver；既有 preview consent 与迟到响应用例 |
| `packages/personal-web/test/ml-client.test.ts` | receiver 敏感 fake 验证状态/dataset refresh；既有 preview、target 与 sync/reconcile 用例 |

## 已执行验证与结果

- B 的交互规格 22/22 PASS；fetch 修复规格 29/29 PASS。A 的低高度与主题对比最终静态规格 PASS。
- 根完整 `npm run check` session 16050：EXIT 0，2,870 files、44s、无格式修复。根随后独立运行三个定向 Node 测试文件：helper 22/22、platform 7/7、ML 22/22，共 51/51，无失败或跳过；`npm run build --workspace personal-web` EXIT 0。
- 最终质量复核 QUALITY PASS：完整审查九个冻结文件，无 Critical、Important 或 Minor findings；独立定向测试 51/51 EXIT 0，未改文件。
- 修复前，receiver 敏感测试在 platform 6/7、ML 21/22 时真实 RED；普通函数调用后分别为 7/7、22/22。此证据验证的是浏览器 receiver 错误路径，不等于真实 Opik/Label Studio 端到端写入。
- 旧 dist 的 headless Chrome 基线使用独占 TEMP profile、随机 loopback 与合成 snapshot/SSE：检查 `1440×900`、`1024×768`、`768×900`、`390×844`、`1024×480` 时无横向溢出且 composer 可见，页签/抽屉/输入/轨迹有部分通过；`390×320` 长错误/草稿与侧栏裁切、深色按钮对比、`Illegal invocation` 均是失败证据。记录位于 `C:/Users/14290/AppData/Local/Temp/personal-agent-web-probe-423804ab43d24c3187adb72b76c0cefe/`，0 POST、0 外部请求、0 console error。它是旧 dist 的基线，不能证明本轮修复后的 GUI 行为。
- 修后新 dist 的真实 Chrome 合成 fixture EXIT 0，使用独占 profile 与随机 loopback：`GET /api/platforms/opik`、`GET /api/ml/status`、`GET /api/ml/datasets` 各一次且状态正常；两轮均为0 POST、0外部请求、0运行时异常、0 console错误。matrix覆盖`1440×900`、`1024×768`、`768×900`、`390×844`、`1024×480`，均无横向溢出，并检查页签、抽屉、长输入和轨迹。
- focused `390×320` 复验中，侧栏滚动后设置/主题可见并真实点击；错误高度97px、草稿200px，主区clientHeight 320px、scrollHeight 759px。从可见header用真实CDP滚轮后，主区scrollTop由0变439，发送/停止按钮在y=244–284可命中；停止状态来自合成running fixture，没有点击发送或停止。内层 transcript 的 `overscroll-behavior: contain` 会阻止在其底部滚动时把滚轮传给外层，短窗口仍需从header或主区自身滚动条操作外层主区。
- 核实过的390×844深色截图中，主按钮对比为8.15:1、hover为9.66:1；取色时只临时更改合成DOM的disabled状态，没有发送任务。早期一个文件名标成390×844的dark图实际来自768×900，最终证据使用尺寸已核实的补验图，不以旧文件名推断。
- 结果与截图：[完整验收报告](../validation/2026-12-04-web-ui/README.md)、[尺寸矩阵 JSON](../validation/2026-12-04-web-ui/matrix-evidence.json)、[低高度/主题 JSON](../validation/2026-12-04-web-ui/focused-evidence.json)、[桌面](../validation/2026-12-04-web-ui/desktop-synthetic.png)、[390×844深色](../validation/2026-12-04-web-ui/mobile-dark-synthetic.png)、[390×320发送区](../validation/2026-12-04-web-ui/short-window-send-synthetic.png)、[390×320停止区](../validation/2026-12-04-web-ui/short-window-stop-synthetic.png)。浏览器请求命中本机合成fixture，不是Pi、Opik或Label Studio生产服务；没有真实平台导出/导入、模型执行或点击发送/停止。

## 常见失败模式与限制

- 将原生 `fetch` 作为对象方法调用会带入错误 receiver；箭头函数 fake 会掩盖此问题。用显式检查 `this` 的普通函数覆盖浏览器语义。
- 对内层 transcript 使用 `overscroll-behavior: contain` 后，滚轮不会从其边界传递到外层主区；极短窗口里需要从header或主区自身滚动条进入外层滚动路径。
- `390×320` 等短视口的长错误、长草稿和侧栏列表会争用有限高度；只验证常规桌面与横向溢出不足以发现它。
- Web fixture 显示合成HTTP/SSE状态。没有执行生产平台 API、真实模型调用或 E1 评测；不得把合成fixture结果写成真实数据。

## 可学习点与可选练习

可沿一次 fetch 调用观察函数 receiver 如何随 `obj.method()` 与局部变量 `fn()` 改变，再写一个普通函数 fake 让错误在请求发出前稳定复现。可沿一个窄屏 Escape 事件跟踪 viewport/dialog 条件、helper 决策、抽屉 class/`aria-expanded` 和焦点恢复。可选练习：用新 dist 对比 `390×320` 与 `1024×480` 的滚动容器、composer 高度和深色按钮 computed contrast，并把结果与旧基线区分记录；这是自学选项，不是日课。
