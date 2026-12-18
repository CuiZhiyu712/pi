# 0012：两个独立模块的开源来源与 fork

记录日期：2026-12-01；状态更新：2026-12-03。状态：来源审查与fork记录。Opik D1真实服务API已验证，浏览器交互仍待完成。Label Studio固定源码已checkout，D2本地adapter/UI代码及faux/compiled HTTP验证已完成，真实服务/API和GUI未验证；MLflow仍只有远端fork。功能完成日期留空。前置：0000、Git fork/remote、许可证基础。

## 问题与概念

用户要加入 Agent 研发及机器学习的数据、评测能力，并明确它们可以分成两个模块；要求优先开源、高 star、进行 fork。Fork 是 GitHub 上属于用户且保留父仓库关系的远端仓库，不是本地目录或已经完成集成的证明。

按模块选择：Agent 使用 Opik；ML 实验/评测使用 MLflow，ML 数据标注使用 Label Studio。星数是2026-12-01 API观测：23533、29040、28799。功能仍由各自上游提供；个人项目后续负责 Pi 适配、数据来源与版本关联、评测配置和交付报告。

## 数据流与取舍

GitHub 登录身份核实 → 7个候选元数据 → 读取固定release许可证 → 创建远端fork → GET验证parent → 记录release/SHA/许可原文与哈希。

选择三个独立仓库，避免为了统一平台强行混合 Agent 与 ML。其余候选 Langfuse、DeepEval、Ragas、DVC 记录为备选，未 fork。Langfuse 的许可证需区分MIT核心与企业目录，不能把 API 的 NOASSERTION 当成无许可证，也不能称整仓纯MIT。

## 真实记录与源码状态

| 记录 | 内容 |
| --- | --- |
| docs/research/2026-12-01-open-source-candidates.json | 真实星数、默认分支、最新提交、重定向后的canonical仓库 |
| docs/research/2026-12-01-platform-forks.json | 真实fork、父仓库、固定release/SHA、许可哈希；Opik另记checkout与adapterImplemented/deployed/runtimeIntegrated/apiIntegrationVerified=true，browserInteractionVerified=false |
| docs/research/2026-12-01-platform-selection.md | 选择理由、模块边界、自部署成本和后续接入 |
| docs/research/2026-12-02-label-studio-contract.md | Label Studio 1.23.2 checkout和REST契约；适配器状态另见0015/0016与机器记录 |
| docs/upstream/LICENSE.opik、LICENSE.mlflow、LICENSE.label-studio | 固定release许可原文 |
| docs/ROADMAP.md | 按用户顺序更新的后续安排 |

远端分别为 https://github.com/CuiZhiyu712/opik 、https://github.com/CuiZhiyu712/mlflow 、https://github.com/CuiZhiyu712/label-studio 。D1后Opik固定checkout并加入工作台适配器。Label Studio也固定checkout；D2适配器在个人工作树实现，但没有修改或push Label Studio fork，且真实服务未启动。MLflow仍无本地checkout。三者的服务与功能状态不能仅按远端fork存在与否推断。

## 已执行验证

账号确认 CuiZhiyu712；三个fork均检查fork=true且parent匹配；release解析到完整SHA；根许可证原文存档并计算SHA256。D1后 Opik 2.3.9 以浅部分克隆checkout到 `D:/Python_Projects/Agent-platforms/opik`，origin/upstream和个人分支已核对，源码无改动；适配器17个定向测试文件83/83通过，完整check和构建通过。业务与部署规格问题及TS质量复核均关闭。8/8固定镜像RepoDigest、8个upstream Compose文件raw Git blob均与锁定值匹配，纯测试、5项AST及隔离Compose检查通过。后续单独inspect exit 0，`start-local`启动exit 0；Opik health正常。真实API往返写入/读回trace、3 spans、dataset/item，重复确认和receipt恢复无额外写入；Opik停止期间聊天API仍正常，重新启动后数据持久。服务验收结束时保持健康。浏览器TrustedRPC未配置，UI待验；这些结果不表示用户fork源码已修改或push。

Label Studio 1.23.2 已从用户fork与官方upstream取得固定SHA，并确认官方tag指向同一提交；checkout在 `D:/Python_Projects/Agent-platforms/label-studio`，个人分支 `codex/personal-integration`，45条稀疏路径，工作树干净且未改上游源码。Apache-2.0 LICENSE 和 NOTICE 保留。D2的本地dataset、sync/annotation adapter、UI和HTTP代码已实现并通过各自独立复审；最新全仓 `npm run check` 2843个文件exit 0、24个Node测试文件173/173、personal-web build exit 0。实际Label Studio镜像拉取未完成，未启动服务/容器、登录、调用真实API或进行人工标注；Browser TrustedRPC未配置，GUI待验。REST契约记录于 [2026-12-02-label-studio-contract.md](../research/2026-12-02-label-studio-contract.md)；`sample_id` 只作为远端恢复标记，不是Label Studio原生幂等键，导入需要客户端稳定标识并读回确认。MLflow仍只有fork；没有真实ML评测或训练。

## 常见失败模式

只按star选择、忽略部署服务数；把fork称为集成；混淆default branch HEAD与固定release；把Label Studio当数据版本库；把MLflow当GPU调度器；数据/评测面板显示了按钮就标完成；将真实轨迹未经确认转训练数据。

## 可学习点与可选练习

对比 upstream、fork、release、固定SHA、部署镜像和运行数据各自代表什么。可选练习：用机器记录的SHA定位一份许可证，解释为何后续升级应重新检查。无需先完成练习才开发。
