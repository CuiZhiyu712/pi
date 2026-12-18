# 0009：DSH 风格 Web 工作台与 Pi 接入

日期：2026-11-30（Asia/Shanghai）。状态：已实现；接口、构建、真实模型和只读工具链已验证。2026-12-04本地响应式/交互子模块（0023）已通过真实Chrome合成fixture验收；2026-12-12当前批准构建的Pi SDK + faux provider聊天浏览器子路径已验收。完整Web GUI/M2与Opik/Label Studio平台操作仍待端到端验收；完整验收日期：—。前置：0001、HTTP/异步事件、TypeScript 基础。

2026-12-01更新：M2增加明确运行状态、sidecar恢复、分支/fork/压缩入口、Projection.reconcile和同会话投影重建。新的行为与验证以 [0004](0004-session-reliability.md)、[0006](0006-trace-projection.md) 为准；下述33项为W1历史验收记录。

2026-12-04界面完善增补：按用户“先并行完善Web、再完整性测试”调整优先级。两位实现者只修改九个`packages/personal-web`文件：`public/index.html/styles.css`、`src/client.ts/client-helpers.ts/platform-client.ts/ml-client.ts`和`test/client-helpers.test.ts/platform-client.test.ts/ml-client.test.ts`。新增统一浅/深色样式、900px导航抽屉及窄屏轨迹详情覆盖层，重排Opik/Label Studio独立流程面板；保留原ID/tag、真实数据、完整JSON预览和显式确认。`wireRovingTabNavigation()`、`setRovingTabState()`、`connectTabPanel()`处理页签键盘/ARIA；`setSidebarOpen()`、`shouldDismissSidebar()`同步抽屉与Escape边界；`syncComposerHeight()`按内容限制最高200px，下限交CSS处理。主客户端在输入、建议和草稿变化时调用，不改SSE/草稿提交协议。平台与ML controller另把保存的`fetch` transport改为普通局部函数调用，修复原生fetch receiver错误，不改接口、预览或确认协议。

本轮根完整`npm run check` session78014 exit0（2,870文件/45秒/Fixed2，客户端与测试格式整理；既有npm配置warnings保留）；随后根独立`node --test packages/personal-web/test/client-helpers.test.ts`22/22、0失败/跳过，`npm run build --workspace personal-web`exit0并生成dist。这些为必要的本轮变更检查，非完整项目/真实平台验收。实现者报告44px低窗口输入高度在旧固定58px下限先RED后GREEN；测试mock须保持自身可写结构，在调用边界转换DOM类型，不能写真实DOM只读`scrollHeight`。原2026-11-30的33项与真实模型记录保持历史含义，不由本轮数字替换。
最终根完整`npm run check` session16050 exit0（2,870 files/44秒/无格式修复），三项定向测试独立51/51（helpers22、platform7、ML22，0失败/跳过），`npm run build --workspace personal-web` exit0。B交互规格22/22、fetch修复规格29/29，A低高度/对比静态规格均PASS；最终quality review PASS，九文件无Critical/Important/Minor findings。此前session78014与22项helper测试是本轮较早检查，保留为阶段记录。原2026-11-30的33项与真实模型记录保持历史含义，不由本轮数字替换。

Browser插件Trusted RPC未配置；隔离headless Chrome与本机随机loopback合成fixture的新dist复验EXIT 0。三个状态GET（Opik、ML status、ML datasets）各一次且正常；两轮0 POST/外部请求/console或runtime error。1440×900、1024×768、768×900、390×844、1024×480均无横向溢出，并检查页签、抽屉、长输入和轨迹。390×320长错误97px、草稿200px、主区320/759px；从header滚轮使scrollTop 0→439后，发送/停止控件在y=244–284可命中，但没有点击或发送任务。transcript底部的overscroll contain不驱动外层，外层可从header或自身滚动条操作。侧栏设置/主题按钮实际可点击；正确尺寸的390×844深色图正常/hover对比8.15:1/9.66:1。最终质量审查PASS。此fixture未连接真实Pi/Opik/Label Studio，也未执行真实模型或平台导出/导入。整体交接见[本地浏览器验收报告](../validation/2026-12-04-web-ui/README.md)及[0023](0023-web-responsive-interaction.md)；0009整体完成日期仍留空。恢复步骤见[检查点](../PROJECT-CHECKPOINT.md)，范围见[界面计划](../superpowers/plans/2026-12-04-web-interface-polish.md)。

## 解决的问题

为个人 coding agent 增加可长期迭代的图形工作台：从真实 Pi 会话生成对话与轨迹，支持模型选择、发送与停止，在同一处检查工具参数、结果、错误和实际指标。TUI 保留，前端不另造一套 agent loop。

## 核心概念

- SDK host：Node 进程直接调用 Pi 会话 API，复用模型、工具与 JSONL 持久化。Node 环境上游推荐 SDK；此次未另造 RPC 协议。
- snapshot/DTO：服务器把 SDK 对象转换为浏览器所需的普通数据；仅返回模型 provider/id/name，排除认证头和密钥。
- SSE：浏览器建立单向事件流，服务器用 `event: state` 推送 snapshot；命令通过独立 HTTP POST 发出，因此长生成不阻塞取消。
- 版本标记：每个服务实例有独立 epoch，每次发布状态递增 revision。浏览器先拒绝旧版本再更新任何状态；重启后的新 epoch 由 SSE 首帧接管，迟到的旧 HTTP 响应不能把完成状态改回执行中。
- projection：把消息、工具和事件转换为只读轨迹。用户轮次不等于 agent loop 的 turn；工具按 toolCallId 关联。
- 同源与 loopback：只接受本机 Host 和同源浏览器请求，避免其他站点驱动本地 agent。它不是操作系统 sandbox。

## 数据流

浏览器输入 → POST /api/prompt → WorkbenchService 同步占用运行状态 → Pi AgentSession.prompt 后台执行 → SDK message/tool/settled 事件 → Projection → SSE snapshot → 对话/轨迹/检查器。

模型调用结束之后才确定执行是否成功；HTTP200 只代表 prompt 接受。provider 错误有时由 SDK 返回失败消息而不抛异常，因此 settle 时也要检查 stopReason 和 errorMessage。

恢复路径：列举当前 cwd 的原生会话 → 用列表中 ID 选中 → SessionManager.open → 重建当前会话上下文的消息/轨迹。M2现增加自动恢复最后保存会话与选中分支，基础压缩/分支回归已接入；仍只显示最近500条轨迹，完整历史分页属于后续M4。

## 真实源码路径与关键符号

| 文件（相对仓库根） | 符号与职责 |
| --- | --- |
| packages/personal-web/src/shared.ts | WorkbenchSnapshot、TraceRecord 等浏览器 DTO |
| packages/personal-web/src/service.ts | WorkbenchService.create/snapshot/prompt/abort/newSession/selectSession/setModel；固定 cwd/profile 和只读工具 |
| packages/personal-web/src/projection.ts | Projection.apply/rebuild；消息与工具记录投影、真实耗时、usage、错误 |
| packages/personal-web/src/errors.ts | redactDiagnostic、safeError；错误跨 HTTP 前脱敏 |
| packages/personal-web/src/server.ts | startServer；HTTP/SSE、同源/Host/body/静态路径边界、CLI 密钥文件读取 |
| packages/personal-web/src/client.ts | API/SSE、会话/输入/轨迹/检查器、主题与抽屉、异步状态展示 |
| packages/personal-web/src/client-helpers.ts | selectSnapshot、settleDraft、filterTrace、conversationOrder、formatDuration、formatTokens、shouldSubmit；可独立测试的表现规则 |
| packages/personal-web/src/roadmap.ts | roadmap；界面路线图，与 docs/ROADMAP.md 同批维护 |
| packages/personal-web/public/index.html、styles.css | 自己的浅色工作台布局和响应式样式 |
| packages/personal-web/build.mjs | 已有固定 esbuild 打包客户端，复制静态资源 |

上游复用：packages/coding-agent/src/core/sdk.ts 的 createAgentSession，session-manager.ts 的 SessionManager，model-runtime.ts 的 ModelRuntime，agent-session.ts 的 AgentSession。原有 agent loop/provider/TUI 未改写。

## 设计取舍

本地 Node HTTP + TypeScript DOM/CSS，复用已有 esbuild，不新增 React 或桌面壳依赖。样式借鉴 DSH 的侧栏、页签、轮次记录和右侧检查器，使用自己的品牌及样式，没有复制 DSH 代码或 logo。

Web 仅启用 read/grep/find/ls，关闭扩展、技能和 MCP 自动发现。只读是工具集合限制，路径读取尚未实施 workspace sandbox；写入和命令审批后续单独验收。

密钥文件由用户显式指定，服务器读取恰好一个 sk-... 后仅设置当前进程 DeepSeek 环境变量。没有把用户密钥放入代码、浏览器或 Git；错误进行脱敏。启动时从实际可用 DeepSeek 模型目录选择 Flash 优先，恢复会话保留其原模型。

## 已执行验证与结果

- 新包固定依赖 Pi1.7.0 和已存在的 esbuild0.28.2，锁文件只加入 workspace，不升级原有依赖；保留 Linux optional 包的 libc 元数据。
- `npm run build --workspace personal-web` exit0；TypeScript 及浏览器 bundle 生成成功。
- `npm run check` exit0，完整检查2809文件，自动格式化3个新增源码文件；上游 npm11 的 min-release-age 配置提示仍存在，未当作发布时间策略已生效。
- 最终后端12项、客户端12项以及原 M1 九项回归共33项全部通过，无跳过。覆盖真实 SDK 会话创建/恢复、局部 faux endpoint 成功/取消/失败、并发拒绝、只读工具声明、错误脱敏、SSE 首帧、HTTP边界、usage/耗时、IME、记录排序、异步草稿和快照顺序。
- 规格审查发现 HTTP 接受后立即清空草稿不满足失败保留输入，已用5项新用例观察失败→通过后修复：同会话、本次成功结束且草稿未编辑才清空；失败、取消、切会话和迟到响应不会清除新输入。该修复已通过规格复审。
- 代码审查发现 HTTP/SSE 到达顺序会让旧运行状态覆盖完成状态，已增加 epoch/revision 与发布 snapshot 缓存，客户端在草稿和 DOM 更新前过滤旧状态。新增回归观察失败→通过；最终质量复审确认关闭该问题，并独立验证客户端12项通过。
- 真实 DeepSeek Flash 返回“连接成功。”，记录 input5158、output4 token。随后真实 ls 工具成功，记录源耗时10ms，模型回复“目录已读取”。这些是本次实测，不是模拟会话。
- 最终服务重启后，首页、CSS、JS、状态接口均返回200，实际状态为 DeepSeek Flash、只读工具、带 epoch/revision。确认上游锁文件条目未变，仅增加4条本地 workspace 记录；许可证副本一致，文档相对链接有效，用户密钥未出现在交付源码、静态资源或上述响应中。
- 最初硬编码旧模型名导致选到其他 provider 并403，现改为从真实目录选择 DeepSeek，并补回归；没有将错误回退称为 DeepSeek 成功。
- W1首轮交付阶段（2026-11-30）的浏览器 runtime 无法连接；本机界面控制随后被用户物理 Esc 停止，当时未完成截图、点击、响应式和剪贴板验收。该句记录的是首轮历史状态；2026-12-04新dist真实Chrome合成fixture完成的本地响应式/交互验收见上方本轮记录和[0023](0023-web-responsive-interaction.md)，真实Pi会话及Opik/Label Studio完整操作仍待端到端验证。

- 2026-12-12 当前批准构建回归：preflight gate通过，运行前后13个源码项和4个资产项共17项与批准清单匹配。实际host导入server.ts（SHA-256 9804723B845FCE22C99FBB42D5CFF5870E778B582955F7C2D7C1CC060B3F9AC7）与service.ts（ECDE0518381184FDBDA829F61745A7474F3FF2869C9D594891E81303384D33FD）；dist/server.js的40F7EAB499852C16BC8716FBA045BD2BD3C3E54B2209D866589A4EB21F609C28属于构建身份，本轮浏览器host没有执行该编译入口。实际加载的index.html、styles.css、client.js哈希分别为D8A3091C97BB7141717EE8D1524BB649126217D3446A5D0BF2C4C8449461F59B、BB89F5AB5385E69C78DF667FFB26F30C0CE2AD1B934DFC5A1CF514D72ADD32A7、0E2D2EA2E8491BD5C3E6CAF6B1954E212A697C0ADBA834CE265823D4E4E2BDCB，均和批准当前dist一致。
- 同轮实际CDP鼠标/键盘操作经Pi SDK连接loopback faux provider：流式模型SSE由Stop中断；之后单独prompt的read工具显示成功输入/输出、记录耗时6ms且token未知（—）；可见400后下一prompt成功；刷新和服务进程重启后恢复同一session，恢复时没有自动模型请求。Stop并未取消read工具，read发生在之后的请求。
- 证据范围仅是当前构建下chat与其只读工具轨迹子路径；不是合成页面state。真实/付费provider、平台、ML/Agent评测UI及完整Web M2仍未验。报告和逐项字节映射：[当前dist聊天回归归档](../validation/2026-12-12-current-dist-chat/README.md)。本轮没有重跑check/build。

## 失败模式与待验证内容

HTTP接受后模型仍可能失败；生成中的会话不能并发切换；SSE重连必须拿权威 snapshot；模型目录ID可能变化，不能硬编码旧名后静默回退provider；历史缺失耗时不能拿壁钟差推算；空会话首次对话前可能未落盘；最近500条截断需要与完整历史区分；同一会话不要由TUI/Web同时写；只读工具不自动获得路径隔离。

当前构建的Pi SDK配合faux聊天子路径已验；真实provider GUI与平台完整操作、深度历史/压缩回放、写入/shell审批、附件、TUI /trace、海量历史分页仍待完成。本地合成fixture界面的响应式/交互验收已完成，平台操作边界见0013/0016，安排见 [路线图](../ROADMAP.md)。

## 可学习点与可选练习

从一次发送跟踪 HTTP→SDK→事件→projection→SSE→DOM，比较“请求已接受”与“模型执行成功”；再比较真实 token/耗时字段和缺失值。可选练习：用本地 faux endpoint 构造provider400，解释为何只在 Promise.catch 里处理错误不够。练习不阻塞工程。
