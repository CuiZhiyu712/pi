# Personal Agent 后续安排

## 2026-12-20 阶段路线图

**阶段 1–6 已通过本机隔离验收。** 任务链支持顺序执行、人工确认、恢复与末步评分。DeerFlow Java 已用真实 Spring Boot 服务和离线脚本模型完成只读联调。原有 W、M、D、E、P 编号继续用于查找实现和验收记录。

| 阶段 | 用户可完成的任务 | 对应范围 |
| --- | --- | --- |
| 1 · 隔离验收通过 | 打开工作台，完成会话和两类评测，遇到中断能继续 | W1、M2、D1/D2、E1/E2 的现有 Web 功能 |
| 2 · 隔离验收通过 | 在指定项目里批准一次修改，执行检查并核对结果 | P → M3 → W2 |
| 3 · 隔离验收通过 | 重启后查到执行历史，逐项启用受信任资源，恢复数据 | M4/M5、W3、M6 |
| 4 · 隔离验收通过 | 从模板创建智能体，选择数据并试跑 | 智能体版本、数据调用 |
| 5 · 隔离验收通过 | 对比两个智能体版本，定位退步原因 | 已发布版本的评测、反馈与回归 |
| 6 · 隔离验收通过 | 组合多个步骤，保存、复用和评测任务链 | 顺序编排、[批量评测与恢复](usage.md#批量评测任务链)、外部运行只读关联 |

### 阶段 1 · 验收现有工作台

[交付记录](WEB-DELIVERY.md)和[验收清单](WEB-ACCEPTANCE-CHECKLIST.md)覆盖 25 项 Web 操作。客户端 `7cebef22` 已通过 Windows BAT、浏览器和模拟平台验证。真实平台、付费模型与整机断电未测。

- [x] **启动与会话（N、A、B、C、H）**。验证启动、模型配置提示、切页保留草稿、工具轨迹、停止后继续、刷新和服务重启。确认分支、派生会话和压缩不会串改历史。覆盖窄屏、主题与键盘操作。
- [x] **Agent 数据与评测（D01–D03）**。从当前分支预览并确认导出，保存人工编写的任务集，发布后选定版本，用模拟模型运行。刷新后找回原运行，确认没有重复创建或发布。
- [x] **机器学习数据与评测（E01–E02、F01–F02、G01–G06）**。导入样本、回读标注、固定版本、提交预测文件、查看指标。验证 MLflow 未配置、断连、目标变化和迟到响应。结果未知时只读核对，保留本地结果。

**完成标准**为三条主流程在同一交付版本有可复查的结果，阻断问题已修复并回归。更新[交付记录](WEB-DELIVERY.md)和工作台内的路线图状态，分别列明模拟服务、真实平台和桌面入口的验证范围。真实付费调用和用户平台写入保持可选。

### 阶段 2 · 完成一次可控的编码任务

- [x] **项目配置 P**。Web 按启动工作目录保存模型引用、编码约定与检查命令。模型和约定从新会话生效，命令仅保存。已验证同名工作目录隔离、重启恢复和冲突保护。见[使用说明](usage.md#web-项目配置)和[验收记录](validation/2026-12-14-phase2-project/README.md)。
- [x] **工具审批 M3**。Web 默认只读。写入前展示目标和变更，执行命令前展示命令、目录和影响范围。Web 与终端共用文件和命令工具，覆盖真实路径、Windows 目录链接、拒绝、过期、取消、超时和非交互入口。终端验证了实际 CLI 工具注册，审批交互使用模拟界面。
- [x] **差异与交付 W2**。记录开始时的工作区状态，将工具调用与本轮文件变化、检查结果关联。明确已通过、失败、未运行和归属不明的变化。报告持久化见 M4。

**验收结果**见 [Chrome 验收记录](validation/2026-12-18-phase2-delivery/README.md)。在临时 Git 仓库中使用本机模拟模型。拒绝后文件字节不变，批准修复后，同一文件中用户已写的注释仍在。单独批准的 Node 检查通过，报告可核对输出和上一次文件差异。详见[操作说明](usage.md#逐项审批与交付报告)。

### 阶段 3 · 具备可长期使用的首版

- [x] **轨迹 M4/M5**。按会话、分支和运行编号保留工具状态、审批决定、耗时及用量来源。Web 在「交付报告」中分页查看，终端用 `/trace [页码]` 查看当前分支。已验证进程重启后恢复失败检查、前次差异和中断标记，未自动重放。见[重启验收](validation/2026-12-18-phase3-history/README.md)及[使用限制](usage.md#查看执行历史)。
- [x] **工具与技能 W3**。Web 逐项启用 Markdown 技能、CommonJS 工具扩展和本机 stdio MCP。展示来源、权限和状态，模型调用外部工具需逐次批准。验证了禁止通过 Pi 接口嵌套调用、停用清理和重启关闭。详见[配置示例](usage.md#受信任资源)和[浏览器验收](validation/2026-12-18-phase3-resources/README.md)。
- [x] **交付 M6**。记录首版版本和校验值，提供启动诊断、离线备份、校验恢复及[升级回退步骤](usage.md#升级与回退)。模拟 Opik 不可用时基础会话仍可工作，已验证同版恢复。见[首版验收与复现](validation/2026-12-18-phase3-release/README.md)和[知识卡 0050](knowledge/0050-controlled-runtime.md)。

**验收结果**为在独立临时目录从缓存安装依赖并构建，使用 Chrome 和本机模拟模型实际编辑文件、执行检查、重启工作台。审批、变更和失败依据均可查，中断审批没有重放。没有验证真实付费模型、跨版本迁移或整机断电。

### 阶段 4 · 通过配置创建智能体与调用数据

- [x] 提供模板复制、草稿、单条试跑、发布与版本回退。每个版本固定指令、模型引用、工具权限、输入输出格式和预算。
- [x] Agent 数据页提供本地 JSON 导入、版本选择、字段映射和读取授权。区分任务输入、知识资料、长期偏好与评分答案。跨项目需显式重新导入，未接入跨模块直接共享。

**验收结果**见[浏览器记录](validation/2026-12-18-phase4-studio/README.md)和[操作说明](usage.md#从工单模板创建智能体)。从模板创建缺陷分级智能体，只授权工单标题。发布两版后回退到 v1，验证旧配置、两次试跑和重启恢复。使用本地模拟及本机模型接口替身，未调用付费服务。

### 阶段 5 · 用任务结果评测智能体

- [x] 已发布版本使用单条试跑的授权规则和执行器，逐行独立运行。保留固定模拟，真实模型需确认。
- [x] 分类统计正确率与各类别表现。工程评分核对与输出对应的独立测试、改动范围和交付证据记录，不在评测进程运行项目命令。只有评分器读取参考答案。
- [x] 展示总样本、有效评分、失败、取消、耗时和可得费用。将人工复核后的失败样本保存为新数据版本，保留原始测试集。

**验收结果**见[浏览器记录](validation/2026-12-19-phase5-evaluation/README.md)和[使用说明](usage.md#智能体批量评测)。在相同两条模拟工单上，三个版本分别答对 2、1、2 条。复核退步行并保存回归集，服务重启后保留三份报告。未调用付费模型。

### 阶段 6 · 组合和复用任务链

- [x] 从步骤列表选择已发布的智能体版本、关联输入输出、设置人工确认点和失败处理，保存为可复用模板。首版支持 1 至 10 步顺序运行。条件分支、并发、定时触发和图形画布留待实际任务验证需求。
- [x] 运行固定模板版本、样本和数据快照。逐步保存尝试记录，支持暂停、恢复、取消和整链最终输出评分。用户可将已查看的外部运行编号关联到本次执行。结果未知时禁止重放。
- [x] 批量评测固定数据版本，对比同数据与评分规则下的链版本，定位退步样本。人工复核后保存回归集，并复用既有链配置发布复测版本。覆盖审批后恢复、取消保留结果和原版本不变。

**验收结果**见[第六阶段记录](validation/2026-12-19-phase6-chain/README.md)及[任务链操作](usage.md#组合和运行任务链)。两名智能体完成工单分级和复核，在等待确认时重启。批准后只保存一次结果，末步评分正确。另用本机模型接口验证第二步失败后只重试失败步骤。

### 可选接入与开源复用

- **Java 工程智能体**。已用 `deerflow-java` 提交 `b4593c8` 的隔离演示验证首次测试失败、修复一次及复验通过。工作台读取了五条验证记录和最终补丁，见[实测记录](validation/2026-12-20-deerflow/README.md)。启动、三次审批、事件流和取消仍由 Java 侧负责。后续接入写操作前需处理请求去重和断线核对。
- **开源选型**。先检查已有 Pi、Opik、Label Studio、MLflow 四个 fork。新增能力优先寻找活跃、高 Star 的开源项目，按许可证、Windows 支持、接入成本和故障隔离筛选。选定后独立 fork，固定版本和提交，先验证一条用户路径再扩大接入。
- **候选与依据**。浏览器回归参考 Playwright，审批参考 OpenCode，任务编排先评估仓库内 Pi Durable 的实验性能力，再比较 Mastra。需要可视化时比较 Langflow 与 xyflow，需要文档检索时评估 RAGFlow。详见[组件分析、候选项目和 Java 接口](research/2026-12-13-agent-platform-roadmap.md)。

## 历史进展与原始阶段记录

以下内容保留当时的实施顺序、测试结果与证据链接。阶段优先级以上方路线图为准，当前 Web 验收范围见[交付说明](WEB-DELIVERY.md)。

2026-12-04 用户调整当前优先级：先完成既有 Web 工作台布局与交互，再做完整性测试。九文件改动的根check、定向测试、build与最终quality review均通过；新dist真实Chrome合成fixture通过五种常用视口和390×320聚焦交互验收，具体范围见[知识卡0023](knowledge/0023-web-responsive-interaction.md)及[本地验收报告](validation/2026-12-04-web-ui/README.md)。本地UI子模块已验收，真实Pi会话及Opik/Label Studio完整平台操作仍待验。未接通的评测能力不作为已可执行产品入口。E1 Slice 3c-2a准备组件与3c-2b单项结果publisher均已通过最终验收；3c-2b SPEC/quality与根复跑130/130，根完整check session21495 exit0，详见[知识卡0025](knowledge/0025-opik-run-item-results.md)。3c-2c controller生命周期source-only组件已于2026-12-05验收：SPEC与quality最终复核PASS，作者69/69与完整check exit0，root清理后integration 1/1，见[知识卡0026](knowledge/0026-evaluation-controller-lifecycle.md)。controller源码已挂接publisher与finalizer，3c-2e于2026-12-06完成源码层挂接与显式恢复验收（见[0028](knowledge/0028-controller-finalization-hooks.md)）；0029完成source-only comparison投影，但网络编排和Web比较功能、Slice 4 HTTP/UI未完成。范围见[界面完善计划](superpowers/plans/2026-12-04-web-interface-polish.md)。

更新：2026-12-10。按用户指定顺序：D1 Agent数据 → D2 ML数据 → E1 Agent评测 → E2 ML评测 → 项目配置 → 写入/命令审批 → diff与交付报告。数据与评测各有独立的Agent和机器学习模块，不要求共用一个底座。优先选择活跃、高star开源项目并fork，在其能力上做适配。状态以实际验证为准；实现由构建聊天负责，知识卡供学习聊天只读消费。

## 当前基线

### 2026-12-12 当前Web闭环状态

0039–0044本地ML source-only子模块与0046评测HTTP/host模块分别完成验收；0045是已通过双独立审查并完成知识交接的C3 source-only子模块。编号不表示0039–0045连续完成，C3尚未接产品HTTP/UI或真实MLflow。0047面板源码、定向测试、统一check与build均通过，真实浏览器两轮也已覆盖1440×900、390×320和390×844；原B QUALITY最终PASS。root已全文复读卡和README，并对95份证据副本长度/字节/双SHA、48张PNG及31条本地链接独立核验，最终EXIT0；root接受0047知识交接完成，日期2026-12-12。这是证据核验，不是产品测试重跑。实际验证包含GET-only刷新/重开、错误JSON不产生额外POST、有效新提交、双向滚动、主题和禁用态；评测run准确率0.75、macro-F1 0.7333333333333334、provenance unknown。详见[0047卡](knowledge/0047-ml-evaluation-web-panel.md)与[浏览器验证README](validation/2026-12-12-ml-evaluation-browser/README.md)。

2026-12-12当前聊天流程真实页面验收PASS，原独立审查者完整34项核心证据PASS；root核对35份来源副本及18条链接。host实际导入`server.ts`/`service.ts`，不是执行`dist/server.js`；PID 24220→16892是服务进程重启，不是整机重启。六个faux回合、37项loopback HTTP、3项SSE 200及恢复后的第六次请求通过。相关知识卡0009/0004/0006已更新，但M2/M4总体仍未完成。执行证据见[当前聊天验证README](validation/2026-12-12-current-dist-chat/README.md)。

独立compiled CLI smoke此前已通过原A QUALITY审查，仍使用原8个源码/4个dist SHA，不重跑；证据见[CLI smoke README](validation/2026-12-10-compiled-cli-smoke/README.md)。它不代替浏览器验收。E1 Agent评测浏览器准备已增加键盘操作并通过静态复审；旧preflight因一项63字符的dist预期值在服务启动前退出。root重建personal-web确认30源码/26产物身份稳定；新driver副本待修正预期SHA并复审，浏览器尚未运行。详见[构建基准](validation/2026-12-12-e1-dist-build/README.md)。C3的MLflow Web产品设计草案等待用户确认，暂无实现作者或接线代码。下一步继续完成当前Web操作闭环和项目完整性验收；输入/工件、终态、容量平台、训练、配置、审批和diff交付仍后置，Web、E1和E2整体尚未完成。

最新Web交付（2026-12-07）：[0038](knowledge/0038-evaluation-workbench-ui.md)完成E1共享导航、原生dialog、一次mount和DSH局部样式；原完整浏览器流程、短屏/停止轮询补证与CSS亮暗颜色收口均通过原SPEC→QUALITY。最终作者check83910/build通过；Sol核实际dist及归档证据，没有重复旧19/109项。此结论是隔离Chrome+自有HTTP/SSE合成fixture的本地Web子模块验收，未启停用户产品服务，也不代表真实Pi/平台、模型、断电或完整E1已验收。下方“C未交付/无新dist/无共享页面”保留各阶段历史。

最新E2局部交付：[0039](knowledge/0039-ml-evaluation-persistence.md)本地运行持久化闭环已验收，沿0030/0032完成预测解析→固定数据/标注版本→计算→原子保存独立run→同ID恢复。源码及补测独立SPEC→QUALITY通过；root初轮24项/check19839、作者最终service12项/check63110通过，执行来源和未变store13项见卡。知识卡/索引/来源记录已同步，无产品HTTP/UI或MLflow闭环。

最新E2传输子模块：[0040](knowledge/0040-mlflow-tracking-client.md)完成固定MLflow v3.18.0 Tracking九方法客户端；最终SOURCE SPEC→QUALITY PASS，作者最终23/23与完整check33000 EXIT0。Sol核最终双SHA/完整原始日志，独立23项发生最后test格式化前；无production regex修复，原末尾换行静态P2已撤回。未结束错误体超限取消的见证补测为非阻断待补覆盖。本片只有source adapter，没有真实MLflow部署、业务写入或产品main/HTTP/UI接入。

2026-12-10 E2 A本地发布存储子模块：[0041](knowledge/0041-mlflow-publication-store.md)完成并通过独立SOURCE SPEC→QUALITY；作者最终21/21、完整check44258 EXIT0。生产源码SHA `DBC860C20780691F65E2E341713C4918E772709F9E2EB200D1FDA6971459EBA7`未随receipt补测改变，最终测试SHA `DDD50F3C7FDDE48F9B364575F8B98BF565D3215486CE4C6D6E52A15EC6E870C8`；root核对原始日志及哈希、没有亲自重跑。此片仅为本地intent、claim与receipt store；没有真实MLflow请求、部署或产品HTTP/UI，也不代表完整E2。

MLflow B run preparation合同[正式设计](superpowers/specs/2026-12-10-mlflow-run-preparation-design.md)与[实施计划](superpowers/plans/2026-12-10-mlflow-run-preparation.md)已执行并完成本地source子模块验收。最终源码SHA `87FB762E435F83F2E7B7F3199DBE7B6F7665A62C23B31173E87B1B06087DA742`，test SHA `C0005627CF8809054AFDDEB927B4E9E3D2A221069CD2735DE43873A50EEB7926`；作者最终67/67 EXIT0、完整check session21243 EXIT0（2909 files/36s/No fixes，既有npm配置warnings）。SOURCE SPEC及独立QUALITY最终PASS；root全文读取最终test/check raw与哈希，没有亲自重跑。有效P2由两条作者RED复现并以接受时固定evaluationId、baseUrl和原signal引用关闭，不克隆signal、不深度冻结input、不增加API。知识交接[0042](knowledge/0042-mlflow-run-preparation.md)及原始验证归档[README](validation/2026-12-10-mlflow-run-preparation/README.md)已完成。B只实现本地首次claim后的experiment/run创建与只读恢复/关联，不含真实MLflow请求/部署、产品HTTP/UI、C指标、inputs/工件、终态、容量历史或完整E2。该段记录写入时，下一项是制定C正式合同与计划；后续C合同冻结、C1验收及当前C2状态见下文。

2026-12-10 E2 C1固定结果投影：[0043](knowledge/0043-mlflow-result-projection.md)完成本地source-only验收。源码SHA `2A1AB73AEAF9F0BCF8AF4982C13CBA208774A34E97BE75B11B15DB040504EB2D`、test SHA `DDCF8CD8FFF347FC587B1E467C1730DD42ABEAC310590F6296D313244921DDFA`；只从0039 winner生成两指标、八params和payload hash，不做IO、claim、LogBatch或HTTP，不代表指标已发送或provenance已认证。作者9 tests/3 suites EXIT0、完整check EXIT0（2911 files/36s/No fixes）；SOURCE SPEC及独立QUALITY最终PASS，root全文核原始输出和哈希，没有亲自运行。原始证据见[验证README](validation/2026-12-10-mlflow-result-projection/README.md)。C2本地结果claim store已完成验收，见[0044](knowledge/0044-mlflow-result-store.md)及[C2验证README](validation/2026-12-10-mlflow-result-store/README.md)；真实MLflow请求/部署、inputs/工件、终态、容量/历史、产品HTTP/UI及完整E2仍未验收。

2026-12-10 E2 C2本地结果claim store：[0044](knowledge/0044-mlflow-result-store.md)完成本地source-only验收。源码SHA `839892E29490CEB5211637865073354272D9EF4535819C0ABB569360C52FDC84`、最终test SHA `E0F04EFC4AC036BB63C062A40C9DFF0D4DC341E8D1EC7CC2ED83498ED821E7B5`；作者15/15与完整check session34512 EXIT0（2913 files/39s/No fixes，既有npm配置warnings），原SOURCE SPEC与独立QUALITY最终PASS。root全文读取源码、测试和原始验证输出并核SHA，独立字节核验44份归档副本，没有亲自运行测试/check。计划清单与验证来源见[C2计划](superpowers/plans/2026-12-10-mlflow-result-store.md)及[验证README](validation/2026-12-10-mlflow-result-store/README.md)。C2只保存本地claim和调用层receipt，不执行LogBatch、不证明远端当前存在。C3实施计划[已通过独立PLAN SPEC](superpowers/plans/2026-12-10-mlflow-result-publication.md)，SHA `C9EDA74A6F9493EC71B3150CD3D0C5DC827C4CE732C64C4BD2115381DA4FDB64`；C3源码/测试已冻结且作者30/30、完整check通过，但独立SOURCE SPEC被中断，尚无独立双审或0045交接，网络发布未验收。完整E2仍缺真实MLflow请求/部署、inputs/工件、终态、容量/历史、产品HTTP/UI与跨run比较。

最新浏览器模块（2026-12-07）：[0037](knowledge/0037-evaluation-browser-panel.md)完成独立controller/mount源码双审、19项定向与完整check41222，以及知识交接；轮询/cancel静态P2经已有同步刷新时序反证后撤回，未为此增加代码/镜像测试。C的[主界面挂载计划](superpowers/plans/2026-12-07-evaluation-workbench-mount.md)独立PLAN SPEC PASS，唯一Luna max作者已在共享client/index/styles实施，负责唯一check/build与实际浏览器faux fixture。B知识文档与C源码按互不共改范围并行，root已核0037并登记INDEX。C尚未交付，不把源码组件说成已上线界面；真实平台、模型和断电范围保持未验。C后仍按E2→项目配置→写入/命令审批→diff报告顺序推进。

最新HTTP接入（2026-12-07）：[0036](knowledge/0036-evaluation-http-host.md)完成E1固定路由与宿主main/close接入，独立SOURCE SPEC/QUALITY通过，root35项定向及B作者类型修后完整check49195通过。B独立面板原SPEC两项阻断（普通清空expected、发布200坏JSON后的未知结果）已有三项旧码RED和修后19项GREEN，最终check41222通过，原SPEC窄复核与独立QUALITY尚未完成。下一步先完成B，再由唯一作者挂共享导航/dialog/DSH样式，build并验证实际浏览器faux fixture；尚无新dist或可操作评测产品界面。E2结果持久化/MLflow与其后项目配置、工具审批、diff报告继续按既定顺序，真实平台/模型和断电范围不扩大。下方“当前没有E1路由”等为此前历史。

最新常驻服务前置（2026-12-07）：[0035](knowledge/0035-evaluation-integration-facade.md)完成source facade/安全DTO与知识交接，取消初始化竞态有正式RED→GREEN，源码SPEC/QUALITY最终通过，作者最终14+10及完整check99709通过。A HTTP/server与B独立面板计划均PLAN SPEC PASS，按互不共改文件并行实施后，C单作者挂共享client/index/styles、build和浏览器fixture。当前还没有E1产品路由/界面，真实平台/模型及断电边界不扩大；下方facade尚在计划阶段等段落是历史。

最新发布确认前置（2026-12-07）：[0034](knowledge/0034-evaluation-publication-consent.md)已通过9/9、完整check57863与独立SPEC/QUALITY，确认同时绑定本地内容与固定目标；没有新增preview sidecar，未改原publisher恢复协议。后续[常驻facade计划](superpowers/plans/2026-12-06-evaluation-integration-facade.md)已独立PLAN SPEC PASS，接着实现安全DTO/生命周期，再并行HTTP与面板、单作者挂接共享页面。当前尚无评测产品入口，下面“确认接口仍在核查”是历史状态。

最新启动身份前置（2026-12-06）：[0033](knowledge/0033-evaluation-run-request-identity.md)已完成本地持久请求防重及完整snapshot绑定；新10/10、旧92/92、完整check与独立SPEC/QUALITY通过。下一步接入常驻评测服务，再按固定DTO并行开发HTTP与浏览器面板，最后串行挂接共享页面。发布确认须绑定内容与服务端目标，运行/恢复/终结保持独立操作；当前正在核查这些接口，未称HTTP/UI可用。下段“先完成请求防重”为此前状态。

最新只读接入（2026-12-06）：[0031](knowledge/0031-evaluation-comparison-read-service.md)已完成E1 GET比较编排，父status与association仅作观察，不确认远端终结；[0032](knowledge/0032-ml-exact-annotation-reader.md)已完成按ID读取D2历史snapshot的本地入口。两项独立SPEC/QUALITY双PASS，最终新test组合19/19（14+5）、完整check65656 exit0。无产品HTTP/UI或真实平台闭环；下一步先完成已启动的Web请求防重，再facade、HTTP与面板挂接。下述较早“无网络编排”等描述保留该片初验时点，当前以本段为准。

2026-12-06 E2局部验收：[0030](knowledge/0030-ml-local-evaluation-metrics.md)完成纯本地JSON预测解析、固定annotation test金标配对和分类指标计算，独立SPEC/QUALITY双PASS，作者6/6与9/9，补测后完整check94110 exit0。MLflow仍只有fork；本片没有部署服务、保存评测结果、接入HTTP/UI或跨run比较，不视为完整E2。E1 controller终结挂接及比较投影的知识交接见0028/0029，后续优先完成比较只读编排与工作台接入。

M1已完成；W1已实现，2026-12-04九文件界面完善通过quality review，真实Chrome合成fixture本地布局/交互子模块已验收，详见知识卡0023；真实Pi会话和平台操作端到端仍待验。M2生命周期、恢复、分支/压缩和HTTP/SSE已实现并通过48项Web定向回归及独立规格/质量复审，完整Pi浏览器流程仍待验，见知识卡0004/0006。新增平台选型、远端fork和固定来源记录见[开源选型](research/2026-12-01-platform-selection.md)。D1业务/部署规格与TS质量复核关闭，83/83定向测试、完整check/build通过；真实Opik health、trace/3 spans/dataset/item读回、离线聊天隔离和重启持久性通过。Opik验收结束时健康运行，浏览器TrustedRPC未配置；本轮Chrome合成fixture只读取本地Opik状态，真实分支preview/导出仍待验。D2本地数据集、同步/标注adapter、UI/HTTP已实现。空project首屏404适配的spec/quality关闭，83项D2定向测试及full check/build通过，REST 22项另独立复跑两次。第四次真实运行的project/tasks/annotation API写入读回、重复sync、新实例恢复、停服务期间faux聊天断言通过。主TEMP验收脚本缺少`getCounts`而exit 1，main run aggregate counts仍未知；独立只读/auth-refresh尾部已exit0，所有HTTP 200且writes/blocked/non-auth mutation attempts均0，fresh/repeat恢复内容一致，但tail计数不覆盖main run unknown。服务已恢复healthy；Chrome合成fixture只读取本地ML状态/数据集，真实文件导入和标注GUI仍待验，D2整体完成日期留空。[项目检查点](PROJECT-CHECKPOINT.md)记录恢复步骤；每小时heartbeat是定时检查，不是实时事件监听。旧24文件173/173为历史回归。MLflow仍只有fork；E1 Slice 1五文件于2026-12-03通过spec/quality最终双PASS、24/24定向测试、D1回归8/8、完整`npm run check`和Opik只读smoke；Slice 2（2a+2b）于2026-12-03通过spec/quality最终双PASS，runner 7/7、2b task set/run store/controller 三文件38/38，修复后根独立完整`npm run check` exit 0。Slice 2为source-only，未构建dist、未接HTTP/UI、未写Opik远端对象。Slice 3a/3b/3c-1子模块已分别完成验收；3c-1 spec与quality独立最终复核各49/49，根串行49/49、完整check session5261 exit 0，详见[知识卡0022](knowledge/0022-evaluation-execution-timing.md)。3c-1为source-only，未新建dist、未真实写E1 Opik或接产品HTTP/UI；3c-2a远端身份与experiment准备组件已完成验收（SPEC与quality独立最终PASS，各93/93；根五文件组合93/93，完整check session52815 exit0，详见[知识卡0024](knowledge/0024-experiment-preparation.md)）；3c-2b单项publisher已验收（SPEC/quality最终PASS、根独立130/130、完整check session21495 exit0，见[知识卡0025](knowledge/0025-opik-run-item-results.md)）。3c-2c controller生命周期source-only组件已于2026-12-05验收（见[知识卡0026](knowledge/0026-evaluation-controller-lifecycle.md)）；3c-2c验收时controller源码调用preparer、runner与publisher，构造点仅在tests；3c-2e现已源码接入finalizer并提供显式finalize恢复（见[0028](knowledge/0028-controller-finalization-hooks.md)），但仍无产品integration/HTTP/UI。0029同版本comparison投影已source-only验收（见[0029](knowledge/0029-evaluation-comparison-projection.md)）；comparison网络编排、Slice 4和完整E1仍未完成。

## 分阶段安排

E1 Slice 3a 于2026-12-04完成基础模块验收：A/B spec→quality 最终双 PASS，A 各自11/11、B各自13/13，根串行组合24/24，修后完整 `npm run check` exit 0（Biome 2,862 files/42s/No fixes applied）。Slice 3b task-set publication 于2026-12-04通过 spec/quality 最终双 PASS，各自65/65；根组合65/65，修后完整 check session 13004 exit 0（Biome 2,866 files/41s/No fixes applied）。Slice 3c-1开始时间子片于2026-12-04通过 spec 与 quality 独立最终复核，各自49/49；根组合49/49（session 68298），完整check session5261 exit0（Biome 2,866 files/45s/No fixes applied），详见[知识卡0022](knowledge/0022-evaluation-execution-timing.md)。3a/3b/3c-1均为source-only，未新建 `dist/`、未真实写入 E1 Opik、未接产品HTTP/UI；3b仅实现dataset/items发布、完整读回、snapshot与receipt，不接 LocalRunController 的 experiment/trace/score调度，3c-1只保留本地样本开始时间。3c-2a远端身份与experiment准备组件已完成验收（SPEC与quality独立最终PASS，各93/93；根五文件组合93/93，完整check session52815 exit0，详见[知识卡0024](knowledge/0024-experiment-preparation.md)）；它是source-only，未新建dist、未真实写入E1 Opik或接HTTP/UI。3c-2b单项结果publisher已完成并验收，见[知识卡0025](knowledge/0025-opik-run-item-results.md)；3c-2c controller lifecycle组件已完成source-only验收，详见[知识卡0026](knowledge/0026-evaluation-controller-lifecycle.md)；3c-2c验收时controller构造点仍仅在tests。3c-2e已源码挂接finalizer与显式恢复（见[0028](knowledge/0028-controller-finalization-hooks.md)），但没有产品integration/HTTP/UI；0029同版本comparison投影已source-only验收（见[0029](knowledge/0029-evaluation-comparison-projection.md)），网络编排、Slice 4与完整E1仍未完成。范围与限制见[知识卡0020](knowledge/0020-opik-evaluation-claims.md)、[知识卡0021](knowledge/0021-task-set-publication.md)、[知识卡0022](knowledge/0022-evaluation-execution-timing.md)及[知识卡0025](knowledge/0025-opik-run-item-results.md)。

| 顺序 | 阶段 | 要加入的内容 | 完成标准 | 前置 |
| --- | --- | --- | --- | --- |
| 已实现，本地UI已验 | M2 会话与执行可靠性 | 准备/执行/取消/恢复状态；重复取消、重连、重启、fork/branch、压缩、失败与重试一致性 | 成功/失败/连续取消/取消后重发回归；重启识别中断；实时与恢复语义一致；保留Pi原生会话。后端/API与本地合成UI已验；真实Pi会话端到端待验 | W1 |
| API与本地合成UI已验，真实平台GUI待验 | D 数据中台 | D1：Pi分支显式导出至Opik trace/span和dataset item；D2：本地ML数据、Label Studio显式导入、人工标注及不可变标注快照回读 | D1真实Opik health/API往返、重复/receipt恢复、停服聊天隔离和重启持久性已验；本轮Chrome仅读取本地Opik状态，真实分支预览/导出待验。D2空首屏404修复双审通过、83项定向测试和check/build通过；真实API project/task/annotation写入读回、重复sync、新实例恢复和停服聊天隔离已验；本轮Chrome仅读取本地ML状态/数据集，真实文件导入/标注GUI待验。TEMP主汇总脚本exit1的mapping/blocked aggregate仍未知；独立GET/auth-refresh tail通过且无写入，但不能替代主run计数；因此D整体未完成。 | M2 |
| 当前进行 | E 评测中台 | E1 Agent：Opik数据集实验、任务得分、失败分类；E2 ML：MLflow记录训练参数、指标、模型/数据引用并对比运行 | 固定数据与配置可重跑；单例结果可追溯；区分业务失败/基础设施错误/取消；先faux/本地指标验收，真实模型费用需显式启动。E1 Slice 1 于2026-12-03验收（只读快照，24/24定向测试、D1回归8/8、check与只读真实 smoke 通过）；Slice 2（2a+2b）于2026-12-03验收（spec/quality双PASS，runner 7/7、task set/run store/controller 38/38，修复后根独立完整check exit 0）；Slice 3a 于2026-12-04验收（A/B spec→quality双PASS；A各自11/11、B各自13/13、根组合24/24、修后完整check exit 0）；Slice 3b 于2026-12-04验收（spec/quality各自65/65，根组合65/65，修后完整check session13004 exit0）；3c-1时序子片于2026-12-04验收（spec与quality独立各49/49、根组合49/49、修后完整check session5261 exit0，见[0022](knowledge/0022-evaluation-execution-timing.md)）。Slice 2/3a/3b/3c-1均为source-only、未新建dist或接产品HTTP/UI；3a基础客户端/claim未接run controller，3b只完成task-set dataset/items发布和读回，未做真实E1 Opik写入或远端experiment/trace/score，3c-1只增加本地真实样本时间证据。3c-2a远端身份与experiment准备组件已完成验收（SPEC与quality独立最终PASS，各93/93；根五文件组合93/93，完整check session52815 exit0，详见[知识卡0024](knowledge/0024-experiment-preparation.md)）；它是source-only，未新建dist、未真实写入E1 Opik或接HTTP/UI。3c-2b单项publisher已验收（130/130，见[知识卡0025](knowledge/0025-opik-run-item-results.md)）；3c-2c controller生命周期组件已验收（见[0026](knowledge/0026-evaluation-controller-lifecycle.md)），3c-2d experiment-finalization source-only组件于2026-12-06验收（SPEC/quality最终PASS、35/35、完整check EXIT0，见[0027](knowledge/0027-experiment-finalization.md)）；3c-2e已完成controller源码挂接（见[0028](knowledge/0028-controller-finalization-hooks.md)），仍无产品HTTP/UI。0029完成source-only comparison投影，但comparison网络编排、Slice 4与完整E1仍未完成。E2本地source子模块0039-0044已分别验收并登记；0043 C1为固定payload纯投影，SOURCE SPEC与独立QUALITY最终PASS，作者9 tests/3 suites EXIT0、完整check EXIT0（2911 files/36s/No fixes），不做IO、claim、LogBatch或HTTP。0044 C2本地结果claim store源码SHA `839892E29490CEB5211637865073354272D9EF4535819C0ABB569360C52FDC84`、test SHA `E0F04EFC4AC036BB63C062A40C9DFF0D4DC341E8D1EC7CC2ED83498ED821E7B5`；作者15/15、完整check session34512 EXIT0（2913 files/39s/No fixes），SOURCE SPEC和独立QUALITY最终PASS。root全文核双SHA、原始输出并逐字节核44份归档副本，没有亲自运行测试/check。详见[0044知识卡](knowledge/0044-mlflow-result-store.md)、[验证README](validation/2026-12-10-mlflow-result-store/README.md)及[C2计划](superpowers/plans/2026-12-10-mlflow-result-store.md)。C2仅保存本地claim与调用层receipt，不执行LogBatch、不证明远端对象当前存在。C3源码/测试已冻结，作者30/30与完整check通过；独立SOURCE SPEC中断，未完成双审或0045交接；真实MLflow发布及完整E2仍未验收。 | D |
| 第四步 | P 项目配置 | 每仓库工作区、环境、检查/测试命令、模型配置引用与编码约定 | 切换项目不串配置；凭证不写仓库；保存命令不等于执行授权 | E |
| 第五步 | M3 可控写入与命令 | workspace 真实路径/junction 边界；写文件、edit、shell 的审批 UI；超时、输出限制和可见拒绝原因 | 未批准不执行；越界/链接绕过被拒绝；取消传播到工具；非交互不默许；浏览器/TUI边界一致 | P、M2 |
| 第六步 | W2 diff 与交付报告 | 文件预览、真实 Git diff、每轮工具与改动关联、检查证据和未完成项报告 | 只展示真实文件/差异/验证结果；失败可追溯；不自动回滚用户修改；报告标明未运行检查 | M3 |
| P1 | M4/M5 轨迹深化 | 自有元数据持久化、时间与 token 来源、历史分页、分支定位、TUI /trace | 重启后已有耗时可追溯；旧会话降级；历史翻页保持选中/跟随状态；长输出不卡顿 | M2、W1 |
| P2 | W3 技能和 MCP | 受信任 Pi 扩展、技能列表、MCP 生命周期、工具来源和权限展示 | 插件来源可查；卸载/切换释放资源；工具审批不被嵌套调用绕过 | M3 |
| 首版收尾 | M6 交付与回归 | 一键构建/启动、诊断、固定版本、评测回归、安装升级说明和知识交接 | 从干净环境完成真实 coding 流程；所承诺能力全部有证据；评测平台已有能力不重复实现 | 以上首版必需项 |

E1 Slice 3c-1已于2026-12-04完成本地样本 `startedAt` 子模块验收，见[知识卡0022](knowledge/0022-evaluation-execution-timing.md)及[根维护的时序计划](superpowers/plans/2026-12-04-evaluation-execution-timing.md)；未增加远端hook。3c-2a远端身份与experiment准备组件已完成验收（SPEC与quality独立最终PASS，各93/93；根五文件组合93/93，完整check session52815 exit0，详见[知识卡0024](knowledge/0024-experiment-preparation.md)）；3c-2b单项publisher也已验收（SPEC/quality最终PASS、根独立130/130、完整check session21495 exit0，见[知识卡0025](knowledge/0025-opik-run-item-results.md)）。两个组件均为source-only，未新建dist、未真实写入E1 Opik或接HTTP/UI。3c-2c已完成source-only controller生命周期验收（见[0026](knowledge/0026-evaluation-controller-lifecycle.md)）；构造点仍仅在tests，没有产品integration/HTTP/UI。3c-2d终结组件已于3c-2e源码挂接到controller（见[0028](knowledge/0028-controller-finalization-hooks.md)）；0029同版本comparison投影已source-only验收，但网络编排、Slice 4 HTTP/UI和完整E1仍未完成。

每轮先完成一个可运行的闭环，再加入下一项；需要拆分时按“运行路径 + 测试 + 知识卡”交付，不把所有 UI 占位一次堆进主界面。

Opik、MLflow、Label Studio 保持独立仓库与服务，通过适配器接入工作台；Pi 继续负责执行和原生会话。先完成各自数据与指标闭环；coding 评测中的任意 shell/写文件任务在 M3 边界完成前不从工作台自动执行。MLflow 记录训练实验不等于本轮承诺 GPU 调度或任意训练代码执行。

## 暂缓内容

桌面安装包等工作台和工具边界稳定后再做；多 agent 编排先于实际需求不引入；自动任务、云同步、远程多用户访问、插件市场均不进入当前首版。不会以 DSH 的“一切皆插件”架构替换已确定的 Pi 底座。

## 工程与学习衔接

每个模块验收完成，同批更新 docs/knowledge 的真实符号、数据流、取舍、验证和失败模式。学习卡中的练习为可选内容，不是用户必须先完成的开发依赖。已有稳定编号不因 Web 阶段插入而重排。

参考：[首版总设计](superpowers/specs/2026-11-30-personal-agent-design.md)、[Web 扩展设计](superpowers/specs/2026-11-30-web-workbench-design.md)、[知识索引](knowledge/INDEX.md)。
