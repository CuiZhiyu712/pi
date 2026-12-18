# 数据与评测模块：开源选型与 fork

日期：2026-12-01；状态更新：2026-12-03（Asia/Shanghai）。来源审查与远端fork已完成。D1业务、部署规格及TS质量复核关闭，17个测试文件83/83、完整check/build通过；Opik已启动并通过真实health、trace/spans/dataset/item读回、离线聊天隔离和重启持久性验证。浏览器交互仍待验，数据中台整体尚未完成。D2本地数据、Label Studio同步/标注adapter及工作台UI/HTTP已实现并通过各自独立审查；最新全仓check（2843个文件、exit 0）和24个Node测试文件173/173、personal-web build通过。Label Studio镜像拉取未完成，服务、容器、账户和真实API均未启动或验证；Browser TrustedRPC不可用，GUI待验。MLflow仍只有fork。用户明确要求Agent与机器学习分成两个模块，优先开源、高star、进行fork。Pi底座和已有工作台继续保留。

## 已核实的候选

星数、默认分支、是否归档、最近提交直接读取 GitHub REST API，采样时间见 [原始记录](2026-12-01-open-source-candidates.json)。星数是当日观测，不是固定承诺。候选均未归档。

| 项目 | 当日 star | 许可核实 | 本轮决定 |
| --- | ---: | --- | --- |
| [Opik](https://github.com/comet-ml/opik) | 23533 | Apache-2.0，读取固定 release 许可证 | Agent 数据集、追踪和评测主平台，fork |
| [MLflow](https://github.com/mlflow/mlflow) | 29040 | Apache-2.0，读取固定 release 许可证 | ML 实验、指标、模型/数据引用和评测比较，fork |
| [Label Studio](https://github.com/HumanSignal/label-studio) | 28799 | Apache-2.0，读取固定 release 许可证 | ML 样本管理和标注界面，fork |
| [Langfuse](https://github.com/langfuse/langfuse) | 38046 | API 为 NOASSERTION；实际根许可为 MIT 核心 + 单独企业许可目录 | 可行备选；避免同阶段部署重复追踪平台，未 fork |
| [DeepEval](https://github.com/confident-ai/deepeval) | 19790 | API 标注 Apache-2.0，未做逐目录审查 | 专项评测框架候选，先不增加第二套评测执行器 |
| [Ragas](https://github.com/vibrantlabsai/ragas) | 16489 | API 标注 Apache-2.0，未做逐目录审查 | RAG 专项留待实际需求；旧组织已重定向 vibrantlabsai |
| [DVC](https://github.com/treeverse/dvc) | 16013 | API 标注 Apache-2.0，未做逐目录审查 | 数据/产物版本管理候选；旧组织已重定向 treeverse，首轮不新增 fork |

选型判断：不强求同一个产品同时承担 Agent 与 ML；各自复用成熟界面与 API。相对从零开发，主要新增价值是 Pi 事件映射、样本来源、数据版本关联、评测配置与报告。不是将 fork 改名后称为全部原创。

## 已选来源与维护方式

| 用途 | 用户远端 fork | 集成基线 release | 固定 SHA |
| --- | --- | --- | --- |
| Agent | [CuiZhiyu712/opik](https://github.com/CuiZhiyu712/opik) | 2.3.9 | e74191da38197bbc47c24947736e99ed5c9de5f6 |
| ML 实验/评测 | [CuiZhiyu712/mlflow](https://github.com/CuiZhiyu712/mlflow) | v3.18.0 | ba41106d110b67096384da12b6b85473457598db |
| ML 数据/标注 | [CuiZhiyu712/label-studio](https://github.com/CuiZhiyu712/label-studio) | 1.23.2 | df96d79183156e556d91825d15fa7721f1145e1a |

fork在用户已验证账号创建，随后GET校验fork=true与parent.full_name；不是本地clone的别名。审查凭证仅在临时进程内用于GitHub API，不写入记录。机器记录：[platform-forks.json](2026-12-01-platform-forks.json)：Opik `adapterImplemented/deployed/runtimeIntegrated/apiIntegrationVerified` 为true，`browserInteractionVerified` 为false；Label Studio `adapterImplemented` 和 `deploymentAttempted` 为true，`runtimeIntegrated/deployed` 为false；MLflow仍未集成或部署。Opik固定SHA已checkout到独立目录 `D:/Python_Projects/Agent-platforms/opik`，`codex/personal-integration` 分支的origin是用户fork、upstream是Comet；这是浅克隆加稀疏目录，未修改上游源码。真实服务与个人Web adapter对固定API的往返已验证，但没有推送用户fork定制。Label Studio固定源码也已checkout至 `D:/Python_Projects/Agent-platforms/label-studio` 并完成REST契约审查；个人adapter通过faux和compiled HTTP路径测试，但真实服务/API未验证，见 [固定版本契约](2026-12-02-label-studio-contract.md)。MLflow仍未本地checkout。

许可证原文保存在 docs/upstream/LICENSE.opik、LICENSE.mlflow、LICENSE.label-studio，字节哈希与固定 release 原文校验。检查根 NOTICE/NOTICE.txt，实际结果由机器记录保存；后续引入源码必须继续保留各自文件中的版权、NOTICE 和第三方归属。仅审查根许可证，不代表完整供应链审计。

源码应放入各自独立 checkout，不嵌进 Pi packages，也不把运行数据放进源码 fork。origin 指向用户 fork，upstream 指向原项目；在固定 release 建个人分支。通过显式 patch 清单记录自己的适配，升级按单项目验证，不整套自动同步。当前未 push 任何本地定制。

## 两个模块的首版边界

**Agent 模块：** 可靠的 Pi 会话 → 有来源关联的 trace/span → 筛选并确认的任务样本 → Opik 数据集/实验 → 每样本得分、错误类型、真实耗时/token 与运行比较。优先 deterministic/faux 指标；LLM judge 作为后续显式付费任务，不在导入数据时自动调用模型。

**机器学习模块：** 文件/样本引用 → Label Studio 标注与导出 → 记录数据版本/划分 → PyTorch/其他模型实验元数据 → MLflow 参数、指标、产物引用与运行比较。首版支持已有预测结果的本地指标闭环，训练任务接入分开验收。Label Studio 不替代数据版本存储，MLflow 也不等于 GPU 调度系统。

两模块数据不默认互拷。跨模块转换需要显式字段映射和来源引用，避免把一条聊天当训练样本或把测试集混入训练集。工作台先统一导航、关联 ID 与运行状态，保留各上游可用界面，不重写整套 UI。

## 自部署和实施约束

- Opik 官方提供 Windows PowerShell + Docker Compose 方案；固定2.3.9 Compose已复制并加loopback部署覆盖。8/8镜像RepoDigest、8个upstream Compose文件Git raw blob均与锁定值匹配，部署纯测试、AST检查与隔离Compose检查通过。审查通过的 `start-local` 已实际运行，health正常，真实D1 trace/spans/dataset/item往返通过；服务在验收结束时保持健康。历史工具策略拒绝已由后续成功的单项inspect及启动覆盖，不猜测先前拒绝原因。准确状态见 [`platforms/opik/DEPLOYMENT-STATUS.md`](../../platforms/opik/DEPLOYMENT-STATUS.md) 和 [Opik知识卡](../knowledge/0013-opik-data-export.md)。见 [官方本地部署](https://www.comet.com/docs/opik/self-host/local_deployment)。
- MLflow 提供 Python 实验 API 和 UI，见 [官方 Tracking quickstart](https://mlflow.org/docs/latest/ml/tracking/quickstart/)。
- Label Studio 提供 pip/Docker 与标注 UI，见 [官方安装说明](https://labelstud.io/guide/install.html)。
- Langfuse 全量 Compose 含多服务；lite 为 beta 且缺少部分能力，不能拿 lite 冒充完整平台；该备选未进入当前实施。见 [全量部署](https://langfuse.com/self-hosting/deployment/docker-compose)、[lite 范围](https://langfuse.com/docs/langfuse-lite)。
- Opik现已通过真实health和API读回验证。停服务期间聊天API仍可工作；重启后数据持续存在。Label Studio固定镜像拉取未完成，没有服务容器或真实API验证；MLflow没有checkout或服务启动。

顺序按[路线图](../ROADMAP.md)：D1真实Opik API已验、GUI待验；D2本地数据、adapter和UI/HTTP代码已验，当前等待Label Studio服务、真实API、标注导回及GUI验收。随后推进两个模块各自的评测能力，再进入项目配置、写入/审批、diff/报告。平台选型不改变当前只读边界。
