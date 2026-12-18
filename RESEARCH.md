# 个人 coding agent：启动审查

## 当前项目阶段（2026-12-12）

本仓库处于用户要求的Web操作闭环与完整性验收阶段。0039–0044是分别验收的本地ML source-only模块；0046评测HTTP/host模块已完成知识交接。C3已通过双独立审查并由root完成[0045知识交接](docs/knowledge/0045-mlflow-result-publication.md)，仍属于source-only范围，没有产品HTTP/UI接线或真实MLflow请求。编号不表示0039–0045连续完成。

0047面板的源码、定向测试、统一check/build和新dist真实浏览器运行均已通过；两轮覆盖1440×900、390×320、390×844，原B QUALITY最终PASS。验证包含GET-only刷新/重开、坏JSON后无额外POST并可提交有效新文件、双向滚动、主题切换与禁用态操作；评测指标accuracy 0.75、macro-F1 0.7333333333333334，provenance unknown。root已复读卡和README，独立核95份副本长度/字节/双SHA、48张PNG及31条链接并EXIT0，接受0047知识交接完成，日期2026-12-12；未重跑产品测试。详见[0047卡](docs/knowledge/0047-ml-evaluation-web-panel.md)、[浏览器验证README](docs/validation/2026-12-12-ml-evaluation-browser/README.md)及[UPSTREAM](UPSTREAM.md)。

当前聊天流程的真实页面验收和独立证据审查均PASS：原审查者核34项核心证据，root核35份副本与18条链接；host实际导入`server.ts`/`service.ts`，不是执行`dist/server.js`。卡0009/0004/0006已更新，但M2/M4整体仍未完成。记录见[当前聊天验证README](docs/validation/2026-12-12-current-dist-chat/README.md)。旧compiled CLI smoke保留其已通过状态且未重跑。

E1 Agent评测真实链路已核实可用，键盘driver初版静态复审PASS。run-001旧hash门禁失败后root重建personal-web，30源/26产物SHA均稳定；归档见[构建基准](docs/validation/2026-12-12-e1-dist-build/README.md)。run-002新hash preflight通过并启动了真实dist+Pi SDK faux页面和自有loopback Opik faux，但Enter未触发预期刷新GET，runner exit1。仅有3个页面启动GET与1个Opik dataset GET，写入为0，host/Chrome均exit0清理；所有失败raw/profile保留。原作者在准备新的CDP键盘driver副本，待静态复审；不能称E1浏览器通过。C3的MLflow Web产品设计草案已写成并等待用户确认，尚无实现代码作者或接线实现；项目完整性验收、配置、审批和diff交付仍是后续工作。整体Web、E1和E2均未因局部模块通过而自动完成。路线图、当前检查点和[恢复补记](docs/PROJECT-RESUME-2026-12-10.md)记录详细顺序与授权。

独立compiled CLI smoke此前通过原A QUALITY审查：7项loopback HTTP检查为200，POST/GET同run，实际macro-F1为0.7333333333333334；child以SIGTERM结束，不能证明优雅关闭。该项不包含浏览器或真实模型，也没有重跑，证据见[CLI smoke README](docs/validation/2026-12-10-compiled-cli-smoke/README.md)。

以下保留启动阶段的方向、技术来源和当时验证记录；状态沿用各段记录时点，若与上方当前阶段冲突，以上方及检查点/路线图为准。

历史快照：2026-12-03（Asia/Shanghai）。以下状态是当时的启动审查记录，不代表当前项目进度。M1已验收；W1 Web工作台已实现并通过接口/真实模型验证；M2会话可靠性后端/API已验证，浏览器交互待验收。D1业务/部署规格与TS质量复核关闭，17个D1定向测试文件83/83，Opik真实health、trace/spans/dataset/item读回、重复确认/receipt恢复、停服聊天隔离和重启持久性已验；验收时Opik保持健康，浏览器交互待验。D2本地数据、Label Studio同步/标注adapter及工作台UI/HTTP代码已实现。空project tasks首屏404窄处理的spec/quality已通过；D2定向测试83/83、全仓`npm run check`与personal-web build通过，REST 22项另独立复跑两次。更早24文件173/173是历史回归。真实Label Studio镜像、configured健康服务、账号/PAT/API身份已验；第四次新运行project 2、tasks 1/2、API annotation 1项写入/读回通过，重复sync和新adapter实例恢复无新增写入，reference label保留。停止Label Studio期间faux chat和新session断言通过，finally恢复running/healthy。主TEMP汇总脚本缺少`getCounts` helper而exit 1，末尾adapter复读跳过、mapping/blocked计数未知；该TEMP脚本已修复，但没有重跑全scenario。GUI仍待验；D2及完整个人首版尚未交付。独立只读/auth-refresh tail已exit 0、HTTP全200且无远端写入/阻断；主TEMP run原mapping/blocked aggregate counts仍未知，不能以tail的0替代。恢复入口见[项目检查点](docs/PROJECT-CHECKPOINT.md)，heartbeat每小时轮询而非实时事件监听。

## 已确定方向

基于 Pi 构建属于用户、可持续迭代的 coding agent。保留 TUI，并按用户已确认的新范围增加 DSH 风格本地 Web 工作台与只读轨迹。工程实现由本聊天承担；学习聊天只读消费 `docs/knowledge/`，学习任务不作为开发前提。不再比较底座。

完整架构、模块、里程碑与验收见 [首版设计](docs/superpowers/specs/2026-11-30-personal-agent-design.md)。

## 实测事实

| 项目 | 结果 |
| --- | --- |
| 初始目录 | 只有旧 RESEARCH.md，未初始化 Git |
| 本地规范 | 初始目录无适用 AGENTS.md；源码导入后根 AGENTS.md 已适用，用户也明确提供相同规范 |
| 工具 | Git 可用；Node v24.14.0、npm 11.9.0；上游声明 Node >=22.19.0 |
| GitHub 接入 | 无可用 GitHub 连接器；gh 不在 PATH，常用安装位置也未发现 |
| 身份 | Git Credential Manager 已有 CuiZhiyu712，经认证 `/user` API 核实；未打印或保存令牌 |
| 远端 fork | **已实际创建并二次核实** https://github.com/CuiZhiyu712/pi，fork=true，parent=earendil-works/pi |
| 上游 | 实测旧地址 https://github.com/badlogic/pi-mono 重定向至 https://github.com/earendil-works/pi |
| 固定 SHA | 3ba5859f119188e01c1442c4bdb82aa45af37465，本次查询时的 main；不是已经过本项目测试的稳定版本 |
| 包版本 | 固定提交的 coding-agent 为 1.7.0；版本号不能替代 commit 固定 |
| 许可证 | 固定提交 LICENSE 为 MIT，版权声明 Earendil Inc.；归档原文见 docs/upstream/LICENSE.pi |
| 本地源码 | 已在当前目录 checkout 固定 SHA，分支 personal/v1；origin 为用户 fork，upstream 为官方；原文档先备份并检查冲突 |

fork 使用 GitHub REST API 创建，并非把 clone 称为 fork。M1 已执行依赖安装、官方模型目录 hydration、上游和个人包构建、启动器测试及 Windows TUI 检查。W1 已执行 Web 构建、定向测试、HTTP/SSE验证，并使用用户明确提供的 DeepSeek 密钥文件完成真实回复和只读 ls 工具验证；密钥未写入仓库或浏览器。最终证据见知识索引，未 commit/push 本地定制。

## 复用与新增

复用 Pi：provider/model、agent loop、内置工具、JSONL 会话/分支/恢复/取消、TUI、扩展运行时。新增：自己的启动入口、品牌与 profile、工具策略、轨迹投影和查看器、验证与中文知识交接。

本次核实的接口：`ExtensionUIContext.custom/setHeader/setFooter/setTitle`；`ToolExecutionEndEvent.durationMs`；`TurnEndEvent.messageEntryId/toolResultEntryIds`；不进入模型上下文的 `appendEntry` custom entries；`AgentSession.subscribe/abort`；`SessionManager.getBranch/getEntries`。源码类型存在不等于运行时验收通过。

DSH 只作为样式和语义参考，已查看官方界面与部分布局源码，参考 SHA 为 841f76d3c51966375ebed9b25512ebce4ac02079，未复制代码或资产，来源见 Web 扩展设计。旧文档提到的每日调研自动化属于其他聊天历史，本次未核实、创建或修改。

## 参考与下一步

- [固定源码基线](https://github.com/earendil-works/pi/tree/3ba5859f119188e01c1442c4bdb82aa45af37465)
- [MIT 原文](https://github.com/earendil-works/pi/blob/3ba5859f119188e01c1442c4bdb82aa45af37465/LICENSE)
- [上游规范](https://github.com/earendil-works/pi/blob/3ba5859f119188e01c1442c4bdb82aa45af37465/AGENTS.md)
- [扩展类型](https://github.com/earendil-works/pi/blob/3ba5859f119188e01c1442c4bdb82aa45af37465/packages/coding-agent/src/core/extensions/types.ts)

来源与变更纪律见 [UPSTREAM.md](UPSTREAM.md)，机器记录见 [upstream.lock.json](upstream.lock.json)，启动步骤见 [使用说明](docs/usage.md)。M2 已完成取消、重启恢复、分支/fork、压缩和投影一致性的实现及定向验证；48项Web测试加9项启动器测试通过，完整check与Web构建通过。浏览器截图与交互仍待验，不以API测试替代，证据见[会话可靠性知识卡](docs/knowledge/0004-session-reliability.md)。

用户要求优先复用开源，已实际创建并核实Opik、MLflow、Label Studio三个远端fork。D1 Opik 2.3.9源码checkout未修改，个人Web适配器通过83项定向测试和复审；真实服务以已审 `start-local` 启动，health与完整trace/spans/dataset/item往返、停服聊天隔离及重启持久性通过。没有推送用户fork定制。浏览器TrustedRPC未配置，GUI待验，因此D1整体验收仍未关闭。Label Studio 1.23.2固定checkout保留LICENSE/NOTICE且完成REST契约审查；本地数据、sync/annotation adapter和UI/HTTP已实现。空首屏404修复spec/quality通过，83项D2定向测试及check/build通过，REST 22项独立复跑两次。第四次真实运行project 2、tasks 1/2、API annotation读回通过，重复sync和新adapter实例恢复无新增写入；停服务期间faux chat与新session断言通过。主TEMP验收脚本因缺少`getCounts` helper exit 1，聚合计数未知；修复仅在TEMP中，未重跑全scenario。GUI待验，D2未整体关闭；只读/auth-refresh tail已通过，但main TEMP run的聚合计数仍未知，详见[0014–0017知识卡](docs/knowledge/INDEX.md)。恢复步骤见[项目检查点](docs/PROJECT-CHECKPOINT.md)。MLflow仍仅有远端fork；E1 Slice 1五文件实现已获授权但尚未验收，E1/E2评测能力未完成。见[选型与fork记录](docs/research/2026-12-01-platform-selection.md)、[D1知识卡](docs/knowledge/0013-opik-data-export.md)、[Label Studio契约](docs/research/2026-12-02-label-studio-contract.md)和[路线图](docs/ROADMAP.md)。

