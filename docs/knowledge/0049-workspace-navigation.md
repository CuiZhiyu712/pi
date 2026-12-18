# 0049：工作空间导航与页面生命周期

状态：**源码实现与必要检查已通过，浏览器操作待验收。** 独立 SOURCE SPEC 复审及主对话质量核查已完成；按用户要求不再派第二名独立审阅者。本文不登记完整模块完成日期。最终整合记录见[源码交付记录](../validation/2026-12-12-mlflow-web-handoff/README.md)。

记录日期：2026-12-12。设计与实施记录见[工作空间导航设计](../superpowers/specs/2026-12-12-workspace-navigation-design.md)和[实施计划](../superpowers/plans/2026-12-12-workspace-navigation.md)。

前置知识：0009 Web 工作台、0023 响应式交互、0047 ML 本地评测面板；HTML/CSS、TypeScript DOM、Promise 生命周期。

## 解决的问题

旧侧栏底部固定的五个功能按钮挤占最近会话列表高度；功能页面用 modal 打开时会遮住工作区，也让数据与评测入口混在一起。本模块把入口拆为左侧窄功能栏、独立会话栏和主内容区：对话是默认主页，Agent/ML 数据与 Agent/ML 评测分别有独立页面，路线图和设置靠下。最近会话列表在会话栏剩余高度内独立滚动。

切换页面只隐藏和显示已挂载的页面，不重新创建对话、输入框、轨迹或控制器。选择最近会话或新建会话成功后会回到对话页。窄屏时两列导航收起为无背景遮罩的抽屉，主内容占满宽度；只有 rename、branch、compact 仍使用对话框。

## 核心概念与数据流

- **显式页面联合类型：** `workspacePages` 是静态页面名清单，`WorkspacePage` 从清单派生。`data-page` 是来自静态 HTML 的 DOM 字符串，在进入类型化路由前由 `isWorkspacePage()` 校验。
- **路由和生命周期分离：** `WorkspaceNavigation.navigate()` 负责切换状态和调用旧页/新页生命周期；`renderWorkspacePage()` 只切换 DOM `hidden`、主区页面标记和按钮 `aria-current`。点当前页是 no-op。
- **保留挂载状态：** 所有页面及控制器一次挂载并保持存活。对话 textarea、会话 DOM、轨迹 DOM 和 SSE snapshot 流不会因切页被替换；返回对话页时按当前 tab 再渲染消息或轨迹。
- **进入时刷新、离开时停读：** Agent/ML 数据页面通过 `activate()` 刷新。Agent 评测复用 controller 的 `open()` / `close()`。ML 评测 `deactivate()` 使进行中的读取失效，但不取消已经开始的评测 POST；MLflow `deactivate()` 仅停止可重读的status GET，正在执行的动作继续。显式取消或销毁才会中止动作等待并保留恢复身份。
- **页面返回由成功结果驱动：** 最近会话选择或新会话 POST 成功后调用 `returnToConversation()`；失败时留在当前功能页面。

页面首次显示的主要顺序为：

```text
mount controllers once
  → WorkspaceNavigation starts at conversation
  → navigate(destination)
  → old page deactivate
  → update current page
  → render hidden/aria-current state
  → destination activate
```

主区变更不会销毁正在运行的对话任务。平台和评测面板的读取生命周期独立于 Pi 的会话/SSE 生命周期。

## 设计取舍

- 用 `hidden` 保留页面，而不是卸载并重建面板，避免丢失草稿、滚动位置、轨迹选择与未完成操作状态。
- 用窄的页面生命周期回调复用现有控制器；不新建 SPA 路由器，也不把每个请求绑到导航层。
- 页面进入才刷新平台/ML数据，减少无关读取。离开页面只停止允许停止的读取；不得把浏览器请求取消误认为服务端评测已取消。
- 窄屏抽屉不使用页面遮罩，因此主内容和关闭控制仍由页面布局管理；桌面则常驻三列导航。
- 功能入口显示可读文字并更新 `aria-current`，不依赖用户猜测图标含义。

## 真实源码路径与关键符号

| 文件 | 符号与职责 |
| --- | --- |
| [workspace-navigation.ts](../../packages/personal-web/src/workspace-navigation.ts) | `workspacePages` / `WorkspacePage` 定义页面；`WorkspacePageLifecycle` 和 `WorkspacePageLifecycles` 定义窄生命周期接口；`isWorkspacePage()` 校验 DOM 页面名；`WorkspaceNavigation.navigate()` 按 deactivate → view callback → activate 顺序切换页面，同页不重复操作。 |
| [client.ts](../../packages/personal-web/src/client.ts) | 创建 panels 和路由；`renderWorkspacePage()` 更新可见页面与 `aria-current`；`returnToConversation()` 在会话操作成功后回到对话；`renderMessages()` / `renderTrace()` 在 SSE snapshot 与视图切换后更新当前对话视图；ML evaluation 路由桥同时调用本地评测与 MLflow 的 `activate()` / `deactivate()`。 |
| [platform-client.ts](../../packages/personal-web/src/platform-client.ts) | `mountPlatformPanel()` 返回 `activate()`，在 Agent 数据页进入时刷新平台状态。 |
| [ml-client.ts](../../packages/personal-web/src/ml-client.ts) | `mountMlPanel()` 返回 `activate()` / `refresh()`，在 ML 数据页进入时刷新。 |
| [evaluation-client.ts](../../packages/personal-web/src/evaluation-client.ts) | `mountEvaluationPanel()` 将既有 E1 controller 的打开/关闭流程暴露为页面生命周期。 |
| [ml-evaluation-client.ts](../../packages/personal-web/src/ml-evaluation-client.ts) | `mountMlEvaluationPanel()` 暴露 `activate()`、`deactivate()`、`currentRun()` 和 `readRun()`；页面离开时使 GET 读取失效，不取消评测 POST。 |
| [mlflow-client.ts](../../packages/personal-web/src/mlflow-client.ts) | `mountMlflowPanel()` 接收本地结果读取 bridge，暴露更新和 activate/deactivate/dispose；进入 ML 评测页时读取配置，隐藏页面仅取消status读取，不取消动作；返回不重发。 |
| [public/index.html](../../packages/personal-web/public/index.html) | 功能 rail、会话栏、`#main-workspace`、各 `data-workspace-page` 页面与保留的三个确认 dialog；MLflow panel 位于 ML 评测页中。 |
| [public/styles.css](../../packages/personal-web/public/styles.css) | `.feature-rail`、`.main-workspace`、`.workspace-pages`、`.workspace-page` 定义三列与滚动；紧凑断点下两列导航折叠为抽屉，主内容铺满视口。 |
| [workspace-navigation.test.ts](../../packages/personal-web/test/workspace-navigation.test.ts) | 验证静态页面/按钮与允许的 dialog、默认页面、切换生命周期顺序和同页 no-op。 |

## 已执行验证与结果

以下最终定向测试均在 Biome 格式化后的源码上执行，工作目录为 `packages/personal-web`；每个 raw 目录保留 stdout、stderr 和 exit code：

- `node --test test/workspace-navigation.test.ts`：4/4 通过，exit 0；raw 为 `docs/validation/2026-12-12-workspace-navigation/raw/workspace-navigation-post-check.stdout.txt`、`workspace-navigation-post-check.stderr.txt`、`workspace-navigation-post-check.exit-code.txt`。
- `node --test test/evaluation-client.test.ts`：19/19 通过，exit 0；raw 为 `docs/validation/2026-12-12-workspace-navigation/raw/evaluation-client-post-check.stdout.txt`、`evaluation-client-post-check.stderr.txt`、`evaluation-client-post-check.exit-code.txt`。
- `node --test test/ml-client.test.ts`：22/22 通过，exit 0；raw 为 `docs/validation/2026-12-12-workspace-navigation/raw/ml-client-post-check.stdout.txt`、`ml-client-post-check.stderr.txt`、`ml-client-post-check.exit-code.txt`。
- `npm run check`：全仓检查 exit 0；Biome 检查 2929 个文件、36 秒、没有格式修改，后续依赖、TypeScript、入口图和 browser-smoke 检查完成。完整 raw 为 `docs/validation/2026-12-12-workspace-navigation/raw/npm-run-check-final.stdout.txt`、`npm-run-check-final.stderr.txt`、`npm-run-check-final.exit-code.txt`。stderr 含 npm 对既有 `min-release-age` 配置的 warning。
- `npm run build --workspace=personal-web`：exit 0；完整 raw 为 `docs/validation/2026-12-12-workspace-navigation/raw/personal-web-build.stdout.txt`、`personal-web-build.stderr.txt`、`personal-web-build.exit-code.txt`。
- 并行 MLflow 接线模块另有 20/20 定向测试及修复 DTO `stage: "intent"` 后的 server test 2/2；其源文件/知识文档 SHA 清单在 `TEMP/task-mlflow-web-wiring-20261212/source-hashes.txt`。最终全仓 check 和 personal-web build 在这项修复、Biome 格式化及 SHA 冻结之后执行。

没有运行 `npm test`、旧 E1 harness、完整浏览器验收、真实外部平台请求或真实模型请求。因此本卡的检查结果证明源码和定向测试及构建链通过，不证明不同屏幕尺寸的完整实际交互已验收。

## 常见失败模式

- **切页时卸载页面 DOM：** textarea 草稿、选择状态、滚动位置或正在运行的对话 UI 会丢失；页面应常驻并只切换可见性。
- **遗漏生命周期调用：** 页面能显示但不会刷新；或离页后的迟到读取错误覆盖新状态。进入/离开页面要按 panel 的语义调用生命周期。
- **离页时取消评测 POST：** 浏览器停止等待不代表本地服务没有保存结果；本地 ML 评测的 deactivate 只使读取失效，不取消运行。
- **会话操作无论成功与否都切回对话：** 用户会在失败后失去当前页面上下文；返回动作应放在已确认成功分支中。
- **窄屏使用背景遮罩：** 遮罩会挡住主内容，与此页面导航的无背景遮罩约定冲突。
- **只测常规桌面尺寸：** 三列宽度、最近会话独立滚动和窄屏抽屉需要实际 viewport 检查；当前仅有静态 DOM 与 controller 定向测试。
- **把 `hidden` 当成组件销毁：** 页面仍挂载，后台 snapshot 渲染需要考虑当前活动视图；对话页显示时才刷新当前的消息或轨迹视图。

## 学习要点与可选练习

可沿 `WorkspaceNavigation.navigate()` 读出切页的同步顺序，再与 `client.ts` 的 ML 生命周期桥对照，说明导航状态更新与异步数据读取为何分开。可比较 Agent 评测的 `close()`、ML 评测的 `deactivate()` 与 MLflow 的 `deactivate()`，逐项解释页面隐藏时哪些工作停止、哪些服务端运行继续。

可选练习（未执行，不是工程继续条件）：

1. 为一次从 ML 数据页到 ML 评测页的导航画出 controller 生命周期调用顺序。
2. 设计一个假的 deferred GET：离开页面后让旧响应返回，说明 generation/abort 边界如何防止旧页面响应覆盖当前选择。
3. 用浏览器检查桌面三列与窄屏抽屉的滚动区域、焦点和草稿保留，并把结果保存到独立证据目录。

## 待完成项

- 独立 SOURCE SPEC 与主对话质量核查已完成；后者按用户要求直接执行，不是第二名独立审阅者的结论。
- 全面浏览器 viewport 与实际交互验收留待另行分配；当前任务明确没有运行浏览器 harness。
- 本卡和0048均已同步最终实现及证据；完整操作验收尚未执行，不登记完整模块完成日期。
