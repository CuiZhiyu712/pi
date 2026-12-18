# 0000：启动审查与源码来源

记录日期：2026-11-30。状态：M0 审查事实记录，非功能实现。以下描述 M0 当时状态；后续已完成本地 checkout 和 M1 启动验收，当前状态见 [0001](0001-launcher-profile.md)。

## 解决的问题与概念

明确代码来源、版本与控制权，区分方案、下载和运行成功。fork 是 GitHub 上具有父仓库关系的独立仓库；clone/checkout 是本机源码与历史。前者已完成，后者尚未完成。commit SHA 固定源码；main 会移动，包版本也不等价于 SHA。origin/upstream 是 remote 的约定名称，当前尚未本地配置。MIT 要求保留原许可与版权声明。

## 数据流与取舍

官方仓库 → 用户 fork → 固定提交 → 后续本地 checkout → 定制模块 → 测试证据 → 知识卡。目前到达 fork、固定提交及接口审查，尚未运行 agent。

建议源码 fork 加独立定制层，保留执行/provider/会话/TUI，以事件构建轨迹。补充元数据拟用 custom entries，视图状态不入模型。这里后两项是设计，等待集成验证；减少上游补丁有利于持续升级。

## 真实源码路径与关键符号

下列链接对应固定 SHA，M1 后已落地到本地同名路径，所列上游源码未修改：

- [config.ts](https://github.com/earendil-works/pi/blob/3ba5859f119188e01c1442c4bdb82aa45af37465/packages/coding-agent/src/config.ts)：APP_NAME、ENV_AGENT_DIR、getAgentDir。
- [extensions/types.ts](https://github.com/earendil-works/pi/blob/3ba5859f119188e01c1442c4bdb82aa45af37465/packages/coding-agent/src/core/extensions/types.ts)：ExtensionUIContext.custom、ExtensionAPI.appendEntry、ToolExecutionEndEvent、TurnEndEvent。
- [session-manager.ts](https://github.com/earendil-works/pi/blob/3ba5859f119188e01c1442c4bdb82aa45af37465/packages/coding-agent/src/core/session-manager.ts)：SessionManager、CustomEntry、UsageEntry。
- [agent-session.ts](https://github.com/earendil-works/pi/blob/3ba5859f119188e01c1442c4bdb82aa45af37465/packages/coding-agent/src/core/agent-session.ts)：AgentSession.subscribe/abort。

M0 的本项目文件为 RESEARCH.md、UPSTREAM.md、upstream.lock.json、设计和知识文档；M1 已实际新增 packages/personal-agent，真实符号和验证见 0001。

## 实际验证及结果

| 操作 | 结果 |
| --- | --- |
| 目录与父级规范检查 | 初始仅旧 RESEARCH.md；无本地 AGENTS.md；不是 Git 仓库 |
| 工具检查 | Git/Node/npm 可用，Node 24.14.0、npm 11.9.0；gh/连接器不可用 |
| 认证 /user | CuiZhiyu712，凭证未输出或保存 |
| 创建 fork 后再次 GET | CuiZhiyu712/pi，fork=true，parent=earendil-works/pi |
| 重定向、commit API、固定 raw 文件 | 核实新地址、SHA、MIT、包版本和上述接口 |
| 临时浅克隆 | 未完成，已中止；不能计作安装成功 |
| 本轮文档验证 | 5 份 Markdown、5 个本地链接检查通过；lock JSON 有效；许可证二次下载 SHA256 与归档逐字节一致 |

未执行依赖安装、构建、产品测试、TUI 或模型调用。接口审查不构成运行时验收。

## 失败模式

将本地下载误称远端 fork；把 main 当固定版本；用新文档解释旧代码；丢失许可证；把 agent turn 当用户轮次；恢复时混合所有分支；把缺失 token/耗时填成 0；把计划文件称为现有源码。

## 可学习点与可选练习

可从 PyTorch 的依赖与 checkpoint 固定类比版本可复现，但 commit 固定源码而非模型权重。可选练习：在源码里比较 custom 与 custom_message；解释为什么轨迹恢复不能直接互换 getBranch 与 getEntries。练习不是继续开发的条件。
