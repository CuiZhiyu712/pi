# Personal Agent 使用说明

第一次使用可先看[工作台八个模块的操作手册](workbench-manual.md)。每个页面右上角的「使用说明」也会显示当前模块的步骤。

本地源码位于 `D:\Python_Projects\Agent`。个人启动包与 Web 包版本 0.1.0，基于固定 Pi 1.7.0 源码。Web 使用 Pi 会话和事件构建对话与轨迹。前三阶段的本地提交为 `4f8139b`。各阶段验收范围见[路线图](ROADMAP.md)。

## 从工单模板创建智能体

1. 打开「Agent 数据」中的「智能体数据集」，点击「填入工单示例」。确认 `answer` 用途为评分答案，点击「保存本地版本」。同名导入生成新版本，旧版保持不变。
2. 点击「去配置智能体」和「复制工单分类模板」，将名称改为「缺陷分级」。选择刚保存的数据版本，只勾选 `title`，把输入键改为 `issue`，保存草稿。
3. 核对第一行预览只有 `{"issue":"无法登录"}`。点击「试跑一条」，本地模拟应返回 `{"severity":"P1"}`。模拟仅按关键词分级，不执行自定义指令或工具。
4. 发布 v1。把输出字符上限从 512 改为 256，保存并发布 v2。在「试跑配置」选 v1，选择第二行并试跑，应得到 P0。点击「设为当前版本」可回退，草稿仍保留 256。需要继续编辑旧版时使用「复制到草稿」。

自有数据用 JSON 对象数组导入。每次 1 至 100 行，每行相同的 1 至 20 个字段，值均为不超过 2000 字符的字符串。任务输入、知识资料和长期偏好均须勾选后才能传给模型，只发送所选行。评分答案禁止授权。本地工作台能读取完整数据集，请勿导入密钥。数据按工作目录保存在个人配置目录的 `studio` 下，随备份恢复。跨项目使用需在目标项目另行导入，数据不会自动同步到 Opik 或机器学习模块。

选择真实模型后，每次试跑前需确认，可能产生费用。试跑不继承会话历史、项目指令和工作区工具。可选的 `lookup` 只能查询一次已授权输入键，最多发起两次模型请求。模型不可用时不会切换到模拟。可设置 1 至 120 秒超时和 16 至 8192 字符的输出上限。项目保留最近 100 次试跑，记录和配置数据分别受 8 MiB 限制。停止或断连后先重新读取记录，避免重复调用。

## 智能体批量评测

在「智能体」页下方打开「批量评测」。这里使用已发布版本绑定的本地数据，不需要配置 Opik。原有「Agent 评测」页继续管理平台实验。

1. 选择版本并核对模型、行数和授权字段。工单模板选「分类 · 精确匹配」，答案列为 `answer`，JSON 输出键为 `severity`。文本输出按完整字符串比较。分类键缺失或值不是字符串计为答错，空白参考答案无法评分。
2. 点击「开始批量评测」。每行使用独立上下文，参考答案不发给模型。真实模型需额外确认，最多每行两次模型请求。取消后重新读取报告，确认已完成与已取消的行。
3. 在「待分析报告」选择新版本，在「对比基线」选择同一智能体的另一版本。两份报告须使用相同数据版本、评分方法、答案列和输出键。展开退步行，对照授权输入、模型配置、工具读取和输出。正确率仅以有效评分为分母，同时核对失败、取消及无法评分数。费用合计来自模型用量信息，任一项缺失则显示未知。
4. 复核失败样本，勾选后点击「保存回归集」。新数据集复制原行全部字段和用途，沿用评分答案隔离。可在草稿中绑定新数据集、重新授权并发布。要验证修复前后的差异，继续使用原数据版本进行对比。

工程任务选「工程 · 核验证据」。评分答案字段是一个 JSON 字符串，键是原始输出 UTF-8 字节的 SHA-256 小写十六进制摘要，值形如 `{"tests":true,"scope":true,"evidence":true}`。三项分别由外部独立测试、改动范围检查和交付证据复核提供，全部为真才通过。评测器不执行项目命令，缺少该输出的有效记录时无法评分。

每个工作目录保留最近 100 份报告，总计最多 16 MiB，超出时优先移除最旧报告。批次完成或正常取消后写入报告。若进程在运行中异常退出，本批结果可能丢失，重启不会自动重试，重新运行前请核对服务商用量。

## 组合和运行任务链

1. 在「智能体」页发布两个绑定同一工单数据版本的智能体。第一个只授权 `title`，第二个授权 `title` 和 `description`。可以分别使用工单模板和本地模拟。
2. 点击「任务链」，选择固定数据版本与第一个智能体。添加第二步，选第二个智能体，将「上一输出」设为「替换 description」。这会把第一步的完整输出作为字符串传给第二步，保留第二步读取原始标题的权限。上下游可能传递的源字段都需获得接收方授权。
3. 在第二步勾选「完成后人工确认」。末步评分选分类，答案列为 `answer`，输出键为 `severity`。发布任务链。可复制已有版本到编辑区，同名发布会产生新版本。
4. 选定版本和第二条工单，点击「运行任务链」。在「运行记录」中展开步骤核对输入、输出和错误。重启后选回同一版本和运行记录，点击「批准并继续」。本地示例应保存 P0，评分正确。评分只针对本次运行的最终输出，每次启动处理一行。

每条链支持 1 至 10 步。选择「每次只执行一步」可逐步检查。步骤失败时可按发布时的设置停止或暂停等待手动重试。每次运行最多尝试 30 次，含重试和后续步骤。重试可能产生费用，已经成功的步骤不会重跑。若显示「结果待核对」，请重新读取并核对模型服务商记录。确认没有仍在进行的调用后可取消这条记录。工作台不会自动补发结果未知的请求。

运行历史按工作目录保留最多 100 条、8 MiB，优先保留未结束的记录。模板与智能体、数据集共用 8 MiB 配额。报告含授权输入与输出，按敏感数据管理备份。

### 批量评测任务链

选中已配置末步评分的任务链版本，点击「评测全部 N 行」。工作台依次处理该版本绑定的数据集，最多 100 行。单行选择、单步执行和 Java 关联只影响「运行任务链」。真实模型按批次确认调用，恢复后若还有模型调用需再次确认。

遇到人工确认点时，展开当前行核对输出。点击「批准并继续」只批准当前行的这一步。末步批准前不计分。失败策略为「暂停」时可重试失败步骤，设为「终止」时记录该行失败并处理下一行。取消批次会保留已完成行。

重启后在「评测记录」中选择批次。已评分行可查看预期值和实际值。执行失败单独统计。若上一行已保存、下一行尚未开始，可点击「继续下一行」。结果待核对时无法重试。批次历史最多 20 批、共 16 MiB，优先保留未结束的批次，按整批清理旧记录。

### 对比两个任务链版本

在「任务链批量评测」中选择当前报告，再选「对比基线」。只有同名任务链的其他版本使用相同数据版本、评分类型、答案列和输出键，且已有完整跑完的批次时，才会显示基线选项。对比直接读取已有报告，不会重新调用模型。

正确率分别按各自可评分的行数计算。只有两边都能评分的行才统计改进或退步。例如基线答对第二行，当前版本答错，展开「第 2 行 · 退步」就能核对基线输出、当前各步输出和预期值。执行耗时累加每次尝试，包含重试，不含等待审批的时间。任一次缺少费用记录时，总费用显示为未知。

### 将任务链错例保存为回归集

在「任务链批量评测」的当前报告里，展开答错、无法评分或执行失败的行，勾选「已复核」，填写名称后点击「保存回归集」。切换对比基线保留勾选，切换当前批次会清空勾选。已答对、取消、等待重试或审批中的行不能加入。

回归集按原行序保存全部原始字段、字段角色和参考答案，不包含模型输出。同名保存生成新数据版本。保存不会运行模型或更改已发布的任务链。若原行缺少参考答案，需要先补齐数据并导入新版本。

### 用已有任务链复测回归集

1. 选择要复用的任务链版本。在「任务链批量评测」下方的「换用回归集或其他同字段数据」中选择目标版本。只有字段名和角色完全一致的其他数据版本可选，字段顺序可以不同。
2. 点击「发布复测版本」，核对目标数据和授权字段。工作台按原链各步的已发布配置创建或复用智能体版本，保留输入映射、模型、预算、审批点和评分规则。所有版本一起保存，原链、草稿和当前启用的智能体版本保持不变。
3. 页面选中新发布的任务链。核对版本和样本数，点击「评测全部 N 行」。发布本身不会调用模型。需要比较两版在同一回归集上的表现时，分别从两条原版本发布复测版本，并使用同一份回归集。

### 查看 DeerFlow Java 工程运行

按需启动受信任的本机 Java 服务，并在启动工作台的同一 PowerShell 中设置地址。未配置时可独立使用任务链。

```powershell
$env:PERSONAL_AGENT_DEERFLOW_URL = "http://127.0.0.1:8080"
npm run web
```

展开任务链下方的「DeerFlow Java」，点击「读取工程运行」，从首页最多 100 条记录中选择编号，再查看验证与补丁。工作台仅允许本机 IPv4 回环地址，校验补丁来源、长度和 SHA-256。超过 4 MiB 或校验失败时不展示正文。预览会遮盖常见凭证和本地路径，仍需按源代码保密要求处理。

勾选关联后，下一次新运行会核对并保存该工程编号。补丁、验证日志不会注入提示词，也不会自动作为评分证据。关联后恢复任务链无需 Java 在线。工作台没有创建、批准、取消 Java 工程任务或应用补丁的权限入口。

## Web 工作台

Windows 本机可直接双击桌面 `Personal Agent Web` 快捷方式，或运行仓库根目录的 `start-web.bat`。启动窗口保持打开，浏览器访问 http://127.0.0.1:4317；Ctrl+C 停止。bat 默认使用已指定的本机密钥文件路径，不包含密钥内容；文件移动后可设置环境变量 `PERSONAL_AGENT_KEY_FILE` 覆盖。快捷方式只指向当前本机 checkout，移动项目后需更新目标与起始目录。启动器不自动安装依赖或构建，缺失时会给出提示。

```powershell
Set-Location D:\Python_Projects\Agent
npm run build --workspace personal-web
npm run web
```

打开终端输出的 [本地地址](http://127.0.0.1:4317)。服务仅监听本机；保留单一活动会话，多个浏览器标签页操作的是同一工作台。配置好凭证后，可在输入框旁选择可用模型。

使用 DeepSeek 密钥文件时，文件可包含说明文字，但应恰好含一个 `sk-...` 密钥。以下路径替换为用户自己的本机文件：

```powershell
npm run web -- --api-key-file 'C:\path\to\deepseek_api.txt'
```

服务端读取文件并在该进程中配置 DEEPSEEK_API_KEY，浏览器的模型列表只接收 provider、id 和 name。新会话优先使用已指定的项目模型。未指定项目模型时，密钥文件启动的新会话优先选当前可用的 DeepSeek Flash。发送前可在下拉框核对。关闭服务后，下次仍需提供文件参数或配置原生 Pi profile。

指定工作区、profile 和端口：

```powershell
npm run web -- --cwd 'D:\Python_Projects\YourProject' --agent-dir 'D:\AgentProfiles\experiment' --port 4317
```

Web 默认与 TUI 使用同一 `~/.personal-agent/agent`。配置隔离以显式 agent-dir 为准；同一个会话避免同时由 TUI 和 Web 写入。用终端 Ctrl+C 停止服务。页面断线会重连并获取服务端最新 snapshot；未发送草稿保留在当前页面内存，刷新页面不承诺恢复草稿。

左侧新建、搜索和选择会话；标题可重命名；对话/轨迹切换后可筛选记录、暂停跟随、检查输入/输出/计时并复制内容。模型生成时可停止；中文输入法确认时 Enter 不提交，Shift+Enter 换行。设置提供主题切换与配置说明，路线图展示接下来加入的内容。

M2 更新：工作台区分准备中、执行、停止中和最终结果。连续点击停止会等待同一操作结束；取消或失败后可继续发送。任务已经在 Pi 中完成后，迟到的停止请求不会把成功改成取消。忙时继续拒绝第二条输入，不自动排队。

服务重启会尝试恢复该工作区最后活动的已保存会话及选中分支，只加载本地记录，不自动继续推理。恢复元数据在 `<agent-dir>/workbench/<工作区绝对路径的SHA256>.json`，消息仍在 Pi 原生 sessions JSONL；未完成运行显示中断。元数据损坏或保存失败会显示提示，原会话可从列表手动打开。空会话未落盘时不保证恢复。

「分支与派生」可将当前分支末端切到已保存条目，或复制截至所选条目的历史为独立会话，保留原会话。「压缩上下文」确认后才调用当前模型，可能收费，运行中可停止。压缩后根据 Pi 当前有效上下文重建展示，完整消息历史仍保留在原生会话中。

Web 默认仅开放 read、grep、find、ls。发送前从「本轮权限」选择只读、逐项审批或完全访问。扩展、技能与 MCP 自动发现保持关闭。实时轨迹展示当前分支最近 500 条记录，聊天保留分支消息。输入输出仅展示文本部分，附件预览尚未加入。

真实 DeepSeek 联通已返回“连接成功。”并记录 usage。M2 使用本地 faux endpoint 验证，不产生模型费用。2026-12-04隔离Chrome以合成HTTP/SSE fixture完成本地响应式/交互验收：五种常用视口无横向溢出；390×320时从header滚动可让发送/停止控件进入视口并被命中，未点击发送或停止；两轮fixture无POST、外部请求、运行时异常或console错误。fixture没有真实Pi会话、模型或平台数据，不证明生产端到端。完整证据见[Web界面本地验收报告](validation/2026-12-04-web-ui/README.md)、[Web知识卡0023](knowledge/0023-web-responsive-interaction.md)及[工作台总卡](knowledge/0009-web-workbench.md)、[会话可靠性](knowledge/0004-session-reliability.md)。

## 逐项审批与交付报告

1. 在「设置 → 项目配置」保存检查命令，例如 `node check.cjs`。使用 Windows 时请确保 Pi 能找到 Bash，例如 Git for Windows 自带的 Bash。
2. 在对话框选择「本轮权限 → 逐项审批」，发送修复任务。每次申请都要核对工作目录、目标文件和变更预览，或核对完整命令。每个决定仅生效一次，等待 120 秒后申请过期。文件在预览后发生变化时，写入会被拒绝。
3. 打开「交付报告」检查本轮文件差异、已有修改、工具调用和未完成项。只要没有实际运行检查，报告就会标为「未运行」。
4. 回到项目配置，点击「运行检查」。无需调用模型，每条命令分别批准。拒绝、失败或取消后停止后续检查。重新打开报告可查看输出和退出码，并展开上一次文件变更。重启后可从已保存会话恢复报告。

**批准命令会授予本机执行权限。** 命令可以读写工作区之外的文件、访问网络和凭证。请核对脚本内容，避免把密钥放进命令、输出或模型可见的文件。默认执行时限 60 秒，最长 120 秒。停止不会撤销已发生的修改。

文件工具限制在工作区内，拒绝链接和特殊文件。写入仅支持最多 1 MiB 的 UTF-8 文本，预览超过 64 KiB 需要拆分修改。报告对比本轮开始和结束时的内容，命令副作用和外部编辑可能显示为「来源未知」。Git 扫描最多覆盖 1024 个路径，按约 12 MiB 的内容预算读取，最多展示 12 个变更文件。超限、二进制、敏感文件及非 Git 目录可能缺少差异，请按报告提示在本地核对。

## 查看执行历史

运行结束后打开「交付报告 → 当前分支执行历史」。每页最多 10 轮，从新到旧排列。展开一轮可查看运行编号、分支节点、模型和工具的耗时、用量来源、审批决定，以及该轮产生的交付报告。没有记录的指标显示未知。切换到较早分支节点会隐藏后续运行，派生的新会话单独记录历史。

例如检查命令以 17 退出，重启服务后仍可展开失败记录核对输出，并查看前一轮编辑的差异。若等待审批时服务退出，重启后显示「已中断」，旧审批不能继续使用。若操作已经开始，请先核对文件和外部系统的实际状态。

历史按工作区和会话保存在 `<agent-dir>/history/`，可能包含命令、错误输出和文件片段，请像保护原生会话一样保护该目录。新功能不会补录旧会话的审批。Pi 在首次对话前通常不保存空会话，单独运行项目检查时请留意报告内的恢复提示。如果希望重启后从会话找回记录，请先完成一次对话。

个人终端使用 `/trace` 查看当前分支最近 8 条记录，`/trace 2` 查看更早的记录。终端从 Pi 原生会话读取模型、工具、子调用和审批信息，不展示原始参数及输出。Web 独立运行的项目检查需在 Web 中查看。

## 受信任资源

在工作台使用的 `<agent-dir>/trusted-resources.json` 声明资源。首次试用可只保留 `guide`，把对应的 Markdown 文件放在工作区以外的可信目录。每个 ID 以英文字母开头，后续可使用字母、数字、下划线和短横线，总长最多 48 个字符。

```json
{
  "resources": [
    {"id":"guide","kind":"skill","path":"D:/AgentResources/guide.md"},
    {"id":"echo","kind":"extension","path":"D:/AgentResources/echo.cjs"},
    {"id":"demo","kind":"mcp","command":"C:/Program Files/nodejs/node.exe","args":["D:/AgentResources/server.mjs"]}
  ]
}
```

修改清单后重启 Web。在「设置 → 受信任资源」检查来源、权限和参数，逐项启用。「刷新资源」只读取现有状态。启用影响本工作台进程的所有会话，重启后全部停用。清单最多 32 项，清单、技能和扩展单文件各不超过 64 KiB，使用绝对路径。路径和启动参数会展示给本机用户，请勿放入密钥。

- **技能**。例如在 `guide.md` 写入「检查边界条件并列出缺失的测试」。启用后发送 `/skill:guide 检查 calc.cjs`，正文和用户任务会一起发送给模型并写入会话。停用不会抹去过去的对话。
- **扩展**。支持导出注册函数的 CommonJS 文件，可用 `pi.registerTool` 注册直接返回文本的工具，用 `pi.on("session_shutdown", handler)` 登记清理函数。宿主拒绝扩展通过 Pi 接口嵌套调度工具。启用时就在主进程执行 JavaScript，具有本机用户权限。只加载已审查的代码及依赖，阻塞主线程的扩展无法强制中止。
- **MCP**。支持本机 stdio 服务，Windows 使用绝对路径的 `.exe`。启用时启动并获取工具列表，停用时关闭连接。断开后需手动停用再启用。为避免一次批准产生重复调用，当前不支持可能自动重试的无状态协议。

调用扩展或 MCP 工具前，可选择「逐项审批」。模型可以通过 `resource_list` 查看已启用的工具和参数格式，使用 `resource_call` 申请调用。批准前核对来源、工具名和实际参数。拒绝后该次请求不会发给工具。选择「完全访问」会允许本轮直接调用已启用的工具。已发出的操作即使超时也可能产生副作用，请先核对结果。启用本机程序本身就可能产生副作用，逐次审批只控制工作台发出的工具调用。

最小的 `echo.cjs` 示例可直接放在上述目录。

```js
module.exports = (pi) => {
  pi.registerTool({
    name: "say",
    description: "Return the supplied text",
    parameters: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
      additionalProperties: false
    },
    async execute(id, args) {
      return { content: [{ type: "text", text: args.text }] }
    }
  })
}
```

## Web 项目配置

1. 用上面的 `--cwd` 指定工作目录，进入「设置 → 项目配置」核对目录。切换项目可以重启服务并改用另一个目录，或在另一端口启动第二个工作台。
2. 选择项目默认模型，填写编码约定和检查命令。编码约定最多 8000 个字符。检查命令每行一条，最多 20 条，每条最多 500 个字符。**保存不会执行命令或授予权限。**
3. 点击「保存项目配置」，再新建会话。当前对话不受影响。模型失效时需手动选择可用模型。编码约定会发送给模型，并随 Web 会话保留，恢复或派生时沿用原约定。检查命令不加入模型提示。

项目设置按真实目录路径区分，保存在 `<agent-dir>/projects/<路径的 SHA-256>.json`。同名目录相互独立，目录链接与目标目录共用配置。模型只保存提供方和模型 ID。自由文本按明文存储，请勿粘贴令牌、密码或带密钥的命令。此功能仅接入 Web，不改 TUI 默认设置。

多个标签页同时编辑时，旧版本不能覆盖新版本。先复制需要保留的草稿，再点「放弃草稿并重读」并合并修改。强制终止保存可能留下同名 `.json.tmp` 文件。若刷新后仍无法保存，先关闭使用该配置的工作台，备份并核对两个文件，再把残留临时文件移出配置目录。

## Opik Agent 数据导出（D1，后端/API已验；本地合成UI已验，真实导出GUI端到端待验）

工作台的「Agent 数据 · Opik」支持预览并显式导出当前已保存分支；默认不后台上传历史，也不调用模型。默认 profile 位于 `$HOME\.personal-agent\agent`，平台配置文件是 `platforms.json`。配置示例：

```json
{
  "opik": {
    "url": "http://127.0.0.1:5173",
    "projectName": "personal-agent",
    "datasetName": "personal-agent-tasks",
    "workspace": "default"
  }
}
```

当前默认 profile 已有这份不含密钥的配置。若使用其他 `--agent-dir`，在对应目录创建配置文件；服务启动时读取，改动后需重启 Web 进程。Opik 与工作台是两个独立进程：Opik最近验收通过 `start-local` 在 `127.0.0.1:5173` 健康运行，Web 使用 `127.0.0.1:4317`。平台可以单独按需启停，不要求为聊天一起启动：

```powershell
./platforms/opik/opik.ps1 start-local
./platforms/opik/opik.ps1 status
./platforms/opik/opik.ps1 stop
```

Opik 2.3.9 已通过已审查的 `start-local` 启动并通过真实健康检查和API验收。脚本不pull/import，但会创建本地容器、卷和网络；容器可出网。8/8镜像RepoDigest及8个upstream配置raw Git blob已与锁定值核对。历史复合命令曾被工具策略拒绝（具体原因未知）；之后单项只读inspect获准exit 0，`start-local`也exit 0。旧 `start` 仍不作为推荐入口。

Opik UI 绑定 `127.0.0.1:5173`。当前 Web 4317 进程未在本轮停止，可能仍加载旧 build。若要使用最新平台面板，关闭旧进程原启动窗口，再双击桌面 `Personal Agent Web` 快捷方式启动新进程；本轮没有动该进程。Opik可以独立保持运行或通过 `status`/`stop` 操作，详细说明见 [部署记录](../platforms/opik/DEPLOYMENT-STATUS.md)。

```powershell
npm run build --workspace personal-web
npm run web
```

打开左侧「Agent 数据」，刷新连接；只有状态就绪且会话空闲时才能生成预览。检查完整 JSON 后，再按「确认导出到 Opik」。导出包含当前分支消息和工具数据，可能包含提示、思考文本、模型输出及工具输入；服务端只对已配置静态凭证和常见密钥字段尽力脱敏，不能保证找出任意秘密。预览仍需人工检查。

真实服务验收使用临时 profile、本地 faux OpenAI 与只读 `ls`：成功写入/读回trace、3 spans、dataset和item，重复确认及receipt恢复没有额外Opik请求。停止Opik时聊天API仍返回200并保存Pi原生条目；重新启动后远端数据保持完整。无真实付费provider调用、无用户profile或密钥读取。本次验收结束时Opik保持健康。独立Chrome合成fixture中本地Opik面板与状态读取已验，但没有请求真实Pi分支preview、Opik export或回执操作，也没有真实平台写入；导出GUI端到端仍待验。详细证据见 [Opik 知识卡](knowledge/0013-opik-data-export.md)、[Web验收报告](validation/2026-12-04-web-ui/README.md)、[部署记录](../platforms/opik/DEPLOYMENT-STATUS.md) 和 [路线图](ROADMAP.md)。

## 机器学习数据与 Label Studio（D2，API数据往返已验；本地合成UI已验，真实Label Studio GUI待验）

工作台的独立ML面板支持CSV/JSON本地数据集、数据版本查看、远端预览、分阶段显式确认导入，以及已确认项目的人工标注快照回读。上传文件只保存到当前agent profile；不会自动发送到Label Studio。用户检查服务端生成的预览后，先确认项目，再单独确认任务导入。输入数据的label字段是参考标签，不能当成人工标注。数据集和同步记录位置、恢复与配额规则见[知识卡0014](knowledge/0014-label-studio-ml-data.md)、[0015](knowledge/0015-label-studio-sync-backend.md)和[0016](knowledge/0016-ml-workbench-http.md)。

Label Studio固定镜像已导入，服务在 `127.0.0.1:8081` configured/healthy；whoami身份为user/org 1/1，legacy token关闭，PAT保存在profile受保护文件中且不会返回浏览器。账号初始化和API配置已经完成；**不要重跑 `init-account` 或 `configure-api`**。查看/启动服务时使用仓库根目录的部署入口：

```powershell
pwsh -NoLogo -NoProfile -File .\platforms\label-studio\label-studio.ps1 -Action status
pwsh -NoLogo -NoProfile -File .\platforms\label-studio\label-studio.ps1 -Action start-local
```

停止只使用经过资源校验的入口 `-Action stop`；它保留容器和卷。Label Studio空project首屏404处理已通过spec/quality审查；83项D2定向测试、完整`npm run check`与personal-web build通过，REST 22项独立复跑两次均通过。第四次真实运行在独立profile创建project 2及tasks 1/2，annotation写入并读回1项；重复sync和新adapter实例恢复没有增加写入，reference labels未覆盖。停止Label Studio期间faux chat和新session断言通过，随后恢复服务并核对running/healthy。主TEMP验收脚本因缺少`getCounts` helper退出1，末尾adapter复读未执行，原aggregate mapping/blocked counts未知；不能用只读tail的零计数替代。随后独立review和guard stub selftest通过的GET/auth-refresh tail在固定第四profile exit 0：所有HTTP 200，business writes/blocked/non-auth mutation attempts均为0；fresh/repeat adapter恢复project 2、tasks 1/2、annotation 1和绑定数据一致。旧project 1空页404的30项prepared tasks与无`tasks.claim`仍保留，不与project 2混算。API尾部核验已完成；隔离Chrome只验证本地ML状态与数据集GET及合成布局，没有访问Label Studio，也没有在浏览器选择文件、preview、sync、reconcile或读取annotations。D2仍未整体关闭。恢复步骤和自动化检查节奏见[项目检查点](PROJECT-CHECKPOINT.md)；每小时heartbeat是定时核查，不是实时额度事件监听。安装详情见[部署状态](../platforms/label-studio/DEPLOYMENT-STATUS.md)。

## MLflow 指标发布（最小 Web 接线；浏览器验收待完成）

本地评测结果卡提供「准备关联」「发布指标」和「只读核对」。准备关联可能在本机 MLflow 创建 experiment/run；发布仅发送现有固定指标与参数；核对只读检查结果。页面打开和刷新只读取本地配置，不会探测 MLflow。MLflow未配置或配置无效时，本地评测仍可使用。

在当前 `--agent-dir` 对应的 `platforms.json` 中添加独立配置；保留现有 Opik/Label Studio 配置：

```json
{
  "mlflow": {
    "enabled": true,
    "url": "http://127.0.0.1:5000"
  }
}
```

Web 接线只接受 `http://127.0.0.1[:port]` 或 `http://localhost[:port]`，不接受凭据、路径、查询参数或远端主机。此配置指向用户自己已安装并运行的本地 MLflow Tracking 服务；Personal Agent 不安装、启动或管理 MLflow，也不会从浏览器接收 URL。服务启动时捕获配置，改动后需重启 Web：

```powershell
Set-Location D:\Python_Projects\Agent
npm run build --workspace personal-web
npm run web
```

打开「ML 数据」并完成本地评测后，可在对应结果卡中明确选择动作。浏览器会话存储只保存本地评测 ID 和目标标记。取消或关闭只停止等待当前浏览器请求，不能保证撤销已到达 MLflow 的操作；状态未知或收到取消结果后，指针会保留，下一步应显式执行「只读核对」，不会自动重发。配置目标变化后，旧页面的动作会收到目标冲突；恢复原配置并重启，或先按页面提示处理原待核对身份。

当前定向测试覆盖配置、HTTP 路由、恢复状态与取消；完整浏览器和真实 MLflow 验收尚未执行。实施细节见[设计](superpowers/specs/2026-12-12-mlflow-web-workflow-design.md)、[计划](superpowers/plans/2026-12-12-mlflow-web-wiring.md)与[知识卡草稿0048](knowledge/0048-mlflow-web-wiring.md)。

## 当前目录启动

```powershell
Set-Location D:\Python_Projects\Agent
npm run personal
```

在 TUI 中运行 `/login` 配置已有 provider 的登录或 API key，运行 `/model` 选择模型。密钥通过上游凭证机制保存到个人 profile，不写入代码。也可沿用 Pi 的 provider 环境变量和参数，格式见 [provider 文档](../packages/coding-agent/docs/providers.md) 与 [模型文档](../packages/coding-agent/docs/models.md)。真实 provider 联通尚未验收；没有模型时 TUI 会提供设置提示。

```powershell
npm run personal -- --help
npm run personal -- --version
```

首行版本是个人启动包 0.1.0，底层引擎版本为 Pi 1.7.0；帮助保留上游参数含义。项目主目录中的 `npm run personal` 以项目主目录为 agent 工作区。

## 在其他项目中工作

先进入目标项目，再用绝对路径调用启动入口，以该目录作为工具和会话工作区：

```powershell
Set-Location D:\Python_Projects\YourProject
node D:\Python_Projects\Agent\packages\personal-agent\dist\cli.js
```

路径含空格时使用 PowerShell 的引号。启动器向 Node 传 argv 数组，提示文本里的空格、`&` 等字符会按原参数传递。

## 配置与会话位置

默认全局配置目录为 `$HOME\.personal-agent\agent`，使用 Pi 原有的 settings.json、auth.json、models.json、sessions 等文件布局。启动器不复制 `~/.pi/agent` 的已有凭证。项目资源继续从目标工作目录的 `.pi/` 发现，并遵循上游项目信任行为。

需要另一套独立配置时显式指定：

```powershell
npm run personal -- --agent-dir 'D:\AgentProfiles\experiment'
```

`--agent-dir` 与路径是两个参数；本版本不支持等号形式。相对路径基于启动目录，`~` 基于当前用户 home。多次传入时按上游规则最后一次生效；`--` 后的文本是消息。

启动器设置品牌对应的 `PERSONAL-AGENT_CODING_AGENT_DIR`，清理旧 Pi 配置/会话目录、品牌会话目录和包路径覆盖变量，防止意外复用另一套 profile。provider 凭证环境变量仍按 Pi 机制传递。要改变会话目录可显式使用 Pi 的 `--session-dir`，配置文件里的会话设置同样遵循上游规则。

`--continue`、`--resume`、`--session` 和 TUI 原生命令仍由 Pi 实现；完整恢复、分支和运行中取消的个人集成验收安排在 M2。`/quit` 正常退出；窗口级终止在 Windows 上通过 Node 子进程 API 转发，其语义不同于 POSIX 信号。

## 启动诊断与数据恢复

推荐使用 Node 24。先停止占用目标端口的工作台，在仓库根目录执行诊断。尚未构建时也可直接运行源码。

```powershell
node packages/personal-web/src/doctor.ts --cwd 'D:\Python_Projects\YourProject' --port 4317
node packages/personal-web/dist/doctor.js --cwd 'D:\Python_Projects\YourProject' --port 4317
```

诊断会检查版本、构建文件、目录访问权限，临时绑定回环端口，并查找 Git 和 Bash。它不读取密钥、不调用模型或平台，也不实际写入项目或配置目录。可用 `--agent-dir` 指向其他配置目录。已启动的服务占用端口时诊断会返回失败。

### 备份与恢复

先停止共用该配置目录的 Web、TUI 和其他写入进程。选择磁盘空间足够且仅自己可访问的目录。目标目录必须尚不存在，父目录必须已存在，源和目标不能互相包含。以下命令从默认配置目录创建一次独立备份，再恢复到另一个新目录。

```powershell
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$source = Join-Path $HOME '.personal-agent/agent'
$backup = Join-Path $HOME "personal-backup-$stamp"
$restored = Join-Path $HOME "personal-restore-$stamp"
node packages/personal-web/dist/profile-backup.js backup $source $backup
if ($LASTEXITCODE -ne 0) { throw '备份失败，请勿使用不完整副本' }
node packages/personal-web/dist/profile-backup.js restore $backup $restored
if ($LASTEXITCODE -ne 0) { throw '恢复失败，请核对备份及目标目录' }
npm run web -- --agent-dir $restored --cwd 'D:\Python_Projects\YourProject' --port 4318
```

恢复时使用原项目路径，项目配置、会话和历史都依赖工作区路径。备份范围包括会话 JSONL、工作台恢复信息、项目配置、运行历史、快照，以及本地机器学习数据与评测目录、Opik 评测及导出目录中的 JSON 和写入标记。命令按清单核对 SHA-256，拒绝覆盖、链接、异常路径及被篡改的数据。清单用于检查完整性，请只使用可信备份。

**备份是明文。** 对话、工具输出和文件预览可能含敏感信息。备份不包含项目源码、远端平台数据、登录和账户配置、模型与平台配置、全局设置、受信任资源清单或扩展程序。需单独保管这些内容，恢复后重新配置模型及可信来源。复制中断可能留下不完整目录，请保留原始数据并另选新目标重试。

### 升级与回退

1. 停止旧服务，保留旧版完整源码、锁文件、模型目录数据、构建产物及原配置目录。用旧版执行备份并验证恢复。当前个人定制尚未提交，单独保存上游 Git 提交无法复原个人版。
2. 在另一目录准备新版本并按下节构建。用新端口和恢复副本启动，保持原工作区路径。先验证会话、分支、项目配置和历史，再在临时项目试跑一次受控编辑与检查。版本及回归步骤见[首版验收记录](validation/2026-12-18-phase3-release/README.md)。
3. 如需回退，停止新服务，保留新目录以供核对，使用旧版代码、原配置目录和原端口重新启动。不要用旧版覆盖新版本已写入的数据。新版本产生的项目改动和远端写入需另行核对，切换工作台版本不会撤销这些操作。

## 从干净依赖安装与构建

在完整的本地定制工作树执行：

```powershell
Set-Location D:\Python_Projects\Agent
npm ci --ignore-scripts --no-audit --no-fund
npm run hydrate:model-data
npm run build:offline
npm run build --workspace personal-agent
npm run build --workspace personal-web
npm run personal
```

第一步不运行依赖生命周期脚本。hydrate 使用官方生成器访问公共模型目录，不会调用模型推理 API；生成值是外部实时数据，源码 SHA 固定并不冻结这些目录。已有有效数据时可直接执行 build:offline。不要手改 models.generated.ts 或构造假目录数据来绕过校验。

当前 Windows 环境的 Git/npm/Node 需通过本机代理访问部分外网。代理地址属于本机设置，不写入项目默认配置。本机使用的命令级示例：

```powershell
git -c http.proxy=http://127.0.0.1:7897 fetch upstream
npm ci --ignore-scripts --proxy=http://127.0.0.1:7897 --https-proxy=http://127.0.0.1:7897 --no-audit --no-fund
```

Node 24 的目录生成网络访问可在当前终端配置后执行；关闭该终端即可结束这些临时环境设置：

```powershell
$env:NODE_USE_ENV_PROXY = '1'
$env:HTTPS_PROXY = 'http://127.0.0.1:7897'
$env:HTTP_PROXY = 'http://127.0.0.1:7897'
npm run hydrate:model-data
```

## 常见情况

- `Missing local Pi build`：在错误提示指出的源码目录执行 hydrate（首次）与 `npm run build:offline`，再构建 personal-agent 包。启动器不会寻找全局 Pi 替代缺失产物。
- 找不到 personal-agent 的 dist：执行 `npm run build --workspace personal-agent`。
- 没有模型：使用 `/login` 和 `/model`；查看 provider 文档确认环境变量名。离线模式只关闭启动网络操作，不能提供离线模型。
- 首次启动下载 fd/rg：由 Pi 原生工具管理。离线 smoke 中 fd 缺失会显示跳过下载的警告；已能进入界面不表示 fd 功能已验证。
- npm 11.9 对 `min-release-age` 两项输出 unknown config：来自上游 .npmrc，本次未改动配置；不能把它解读成依赖发布时间限制已经生效。
- npm 对 p3/p4 输出 Node >=26.3.1 engine 警告：这些附带应用不在本次 coding-agent 构建/运行验收范围。本机 Node 24.14.0 完成 coding-agent 构建；不据此宣称 p3/p4 可运行。

个人 TUI 提供「拒绝」和「仅允许本次」。文件写入和命令逐项申请，非交互模式无法批准。终端与 Web 共用受控工具，项目配置和交付报告目前在 Web 中使用。
