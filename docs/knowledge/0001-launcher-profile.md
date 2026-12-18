# 0001：自己的启动入口、品牌与独立 profile

完成日期：2026-11-30（Asia/Shanghai）。状态：M1 已实现并通过验收、规格与代码质量审查；完整首版未完成。前置：0000、Node 进程/参数和基本环境变量。

## 解决的问题

从任意目标项目启动自己的 agent，始终运行当前源码构建出的 Pi，使用独立配置目录，清楚区分自己的代码与复用的引擎。防止全局安装版本、继承的 profile/session 环境变量或参数拼接改变实际运行对象。

## 核心概念

- workspace：个人包处于同一 monorepo，使用本地上游包，不另外维护一份 Pi 依赖树。
- profile/agent dir：设置、认证、模型和默认会话位置的根目录；默认 `~/.personal-agent/agent`。
- argv：参数数组，包含空格或 `&` 的值保持为一个参数；不经过 shell 字符串再次解释。
- cwd：本次 agent 的工作目录，与代码安装目录和配置目录各自独立。
- stdio 与退出状态：把终端交给 Pi 子进程，父进程返回子进程结果并清理终止监听器。
- source 与 dist：TypeScript 源文件与构建产物；自身入口和所调用的 Pi 都要有正确构建输出。

## 数据流

用户参数 → cli.main → resolvePaths 定位同 checkout → prepareLaunch 选择 profile/清理继承覆盖/构造 argv → runChild 以当前 Node 执行已构建 Pi → Pi 解析原生参数并加载品牌扩展 → session_start 安装 header。Pi 自己处理 provider、会话和 footer。

窗口标题由上游支持的 piConfig.name 参与生成，随会话切换/更名仍保留品牌。最初用扩展 setTitle 的实现，在真实 PTY 中观察到先显示个人标题、随后被原生会话绑定覆盖，因此改为元数据配置，未用定时器反复覆盖。

## 真实源码路径和关键符号

| 路径（相对仓库根） | 符号/职责 |
| --- | --- |
| packages/personal-agent/src/config.ts | resolvePaths、prepareLaunch、ENV_AGENT_DIR、ENV_SESSION_DIR |
| packages/personal-agent/src/cli.ts | runChild、main、ChildResult；真实路径识别保证链接入口可执行 |
| packages/personal-agent/src/brand.ts | renderBrandHeader、默认导出 brand；仅 tui 模式定制 header |
| packages/personal-agent/package.json | workspace/bin、版本、固定依赖、build 命令 |
| packages/personal-agent/tsconfig.build.json | 输出 dist、复用上游 TS 约束 |
| packages/coding-agent/package.json | piConfig.name=personal-agent；package.name 与 configDir 保留 |
| packages/coding-agent/src/config.ts | APP_NAME、APP_TITLE、ENV_AGENT_DIR、getAgentDir，复用未修改 |
| packages/coding-agent/src/cli/agent-dir-arg.ts | applyAgentDirArg，last-wins 和 -- 边界，复用未修改 |
| packages/coding-agent/src/modes/interactive/interactive-mode.ts | rebindCurrentSession、updateTerminalTitle；原生 TUI，复用未修改 |

## 设计取舍

入口是薄包装器，不自己实现模型或 agent loop。只调用当前 checkout 的 `coding-agent/dist/bundle/cli.js`，缺文件就提示构建。个人包为 private，避免误发布到 npm。

上游子命令（auth/mcp/install 等）要求在移除 agent-dir 后位于 argv 首位；这些调用不注入品牌 `-e`，会话调用才注入。否则即使常规聊天可启动，auth 等命令也会失效。

metadata 品牌生成 `PERSONAL-AGENT_CODING_AGENT_DIR`，名称带连字符由 Pi 规则决定；日常用 `--agent-dir`，不要求用户手写此环境变量。启动器清理品牌/旧 Pi 的目录覆盖及 PI_PACKAGE_DIR，包括 Windows 大小写变体；provider 环境凭证仍传递。项目 `.pi/` 继续遵守上游信任机制。这里是配置隔离，不是文件系统 sandbox。

## 已执行验证与结果

- 初始配置/子进程测试先出现预期失败，再实现通过；品牌、子命令、链接入口和品牌环境变量调整也经历失败→通过。
- `npm ci --ignore-scripts --no-audit --no-fund`（本机指定代理）初次 exit 0，安装 336 packages；没有执行依赖生命周期脚本。
- 官方 `node packages/ai/catalog/generate.ts --strict --data-only` exit 0；公共目录全部获取，1671 个 tool-capable chat models，随后官方 model-data 校验通过。
- `npm run build:offline` exit 0，构建所有所需上游包，生成 Pi bundle 89 文件、9.7 MiB。
- `npm run build --workspace personal-agent` exit 0。
- 3 个 node:test 文件覆盖配置目录、显式覆盖、`--`、非法目录形式、带空格路径与参数、子进程退出/错误/终止监听器、链接入口、品牌与窄屏；冻结实现后的 9 个用例全部通过，无跳过。命令：`node --test packages/personal-agent/test/config.test.ts packages/personal-agent/test/cli.test.ts packages/personal-agent/test/brand.test.ts`。
- 最终锁文件经 `npm ci --ignore-scripts` 干净重装 exit 0，337 packages；原有依赖版本与平台元数据保留。
- 最终完整 `npm run check` exit 0：Biome、固定依赖、运行时依赖、TS import、entry graph、coding-agent install-lock、两个 TypeScript 项目和 browser smoke 全部完成。Biome 自动格式化 1 个新增文件，没有修改上游业务源码。
- 真实 CLI `--help`、`auth --help`、根 `npm run personal -- --version` 均 exit 0；空 agent-dir、非法 mode 均返回预期 exit 1。
- 最终 Windows 80×24 PTY，在 TEMP 工作区/独立 profile、清除 API 凭证环境、offline 且关闭工具/其他资源的条件下启动；header 为 Personal Agent — powered by Pi，窗口标题 personal-agent - workspace；原生提示 No models available 和 /login；输入 `/name m1-check` 后标题更新为 personal-agent - m1-check - workspace；输入 `/quit` 后 exit 0，终端恢复。

固定源码第一次完整 check 在并行新增测试期间遇到测试 fixture 缺少 session_start.reason，已补齐；后续及最终冻结代码检查均 exit 0。npm 11.9 的 unknown config、p3/p4 Node engine 与 deprecated 包警告来自上游环境，均在使用说明列出，不据此宣称整个 monorepo 都通过运行验收。offline PTY 中 fd 缺失显示跳过下载，未计为 fd 功能验证。详细安装和运行命令见 [使用说明](../usage.md)。

未验收：真实 provider 推理、运行中工具取消、完整会话恢复、自己的工具策略和轨迹。这些属于后续模块，不能据 M1 启动成功标完成。

## 常见失败模式

全局 Pi 掩盖本地构建缺失；npm 命令 cwd 与目标项目 cwd 混淆；环境变量大小写造成 Windows 隔离失效；子命令前注入扩展参数；链接启动路径与模块真实路径不一致；扩展标题被原生更新覆盖；模型目录缺失却跳过校验；信号监听器未清理导致多次启动泄漏。

## 可学习点和可选练习

对照 Python subprocess 的 list 参数与 shell=True 理解 argv 边界；从一次 `npm run personal -- --help` 跟到 prepareLaunch/runChild，再看上游 agent-dir parser。可选练习：解释为什么 profile 不等于 cwd；给定两个 --agent-dir 和一个 --，预测哪个目录生效。练习不阻塞后续工程。
