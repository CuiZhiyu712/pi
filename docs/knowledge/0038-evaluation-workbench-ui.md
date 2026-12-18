# 0038：E1 评测工作台共享页面挂载

完成日期：2026-12-07。**状态：完成（本地 Web 挂接子模块；完整 E1 与真实平台端到端未完成）。** C 的三份共享页面源码、原浏览器证据和 CSS cascade 差异的窄复核均已通过 SOURCE SPEC、QUALITY。Sol已全文核卡并登记[知识索引](INDEX.md)，同步来源记录与路线图。

前置知识：[0009 Web 工作台](0009-web-workbench.md)、[0034 任务集发布预览与目标绑定](0034-evaluation-publication-consent.md)、[0035 E1 服务组合与安全 DTO](0035-evaluation-integration-facade.md)、[0036 E1 同源 HTTP 与宿主接入](0036-evaluation-http-host.md)、[0037 E1 浏览器 controller 与面板 mount](0037-evaluation-browser-panel.md)。实现计划：[C 阶段挂载计划](../superpowers/plans/2026-12-07-evaluation-workbench-mount.md)。验证索引：[C 阶段证据目录](../validation/2026-12-07-evaluation-workbench/README.md)。

## 解决的问题

0037 已提供可独立使用的 EvaluationPanelController 和 mountEvaluationPanel()，但共享工作台的 HTML 没有入口，用户不能从现有 Agent 页面访问评测面板。C 把这个模块接到现有页面导航和原生 dialog：添加侧栏入口、静态 dialog 壳与局部样式；一次性调用 B 的 mount 函数，由 B 创建业务 DOM 并管理自己的请求、草稿、运行与比较状态。

具体例子：用户在“Agent 评测”入口选择固定 dataset/version 后预检 snapshot，启动一次 run。若把这套状态塞进共享 client.ts，共享页面的 chat snapshot、SSE render、busy 标志和导航生命周期就会影响 E1；若再实现一份 selector、启动恢复或 polling controller，则会与 0037 的行为分叉。C 只提供壳和 mount 连接，E1 状态仍属于 B 的独立 controller。

## 核心概念与数据流

### 静态壳与一次性 mount

public/index.html 放侧栏按钮 #evaluation-open、原生 dialog #evaluation-dialog 和业务根容器 #evaluation-panel。共享 client.ts 在模块初始化时调用一次 mountEvaluationPanel(openDialog)，不放进聊天 SSE/render 循环。点击入口后，B 的 mount listener 先调用共享 openDialog(dialog.id)，再调用 controller.open() 读取配置、目录和历史。

    index.html: #evaluation-open
      → evaluation-client.ts: mountEvaluationPanel(openDialog) 注册 click listener
      → client.ts: openDialog("evaluation-dialog")
      → 关闭移动侧栏 + HTMLDialogElement.showModal()
      → controller.open() / refresh()
      → 同源 E1 API → 白名单 DTO 解码 → controller state
      → #evaluation-panel 内的 renderPanel()

静态 HTML 只表达可访问的标题、关闭按钮和内容根；buildPanel() 创建由 controller 驱动的业务 DOM。原生 dialog 的 close 和 cancel 事件通知 controller 关闭读取生命周期；关闭面板不会向服务端发送 run cancel。页面永久 dispose() 仍由 B 的 mount 返回值负责。

### 与 D1/D2、聊天和 DSH 样式的边界

C 沿用工作台已有侧栏按钮、openDialog(id)、showModal()、data-close 关闭绑定和主题 CSS 变量。D1 的 Agent 数据入口和 D2 的机器学习数据入口仍分别由原有 mount 管理；E1 复用相同外壳/主题，但不复用它们的业务 state。E1 不读共享 chat snapshot、SSE 连接、当前模型或 chat busy 标志，也不修改 D1/D2 请求。

评测样式限制在 .evaluation-* 局部选择器，沿用 DSH 的 surface、line、accent、danger 与 radius token。宽屏 modal 保持标题区可见、内容区滚动；窄屏将样本/结果列收为单列，长 ID、错误和输出换行。错误文字使用 `.evaluation-body .evaluation-error`，其特异性足以覆盖通用 `.settings-body p` muted 色规则；它只调整文字颜色选择器，不改变错误块的间距、背景或换行。测试动作仍由浏览器用户显式触发，打开 dialog 不会自动固定版本或启动 run。

### 读取与焦点

0037 的 renderPanel()/renderRunList() 在 controller 状态变更时更新内容，并复用既有 renderButtonListPreservingFocus() helper。C 的真实浏览器 supplement 监听 run-list DOM mutation，并把它与 run detail GET 的 response/loadingFinished 顺序对照，避免把“请求开始”或旧的 running 文本误当成轮询重绘完成。

## 设计取舍

- **复用 B mount，而不是把 controller 搬进共享 client。** 静态 shell 保持薄，sessionStorage、固定 snapshot、手工任务集、未知 publish 结果、启动恢复、run actions 和 comparison 继续由 0037 的 controller 管理。
- **沿用原生 dialog 和已有共享 opener。** openDialog() 统一关闭移动侧栏并调用 showModal()；B 自己监听 dialog close/cancel，共享 client 不猜 E1 的关闭行为。
- **E1 状态与聊天运行状态分开。** 聊天生成状态不代表独立评测任务状态，聊天 SSE 重绘不能重置评测表单或轮询。
- **沿用页面主题 token 和 B 的稳定 class。** C 只增加 CSS，不改 B DOM 协议、DTO 或服务端。
- **以真实浏览器补足 fake DOM 的边界。** B 的 fake DOM 不实现真实焦点、布局或 pointer hit test；实际滚动、命中和事件需在浏览器 fixture 中观察。

## 真实源码路径与关键符号

| 路径 | 本模块涉及的内容 |
|---|---|
| [client.ts](../../packages/personal-web/src/client.ts) | 顶层导入 mountEvaluationPanel；在 mountMlPanel(openDialog) 后只调用一次；openDialog(id) 调用 closeSidebar() 与 showModal()。共享聊天 snapshot、SSE render 不包含 E1 状态。 |
| [index.html](../../packages/personal-web/public/index.html) | #evaluation-open 侧栏入口；#evaluation-dialog、#evaluation-title、data-close="evaluation-dialog" 和 #evaluation-panel 静态壳。 |
| [styles.css](../../packages/personal-web/public/styles.css) | .evaluation-modal、.evaluation-panel、结果滚动区与 @media 窄屏规则；沿用 DSH 主题 token。 |
| [evaluation-client.ts](../../packages/personal-web/src/evaluation-client.ts) | B 所有；导出 mountEvaluationPanel(open)，绑定 click/open、close/cancel 和各操作 listener；调用 buildPanel()、renderPanel()、renderRunList()。C 没改此文件。 |
| [ml-client.ts](../../packages/personal-web/src/ml-client.ts) | D2 sibling；导出 mountMlPanel() 与 renderButtonListPreservingFocus()，是 E1 run-list 保留 item focus 的共享 helper 来源。C 没改此文件。 |
| [evaluation-client.test.ts](../../packages/personal-web/test/evaluation-client.test.ts) | B 的 faux fetch/storage/fake DOM 定向测试。C 没改测试文件；这些测试不能替代真实浏览器布局或焦点证据。 |

## 验证记录与来源

### C 作者执行

- C 唯一作者只修改三个共享页面文件：client.ts、public/index.html、public/styles.css。没有改 B 的 evaluation-client.ts/test、server、DTO、facade、ML 模块或依赖。
- 完整 npm run check 是 exec session 17476，exit 0。Biome 将 packages/personal-web/src/client.ts 格式化；作者随后完整复读三个目标文件。npm run build --workspace personal-web 在首次 exec 内 exit 0，没有延续 command session。
- Browser control 初始化曾返回 Trusted RPC service is not configured: browser；按该任务授权的隔离 fallback，使用已安装的 Google Chrome、新 profile、随机 loopback faux HTTP/SSE fixture 和实际 dist/public。没有使用用户浏览器 profile，也没有读取用户 key/env。
- 原完整浏览器流程为 exec session 97333，exit 0，覆盖 1440×900、390×844 暗色和 390×320；也检查 D1/D2 旧 dialog、固定版本、手工任务集、显式空答案、未知发布结果、比较、长文本、键盘与 Escape。原 fixture 日志有 57 条 API/fixture 记录，不包括静态资源；浏览器唯一 origin 为 http://127.0.0.1:51467，runtime exception 0，唯一预期失败为 GET /api/evaluations/catalog 503。
- 原浏览器流程确认 390×844 下从 menu 打开入口后按 Escape 会把焦点还给可见 #menu-toggle；原桌面关闭测试焦点回到 #evaluation-open。针对刷新中被禁用的 refresh button，曾观察到重绘后焦点离开；它不属于 run-list 自然 polling 保焦合同，且与 B controller 和 ML sibling 的 disabled 策略一致。
- 原始 C SOURCE SPEC 由 `luna_max_evaluation_http_spec` 执行；补证经该审查者最终窄复核 PASS。root 独立重读 supplement JSON、查看短屏 start/close 截图、复核源码/dist/B SHA，没有冒称为 SOURCE SPEC 作者，也没有重跑 check/build/browser。原始完整 QUALITY 随后通过。

### 补充真实浏览器证据

初始 SOURCE SPEC 没有提出 C 源码缺陷，但指出两项证据不足：原关闭等待为 1800 ms，短于 2000 ms 自然 poll 周期；390×320 只检查有滚动区和关闭按钮矩形，没有滚动到主要操作或用真实鼠标证明其可达。因此不能从原观察断言“关闭后一定停止 polling”，也不能从 DOM .click() 断言窄屏按钮可操作。

补测使用新的 fixture http://127.0.0.1:50767、Chrome 隔离 profile，并以 about:blank 启动；先启用 Page、Runtime、Log、Network，再执行 Page.navigate()。fixture 实际 publicRoot 参数的绝对路径和启动值记录在 supplement-fixture-start.json。其服务根是 packages/personal-web/dist/public。本机 HTTP 响应字节与 frozen dist 比对如下：

| HTTP 路径 | SHA-256 |
|---|---|
| /index.html | 4496F0B17BBA196B29C2CB3863A4A44771AC1D95B14D5B8BAB4DF11AAE213960 |
| /styles.css | 3BCEF4678F179577E5D6C4492A8ADAEB0875B1251AAFBFE88DC9699C4332C6F8 |
| /client.js | 2FC30D835CC5E36AB911D3EA2C27602A8A37308CF287E7F4B682C593662D9BDC |

最终补测 driver 命令 exit 0，没有 continuation session；Chrome 子进程 exit 0。第一轮补测页面断言与 JSON/截图均完成，但 driver 最后输出摘要时因 closedWait 变量拼写错误（正确变量为 closeWait）退出 1；这是 harness 错误，不是页面或产品失败。修正后第二轮用新端口和新 profile 重跑。

- **窄屏滚动：** 390×320 暗色 viewport 下发送 13 次 CDP mouseWheel，.evaluation-body.scrollTop 从 0 到 1690。启动按钮在 viewport/body clip 内，命中点约 (106, 236.15)，elementFromPoint 命中启用的 .evaluation-start；mouseMoved/mousePressed/mouseReleased 后只出现一次 faux POST /api/evaluations/runs。
- **自然 poll 与重绘：** 详情 GET 间隔 2013 ms，读取计数从 2 到 3。一次性 MutationObserver 收到真实 run-list mutation；CDP event 顺序为 request 148、response 151、loadingFinished 153、mutation witness 154。焦点 data-list-item-id 前后都为 01848c62-b604-4c17-8399-40aa439cddcb:open。
- **关闭等待：** 本次先在桌面打开 dialog，再把已打开页面缩到 390×320。原生 close 按钮 rect 和 elementFromPoint 命中检查通过，并使用实际鼠标事件点击。dialog 关闭后等待 2604 ms；详情 GET 保持 3→3，cancel POST 为 0。随后桌面重开并显示完成输出。
- **该物理关闭路径没有证明焦点恢复。** supplement 记录关闭后的 document.activeElement.id 为空，因为流程是桌面打开后再缩至窄屏。不能把 390×844 的 Escape→menu 结果外推到这次窄屏物理 X 点击。
- 浏览器 HTTP origin 只有该随机 loopback origin；CSP 的 default/script/style/connect 限为 self。新 fixture 记录 23 条 API/fixture 请求；这些日志不含静态资源，不能与原 57 条相加当作全网络请求数。唯一失败响应为预设的 catalog 503；预期 console error 1，unexpected console error 0，runtime exception 0。
- fixture session 39523 经自有小命令发送 SIGTERM 后已退出，PID 8924 和端口 50767 均不再运行/监听。小命令 exit 0；统一 exec session 返回 exit 1 是信号结束状态，不是浏览器断言失败。Chrome PID 23572 exit 0。Chrome profile 保留；此前递归删除曾被工具策略拒绝，按 root 指令没有换方式重试删除。自有 fixture 和 Chrome 已退出；用户已有产品服务未被本次启动、停止或替换。

补测摘要与原始观测：[补测摘要](../validation/2026-12-07-evaluation-workbench/supplement-summary.md)、[最终 JSON](../validation/2026-12-07-evaluation-workbench/supplement-final-evidence.json)、[补测 README](../validation/2026-12-07-evaluation-workbench/README.md)。原 57 与补测 23 是两个独立 fixture/API 日志，不代表全网络计数。

### 首轮冻结文件 SHA-256（CSS cascade 修正前历史快照）

| 文件 | SHA-256 |
|---|---|
| packages/personal-web/src/client.ts | 7165755B6428468D2ED989A85AF60DEF48DF1180E226BC9D33621B1EE1614157 |
| packages/personal-web/public/index.html | 4496F0B17BBA196B29C2CB3863A4A44771AC1D95B14D5B8BAB4DF11AAE213960 |
| packages/personal-web/public/styles.css | 3BCEF4678F179577E5D6C4492A8ADAEB0875B1251AAFBFE88DC9699C4332C6F8 |
| packages/personal-web/dist/public/client.js | 2FC30D835CC5E36AB911D3EA2C27602A8A37308CF287E7F4B682C593662D9BDC |
| packages/personal-web/dist/public/index.html | 4496F0B17BBA196B29C2CB3863A4A44771AC1D95B14D5B8BAB4DF11AAE213960 |
| packages/personal-web/dist/public/styles.css | 3BCEF4678F179577E5D6C4492A8ADAEB0875B1251AAFBFE88DC9699C4332C6F8 |
| packages/personal-web/src/evaluation-client.ts | F4C333FFD0BDE76B444D8B54A6933C113241DF011AF7A9C8F2A0C5D58E2FDB38 |
| packages/personal-web/test/evaluation-client.test.ts | B18BEC33F55EFC430E6C05B3AEC3CE1F30B67BF0531C87486F947BB63D6C1C27 |

B 的 evaluation-client.test.ts 在 B 阶段由其作者以 faux provider/DOM 跑过 19/19；B 的完整 check session 41222 exit 0。C 的完整 check/build 与 B 的定向测试是不同作者、不同证据，不要混写。

## 常见失败模式

- 把 mountEvaluationPanel() 放进聊天 render() 或 SSE 回调：每次聊天快照都可能重复注册 listener、清空 panel、重新创建 controller。它只应在页面模块初始化时挂一次。
- 让 E1 读取聊天 snapshot 或 pending：聊天生成状态不代表独立评测任务状态，会产生意外耦合。
- 从同源 fetch 返回就直接信任评测 DTO：同源不是 DTO 校验；解析与状态由 0037 的 trust-boundary parser 负责。
- 将关闭 dialog 解释为取消 run：close 只终止面板的读取/poll timer；cancel 是另外一个显式服务器动作。
- 用 fake DOM 或 .click() 代替窄屏操作证据：它们不证明滚动可达、真实 hit target、屏幕几何或 pointer dispatch。
- 把 2013 ms 的记录说成准确的固定定时保证：它是本次真实 fixture 中观察到的轮询间隔；设计是响应完成后调度下一次读取。
- 把 physical close supplement 说成焦点恢复通过：该路径关闭后 activeElement ID 为空；只有原 390×844 Escape 返回 menu 的焦点有证据。
- 把 57 和 23 相加或称为全部 HTTP 请求：两者是不同 run 的 fixture API/fixture 日志，不包含静态资源；CDP 网络事件单独确认 origin 和初始资源。
- 把预设 fixture 503 说成产品故障，或把 attempt-01 driver 摘要错误说成产品失败：这是预期响应/测试 harness 历史，分别有错误路径和修正后 run 的独立证据。
- 将本地 Web 挂接子模块验收通过扩大成完整 E1 完成：真实 Pi/provider、真实 Opik/Label Studio 业务写入、停服恢复、断电恢复和完整 E1 尚未验证。

## 可学习点与可选练习

可沿 client.ts 中 mountEvaluationPanel(openDialog) 与 openDialog() 两处观察共享 shell 怎样复用 B 的生命周期；再从 evaluation-client.ts 追踪按钮 click → controller.open() → API read → renderPanel()。这能区分“框架接入”与“业务 controller”的职责。

可选练习（不作为本项目继续开发或验收前置条件）：

1. 画出 sidebar click 到 showModal()、controller.open()、同源 GET 和第一次 render 的时序，标出哪些状态属于 shared chat、哪些属于 E1。
2. 用一次短屏 natural poll 的真实记录画出 timer → GET → loadingFinished → DOM mutation → focus restore；解释为什么仅看到请求开始不够。
3. 对比关闭 dialog 和点击 run cancel：列出两者分别停止的客户端/服务器动作，并指出哪一个会发送 POST。
4. 把 data-list-item-id 焦点观察同 .evaluation-body.scrollTop、elementFromPoint 和 mouse events 区分为 DOM identity、布局和输入三类证据。

本卡用于工程/学习聊天交接，不向用户布置日课。CSS 增量 SOURCE SPEC 与 QUALITY 已最终 PASS；本地 Web 挂接子模块验收完成。root 统一更新 INDEX、来源记录和 ROADMAP；完整 E1 与真实平台/服务范围仍未验。

## CSS danger 色级联窄补测

原 QUALITY 没有阻断实现，但指出 `.settings-body p` 的特异性高于原 `.evaluation-error`，使浅色错误文字实际呈 muted 灰色。C 作者只把 `packages/personal-web/public/styles.css` 中 `.evaluation-error` 改为 `.evaluation-body .evaluation-error`，其余声明、布局和换行保持不动。原 SOURCE SPEC 审查者与 QUALITY 审查者均已对这个一行差异窄复核 PASS。

- **RED：** 冻结旧 dist 的 390×320 浅色浏览器中，长错误 computed color 为 `rgb(102, 112, 126)`，同页独立 `var(--danger)` sentinel 为 `rgb(173, 81, 72)`，不相等。使用自有 loopback fixture 和新隔离 Chrome profile，访问唯一 origin `http://127.0.0.1:54621`。
- **GREEN：** 新 dist 的浅色错误与 sentinel 均为 `rgb(173, 81, 72)`，暗色均为 `rgb(239, 166, 157)`。两种主题下 669 字错误样本的 padding、换行、字体/行高、错误区域几何及页面横向宽度与 RED 几何基线相同；无横向溢出。背景按主题变化：浅色与 RED 一致为 `rgb(255, 242, 240)`，暗色为 `rgb(59, 41, 40)`。唯一预设失败响应是 fixture `GET /api/evaluations/catalog` 503，runtime errors 和 unexpected console errors 均为 0。
- fixture publicRoot 启动参数和解析结果都为 `D:\Python_Projects\Agent\packages\personal-web\dist\public`。Chrome 以 `about:blank` 启动，导航前启用 Network；实际 HTTP 的 `/index.html`、`/styles.css`、`/client.js` SHA 与被测 dist 字节相同。浏览器只有各自随机 loopback origin，CSP 限制 self 资源/连接。
- 完整 `npm run check` exec session 83910 exit 0；Biome 检查 2899 个文件，没有格式修改。`npm run build --workspace personal-web` exit 0，无延续 session。红、绿 runner 和 Chrome 均 exit 0；fixture 经自有 helper 发 SIGTERM 后退出，统一 fixture exec session 的 exit 1 表示信号结束，不是测试失败。两个 fixture 端口均无监听；Chrome profile 保留，没有尝试删除。用户已有服务没有被本次启动、停止或替换。
- 最新 CSS source/dist SHA 均为 `8CD5B53210F0BCDE665593AF0824737C88F8075F50631E4D396D94A3122192EE`。其余 C source/dist/B hashes 不变。root 在内存反向替换 selector 后计算 UTF-8 SHA，精确回到先前 CSS `3BCEF4678F179577E5D6C4492A8ADAEB0875B1251AAFBFE88DC9699C4332C6F8`，确认只有 selector 差异。
- 红绿 JSON、HTTP/source/dist SHA、命令状态和全部新归档副本哈希见[验证目录 README](../validation/2026-12-07-evaluation-workbench/README.md)。18 份新 color 文件的 TEMP→归档 hash 为 18/18；先前 24 份证据副本重新对照正确 TEMP 原件为 24/24。旧截图、JSON、日志和摘要没有覆盖。

## 未验证范围

本次没有启动、重启或替换用户已有 personal-web 服务；没有连接真实 Pi、provider、模型、Opik 或 Label Studio；没有真实平台写入/对账、付费调用、用户 profile/key 读取、停服/断电恢复或完整 E1 端到端验收。以上不由本地 Web 挂接子模块验收隐含通过。
