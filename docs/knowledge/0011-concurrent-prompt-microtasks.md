# 0011：并发 prompt 与微任务竞态修复

状态：完成。完成日期：2026-12-01（Asia/Shanghai）。前置：0001、0009、Promise/async/await 基础。这里只验收并发入口修复，不代表 M2 全部完成。

## 解决的问题

单线程 JavaScript 仍有异步竞态。旧版本在 `_preparePrompt` 内检查空闲，随后经过 await 才调用 `_startRun`；两次 prompt 可同时通过检查。

```text
A：准备完毕，检查 streaming=false；await 返回让出执行
B：准备完毕，检查 streaming=false；await 返回让出执行
A：_startRun 标记 active，开始处理
B：也进入 _startRun，重复执行 before_agent_start、消费 nextTurn
B：底层 agent.prompt 拒绝，却错误发出 agent_settled
A：仍在运行，外部却可能认为已结束
```

## 来源和本地范围

官方来源：[PR #12708](https://github.com/earendil-works/pi/pull/12708)，提交 `c0b022eb17ddb03ac26adc3772055e1c9840826e`，问题 #12186。GitHub API 确认 merged=true 和完整 merge SHA；网页搜索缓存曾显示 open。原 HEAD `3ba5859f119188e01c1442c4bdb82aa45af37465` 不变。

选择性应用官方生产补丁与 SDK 说明，新增本地测试断言；未升级整仓、未引入其他候选修复、未更改依赖。非 main 分支按规则不写上游 CHANGELOG，以 UPSTREAM.md 和 upstream.lock.json 记录。反向 patch check 成功，确认两个移植文件包含官方完整差异。

## 核心概念、数据流与取舍

- await：即使等待已经完成的 Promise，后续语句也会在微任务中继续；检查之前空闲不保证恢复后仍空闲。
- 检查并占用：最终 isStreaming 检查与 `_startRun` 设置 `_isAgentRunActive=true` 之间不能有 await；异步函数调用会先执行到其首个 await，因而该标记同步生效。
- 两次检查各有用途：输入 hook 和模板展开后，若运行中则直接按 streamingBehavior 排队，不额外要求模型/认证；若空闲，验证模型与认证后再次检查，才能排除认证期间其他 prompt 启动的情况。
- `_promptPreflightCount` 只阻止准备期间树导航，不是互斥锁，不能替代上述检查。

新流程：prompt → input hook/展开 → 第一次 streaming 检查 → 空闲时验证模型/auth → 第二次 streaming 检查 → 同步标记运行 → before_agent_start → provider/工具 → agent_settled。

两个检查共用 `_queuePrompt`：明确 followUp 或 steer 才排队；没指定就只拒绝第二条，不猜用户策略。input hook 接到的 streamingBehavior 仍取决于调用 hook 当时的真实状态，不提前把所有准备任务标为运行。沿用 sibling sendCustomMessage 的“检查后直接同步进入启动”模式。

followUp 等当前待处理工作完成再接续；steer 可以在首请求之前入队，两条 user 合入同一首请求，所以不能把它的预期写成必有两条 assistant。

## 真实路径与关键符号

| 文件 | 符号/职责 |
| --- | --- |
| packages/coding-agent/src/core/agent-session.ts | AgentSession.prompt、_preparePrompt、_validateModelAndAuth、_queuePrompt：修复范围 |
| 同文件 | _startRun、_prepareRun、_emitAgentSettled：同步占用、nextTurn 消费和最终结束 |
| 同文件 | sendCustomMessage、_promptPreflightCount：参照实现和树导航边界 |
| packages/coding-agent/test/suite/agent-session-prompt.test.ts | concurrent prompts on an idle session：5个并发用例 |
| packages/coding-agent/test/suite/harness.ts | createHarness：真实 AgentSession + 内存会话 + faux provider |
| packages/ai/src/providers/faux.ts | FauxResponseFactory：用 Promise 门控制 provider 响应，不依赖计时猜测 |
| packages/coding-agent/docs/sdk.md | Prompting：空闲时同时到达也需明确排队策略 |
| packages/personal-web/src/service.ts | WorkbenchService.prompt/assertIdle：现有 Web 同步 busy，不传 streamingBehavior |

## 已执行验证与结果

1. 先只移植官方3项测试：3失败、原21通过。扩展为5项后：5失败、原21通过；重复启动钩子实际计数为2。
2. 移植后最终 prompt 文件26/26通过：同 tick followUp 和 steer、异步 input hook 同时放行、无 streamingBehavior 仅第二条拒绝、首条持续运行。
3. 暂停 faux provider 时确认仅一次 before_agent_start、一次 agent_start、零 agent_settled，isStreaming 为 true。首条完成后才一次 settled；初始 nextTurn 仅进入一次，运行时新排 nextTurn 保留到下一次 prompt。
4. Web 24/24定向回归通过，使用重建后的真实 SDK；覆盖原有并发拒绝/取消、成功恢复、错误脱敏、轨迹和客户端状态。没有真实模型请求或读取用户密钥。
5. `npm run build --workspace @earendil-works/pi-coding-agent` exit0，生成 SDK 和89文件的 CLI bundle。已运行服务仍持有旧模块，不自动重启；下次从现有 bat 启动使用新产物。
6. 最终 `npm run check` exit0，检查2809文件，格式化1个修改的测试文件；上游 `.npmrc` 两项 min-release-age 提示仍存在，未改动。只读独立审查无阻塞问题，并独立重复 prompt26项全部通过。`git diff --check` 通过（已有锁文件 CRLF 提示仍存在）。

可复验命令（依次在 coding-agent 包目录和仓库根执行）：

```powershell
cd D:\Python_Projects\Agent\packages\coding-agent
node ../../node_modules/vitest/dist/cli.js --run test/suite/agent-session-prompt.test.ts --reporter=verbose
cd D:\Python_Projects\Agent
node --test --test-timeout=20000 packages/personal-web/test/service.test.ts packages/personal-web/test/server.test.ts packages/personal-web/test/projection.test.ts packages/personal-web/test/client-helpers.test.ts
npm run check
npm run build --workspace @earendil-works/pi-coding-agent
```

测试中发现并纠正两项测试编写错误：steer 首请求合入的预期，以及编辑误匹配相邻用例导致未定义变量。没有为这些测试错误改动官方生产修复。

## 失败模式和限制

仅在准备阶段检查、只在 auth 前检查，或把 await 放回最终检查与同步占用之间，都会重新打开竞态。只统计最终回复会漏掉提前 settled，故需要 provider 暂停时的事件断言。只跑源码测试也不能证明 Web 的 dist 已更新。

Web 原本已用同步 busy 避开重复发送，不能声称该补丁给界面新增了排队能力；它修正 SDK 的并发契约，并保护其他 SDK/TUI 调用路径。Web 输入策略未变。完整取消/分支/压缩可靠性仍按 M2 后续验收。

相关模式（个人评测侧，2026-12-05）：E1 `EvaluationExperimentPreparer` 也遇到 helper 返回调用者时的取消微任务间隙；个人代码在三个 caller 边界同步检查 signal，修复和验证见[知识卡0024](0024-experiment-preparation.md)。这是 `packages/personal-web` 的独立修复，没有再次修改或扩展本卡记录的 Pi 上游补丁。

## 可学习点与可选练习

在上述短 trace 标出每个 await，解释“单线程”与“无竞态”的区别；分别追踪未指定、followUp、steer 三种第二条输入。可选练习：在本地 faux 测试中临时把最终检查前移，观察哪些生命周期断言失败，再恢复。知识卡供学习聊天读取，不要求先练习才推进开发。
