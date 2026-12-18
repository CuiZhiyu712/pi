# Opik E1 Agent 评测合同（固定 2.3.9）

当前补充（2026-12-06）：[0031](../knowledge/0031-evaluation-comparison-read-service.md)已完成source-only只读比较编排及faux验收，最终service14/14、root新A+B19/19、完整check65656 exit0、SPEC/QUALITY双PASS。只GET父identity与分页关联，末次本地record供矩阵；parents是观察，remoteCompletion固定not_asserted，不调用会更新本地claim的reconcile。产品HTTP/UI与真实平台comparison尚未验收。下文此前“没有comparison网络编排”的进度描述保留初验历史，不改变固定wire合同或扩大确认承诺。

日期：2026-12-03（Asia/Shanghai）。固定源码合同与最小接口审查完成。合同首次核对时对本机 Opik 发出 3 次只读 GET：dataset health query、指定合成 dataset metadata 和 version page 均 HTTP 200；该历史 preflight 在 version GET 成功后报告本地状态 `featureSupported=available`，它不是服务端 wire 字段。后续 E1 Slice 1 完成真实只读 11 GET，读取固定版本和 items，详见[知识卡0018](../knowledge/0018-opik-evaluation-snapshot.md)；E1 Slice 2（2a+2b）于2026-12-03完成本地 runner 与 run 状态机验收，详见[知识卡0019](../knowledge/0019-isolated-pi-faux-runner.md)。Slice 2三个2b测试38/38、2a runner 7/7，修复后根独立完整 `npm run check` exit 0；它是source-only，未接HTTP/UI、未写Opik远端对象、未构建 `dist/`。Slice 3a基础写入客户端/永久claim与Slice 3b task-set发布分别于2026-12-04完成子模块验收，分别见[知识卡0020](../knowledge/0020-opik-evaluation-claims.md)与[知识卡0021](../knowledge/0021-task-set-publication.md)。3b spec/quality独立最终双PASS，各65/65；根组合65/65、修后完整check session13004 exit0。Slice 3c-1本地样本开始时间子片于2026-12-04完成验收，spec/quality独立各49/49，根组合49/49（session68298），完整check session5261 exit0，详见[知识卡0022](../knowledge/0022-evaluation-execution-timing.md)。3a/3b/3c-1/3c-2a/3c-2b组件均为source-only，未新建 `dist/`、未接产品HTTP/UI、未进行真实E1 Opik写入；完整Slice 3/E1仍未完成。3c-2a远端身份与experiment准备组件已于2026-12-04完成子模块验收：独立规格代理SPEC与quality最终双PASS，各93/93；根五文件组合93/93、完整check session52815 exit0。实现范围、验证与边界见[知识卡0024](../knowledge/0024-experiment-preparation.md)及[独立计划](../superpowers/plans/2026-12-04-opik-experiment-preparation.md)。该准备组件初次验收时为source-only，未新建`dist/`、未进行真实E1 Opik写入或接产品HTTP/UI，且当时未接controller。3c-2b单项结果publisher已通过最终验收（SPEC/quality PASS、根130/130，见[知识卡0025](../knowledge/0025-opik-run-item-results.md)）。2026-12-05，3c-2c controller lifecycle source-only组件完成验收（源码SPEC/quality最终复核PASS、作者最终69/69与完整check exit 0、root清理后integration 1/1，见[知识卡0026](../knowledge/0026-evaluation-controller-lifecycle.md)）；它在源码层挂接preparer、runner与publisher，构造点仍仅在tests，没有产品integration/HTTP/UI。3c-2d experiment-finalization source-only组件已于2026-12-06完成验收（SPEC/quality最终PASS、35/35、完整check EXIT0；见[知识卡0027](../knowledge/0027-experiment-finalization.md)），当时尚未接入controller；3c-2e已在源码层挂接finalizer并提供显式恢复（见[0028](../knowledge/0028-controller-finalization-hooks.md)），但仍无产品HTTP/UI。0029已验收本地同版本比较投影（见[0029](../knowledge/0029-evaluation-comparison-projection.md)），没有comparison网络编排或Web功能；完整E1仍未完成。本文只定义 E1 Agent 评测与 Opik 2.3.9 的数据边界；Agent 与 ML 仍是两个独立模块，不把 D1 会话导出扩展成后台同步，也不将 Opik 自身的异步 runner 当成本地 Agent runner。

## 固定来源与当前证据

状态更新（2026-12-04）：E1 Slice 3a 请求客户端与永久 claim 基础层已通过 A/B spec→quality 最终双审；A 各自11/11、B各自13/13，根串行组合24/24，修后完整 `npm run check` session 34603 exit 0。Slice 3b task-set publication也已通过spec/quality独立最终双审，各自65/65；根组合65/65（dataset 26、publication store 7、publication 32，session 50909），修后完整 `npm run check` session 13004 exit 0（Biome 2,866 files/41s/No fixes applied）。3b仅新增task-set dataset/items发布、完整固定版本读回、snapshot/receipt和只读reconcile编排；使用本地loopback faux，不是真实Opik写入或API往返。Slice 3c-1本地startedAt子片spec与quality独立最终复核各49/49，根四文件串行49/49（run-store/controller 37、task-set/runner 12，session68298），完整 `npm run check` session5261 exit0（Biome 2,866 files/45s/No fixes applied）；quality无Critical/Important/Minor，0 fail/skip。根核五个冻结文件SHA-256与上次验证一致，无后续源码变更。3a/3b/3c-1均未新建 `dist/`、未接产品HTTP/UI、未进行真实E1 Opik写入；3c-1只保留本地样本开始时间。3c-2a准备组件与3c-2b单项publisher已分别验收（见[知识卡0024](../knowledge/0024-experiment-preparation.md)和[知识卡0025](../knowledge/0025-opik-run-item-results.md)）。3c-2c于2026-12-05完成source-only controller lifecycle组件验收（SPEC/quality最终复核PASS；作者69/69与完整check exit 0；root清理后integration 1/1），详见[知识卡0026](../knowledge/0026-evaluation-controller-lifecycle.md)。组件在faux环境验证prepare→runner→持久化终态→publisher确认的串行路径；controller构造点仍仅在tests，没有产品integration/HTTP/UI。experiment终态、comparison、Slice 4和完整E1仍未完成。详见[知识卡0020](../knowledge/0020-opik-evaluation-claims.md)、[知识卡0021](../knowledge/0021-task-set-publication.md)、[知识卡0022](../knowledge/0022-evaluation-execution-timing.md)与[知识卡0024](../knowledge/0024-experiment-preparation.md)。
状态更新（2026-12-06）：Slice 3c-2d experiment-finalization source-only组件验收通过：源码SPEC与quality最终PASS，作者最终组件35/35，完整 `npm run check` EXIT0（2,878 files，No fixes applied）。两项正式RED修复confirmed descriptor绑定快路径和preparer取消时的本地错误保真；quality指出的P3重复typed-status检查已删除，wire parse校验保留。五个既有sibling测试92/92是修复前快照且修后未重跑，不与35/35相加。最终4 SHA与证据时序见[知识卡0027](../knowledge/0027-experiment-finalization.md)。该组件在3c-2d验收时未接controller；后续3c-2e已源码挂接（见[0028](../knowledge/0028-controller-finalization-hooks.md)），但产品HTTP/UI、comparison网络编排与完整Slice 3/E1仍未完成。

- Opik 来源是 `comet-ml/opik` release 2.3.9，固定提交 `e74191da38197bbc47c24947736e99ed5c9de5f6`；本地稀疏 checkout 为 `D:/Python_Projects/Agent-platforms/opik`、分支 `codex/personal-integration`，工作区状态无修改。机器来源记录为 [`2026-12-01-opik-source.json`](2026-12-01-opik-source.json)。浅克隆没有本地 tag，`git describe --tags --exact-match` 未解析出 tag；release 与 SHA 以此锁定记录为准。
- Checkout 只含部署目录与 backend Java 源码，没有静态 `openapi.json`/`openapi.yaml`。以下 REST 形状来自该固定提交的 JAX-RS resource 注解、DTO、校验与 service/DAO 实现；没有用最新版在线文档替代。
- [`platforms/opik/REST-CONTRACT.md`](../../platforms/opik/REST-CONTRACT.md) 记录 D1 trace/span/dataset item 契约，不含版本、实验或 score 流程。
- D1 的 2026-12-02 真实 Opik health、trace/span/dataset item 写入读回、重试和重启恢复已有记录，见 [`DEPLOYMENT-STATUS.md`](../../platforms/opik/DEPLOYMENT-STATUS.md) 与 [知识卡 0013](../knowledge/0013-opik-data-export.md)。这些结果**不验证** E1 下面的版本、experiment、feedback score 或 comparison endpoint。
- 合同首次审查时的版本 preflight 只连接本机 Opik 并发出上面列出的 3 次 GET；当时没有读取用户 profile/API key、dataset item 样本、创建或修改远端对象、启动 Docker/HTTP 服务、运行 faux 任务或模型、安装依赖、写代码或执行测试。之后的 Slice 1 item 读取与 smoke、Slice 2 faux runner/tests 是独立后续验收，分别记录于知识卡0018/0019。本文不是 E1 远端写入联调报告。

## 数据选择合同

### 固定数据集版本

先用 `GET /api/v1/private/datasets?page=1&size=100` 列出可访问数据集；分页响应是 `DatasetPage`。选定后再 `GET /api/v1/private/datasets/{datasetId}`，保存 `id`、`name`、`project_id`；接着 `GET /api/v1/private/projects/{projectId}` 取得 project `name`。创建 experiment 时用数据集的 `project_id`，创建 trace 时用该 project 读回的 `name`，避免同名数据集落入 `OpikConfig.projectName` 指向的另一个 project。首版对 `project_id` 缺失的数据集应在 preflight 拒绝，不猜测默认 project。

列版本和读取固定版本：

| 操作 | 方法与路径（相对 Opik UI origin） | 请求/响应 |
| --- | --- | --- |
| 列数据集版本 | `GET /api/v1/private/datasets/{datasetId}/versions?page=1&size=100` | `DatasetVersionPage { content, page, size, total }`；每个版本有 `id`, `version_hash`, `version_name`, `items_total` |
| 按 hash 读取版本 | `GET /api/v1/private/datasets/{datasetId}/versions/hash/{versionHash}` | `DatasetVersion` |
| 读取该版本样本 | `GET /api/v1/private/datasets/{datasetId}/items?page=1&size=100&version={versionHash}` | `DatasetItemPage { content, page, size, total, ... }`；样本稳定键是 `DatasetItem.id`，内容在 `data` |
| 读取 project 名称 | `GET /api/v1/private/projects/{projectId}` | `Project { id, name, ... }` |

实现需保存版本 `id` 和 `version_hash`，逐页读完后核对 `items_total` 与返回的样本总数、样本 ID 无重复，并在 run 记录每个 `dataset_item_id`。不能只存 `latest` 标签，也不能把某一页或当前 draft 当作固定版本。Opik comparison 的 `dataset_versions` 查询参数不能与 `experiment_ids` 同时使用；comparison 应从每个 experiment 已验证的 `dataset_version_id` 确定数据版本。

**版本功能开关是硬性前置。** `DatasetVersionsResource.listVersions()`, `retrieveVersion()` 和 `getVersionByHash()` 都调用 `checkDatasetVersioningEnabled()`。`ExperimentService.create()` 只有在该开关开启时，才会通过 `resolveDatasetVersion()` 校验传入的 `dataset_version_id` 并将其解析到 experiment。关闭时走 legacy 分支，不应假定传入的版本 ID 已校验或已正确关联。首版必须先成功读取固定版本；创建 experiment 后还要 `GET /experiments/{id}` 并核对 `dataset_id` 与 `dataset_version_id`。任一条件不满足就停止评测，不回退到 latest。

### 2026-12-03 本机只读版本 preflight

按 E1 只读边界，合同首次审查时通过 `http://127.0.0.1:5173`、`Comet-Workspace: default` 仅发出以下 3 个 GET：dataset list health query、指定合成数据集元数据、该数据集 versions page 1/size 1。脚本固定在 `%TEMP%/agent-e1-opik-readonly-preflight-20261203.ps1` 供复现；脚本不含凭据，只解析并打印状态、ID、计数和公开字段名，不打印名称值、样本文本或完整响应。Slice 1 后续 11 GET 的真实只读验收是另一项记录，见[知识卡0018](../knowledge/0018-opik-evaluation-snapshot.md)；这里保留最初 3 GET 结果，不将其改写成 11 GET。

| 请求 | 状态 | 只读观察 |
| --- | ---: | --- |
| `GET /api/v1/private/datasets?page=1&size=1`（D1 health query） | 200 | health query 成功 |
| `GET /api/v1/private/datasets/019b76da-a800-7f6a-a45b-126aeb6caea8` | 200 | 返回 ID 与授权的合成数据集 ID 相同；`project_id=01a23596-99d4-72ae-a65c-635b6c19e122` |
| `GET /api/v1/private/datasets/019b76da-a800-7f6a-a45b-126aeb6caea8/versions?page=1&size=1` | 200 | wire响应提供版本页与 `total`；只读preflight随后报告本地状态 `featureSupported=available`，并据响应的 `total` 汇总为 `versionCount=1`；首个版本 `id=01a23596-a66a-709b-b3d1-dae0f093f2c4`、`version_hash=f093f2c4`。`featureSupported`不在服务端响应中。 |

实际公开响应形状摘要：dataset是含`id`, `name`, `project_id`, `latest_version`等字段的对象；version page含`content`, `page`, `size`, `total`，版本对象含`id`, `dataset_id`, `version_hash`, `version_name`, `items_total`等字段。这里的`versionCount=1`是版本数，不是样本数。该合成dataset的version GET返回HTTP 200；只读preflight脚本据此报告本地状态`featureSupported=available`，此状态并非wire字段。它只确认该dataset当前可读取版本；不推断其它dataset的版本状态，也不验证样本是否满足E1 evaluator，或experiment、trace、score、comparison写入。当前没有启用或更改服务配置。

本次没有读取 profile/model/auth 配置，没有 GET 样本 items，没有创建或修改任何对象，没有启动/重启服务，也没有发出模型请求。以上状态、ID 与字段名是完整的允许输出；响应样本内容与完整 payload 均未输出。

如果以后同一固定版本实例返回 403，只有当公开类别为 `Dataset versioning feature is not enabled` 时才认定 flag disabled；固定源 `FeatureFlags.checkDatasetVersioningEnabled()` 对应 `ForbiddenException`/HTTP 403。`apps/opik-backend/config.yml` 的 `serviceToggles.datasetVersioningEnabled` 由 `TOGGLE_DATASET_VERSIONING_ENABLED` 控制，默认 `${TOGGLE_DATASET_VERSIONING_ENABLED:-"true"}`。如确需变更，最小计划是在该 Opik backend 容器的用户管理 Compose override 中显式设 `TOGGLE_DATASET_VERSIONING_ENABLED: "true"`，经单独审阅后再安排受控重启；不要为本次 preflight 操作。该开关作用于整个 backend，可能把数据集读写从 legacy 行为切到版本化路径并影响既有写入/迁移，应先核实实例状态、备份和维护窗口；不得用 `latest` 绕过版本接口、也不因其他 403/404 推断 flag 关闭。

### 样本输入和确定性指标

E1 的首个 `exact_match` evaluator 要求样本 `data.input` 存在，且 `data.expected_output` 是字符串；runner 输出也必须是字符串。按字面 `===` 比较，区分大小写与空白，不做隐式裁剪或 LLM 判断：相等写 score `1`，不等写 `0`。缺字段或类型错误记为该样本 `task_failed: invalid_input`；当前 faux runner 的超长 prediction 记为 `task_failed: output_too_large`；都不写 score，也不能把它折算成 score `0`。当前 `EvaluationRunnerOutcome` 没有通用 `task_error` code：初始化/provider/清理失败各自是 infrastructure failure。汇总准确率只以成功评分样本作分母，并同时显示有效样本数、错误样本数和错误类别。

D1 当前导出的 item `data` 形状是 `{ export_id, payload }`，没有上述输入/期望字段。因此，直接拿现有 D1 trace export 数据集跑 `exact_match` 必须报告样本不符合 evaluator schema；不能从历史 Agent 输出推断 expected answer。

## 固定版写入与读回合同

2026-12-03 补充核对：[写入源码审查](2026-12-03-opik-write-source-audit.md)明确版本选择符、首次版本生成、异步可见性及精确project查询。Slice 3a的受限请求与永久claim基础已验收；Slice 3b的task-set dataset/items发布、固定版本完整读回、snapshot/receipt和只读reconcile已于2026-12-04通过独立spec/quality最终双审。该3b实现用随机loopback faux验证，没有真实Opik写入。重复`publish()`命中receipt时只核对本地snapshot，不证明远端freshness；后续3c启动run前需重新读取固定远端版本和内容。本段其余仍描述完整Slice 3远端experiment/trace/score写入、对账、恢复和comparison目标，不代表这些流程已经实现。

当前 profile 配置的 base URL 是 loopback Opik UI origin。应用为请求显式设置 `Content-Type: application/json` 与 `Comet-Workspace: <workspace>`，不传 Authorization 或 Cookie；原生 fetch 可能生成 Host、Accept 等其他传输头。路径前缀为 `/api/v1/private`。本地部署不需要把用户模型 key 发给 Opik。浏览器只传数据集/版本 ID、task/evaluator 参数和 run ID，不接收或提交任意 Opik URL。

### 创建固定版本 experiment

请求：

```http
POST /api/v1/private/experiments
Content-Type: application/json
Comet-Workspace: default
```

```json
{
  "id": "<本 run 稳定派生的 UUIDv7>",
  "dataset_name": "<已读回的数据集 name>",
  "project_id": "<已读回的数据集 project_id>",
  "name": "personal-agent-e1-<runId>",
  "dataset_version_id": "<已选 DatasetVersion.id>",
  "status": "running",
  "metadata": {
    "personal_agent_run_id": "<runId>",
    "dataset_version_hash": "<已选 version_hash>",
    "runner": "pi-sdk-faux",
    "agent_executed": true,
    "evaluator": { "name": "exact_match", "version": 1 }
  }
}
```

`Experiment.id`, trace ID 与 experiment-item ID 都要是 Opik 接受的 UUIDv7。`POST /experiments` 成功为 201 + `Location`，无 JSON body。随后 `GET /api/v1/private/experiments/{id}` 读回并校验 `id`, `dataset_id`, `dataset_version_id`, `project_id`, `status` 和 run metadata。`dataset_id` 是 read-only；请求用选定数据集的 `dataset_name` 与 `project_id`，不得让 Opik 根据不匹配的名称新建另一个数据集。

必须显式传 `status: "running"`：固定版本 DAO 在 status 缺省时默认 `completed`。结束时 `PATCH /api/v1/private/experiments/{id}`，body 为 `{"status":"completed"}`、`{"status":"cancelled"}` 或 `{"status":"failed"}`，之后再 `GET` 核对。固定版本 `ExperimentStatus` 的合法值是 `running`, `completed`, `cancelled`, `failed`。Opik 的 `POST /experiments/execute` 是 Opik 自己异步执行 prompt variant 的入口，E1 本地 runner 不应调用它；`PUT /experiments/cancel` 同理不是本地任务取消入口。

### 每样本结果、score 和 experiment 关联

每个任务输出写一条 trace，ID 由 run ID 和 dataset item ID 稳定派生：

```http
POST /api/v1/private/traces
```

```json
{
  "id": "<sample trace UUIDv7>",
  "project_name": "<GET /projects/{projectId} 读回的 project name>",
  "name": "Personal Agent E1 faux sample",
  "start_time": "<该样本实际 evaluator/runner 开始的 ISO-8601 Instant>",
  "input": { "dataset_item_id": "<稳定 item id>", "input": "<实际输入>" },
  "output": { "prediction": "<本次 runner 实际输出>" },
  "metadata": {
    "personal_agent_run_id": "<runId>",
    "dataset_item_id": "<稳定 item id>",
    "runner": "pi-sdk-faux",
    "agent_executed": true
  }
}
```

`Trace.start_time` 必填。正常runner结果使用该样本真实开始时间，不能用它冒充 Agent/工具耗时。2026-12-04的[3c-2b细化计划](../superpowers/plans/2026-12-04-opik-run-item-results.md)明确：invalid_input使用0022已持久化的原startedAt记录“无效标签的样本处理事件”，metadata显式agent_executed=false，仅error-only trace与item，无预测/score/未知时长；缺时间的旧记录不补造。基础设施错误只表示runner尝试，不凭duration推断Pi执行，执行证据不明时省略agent_executed。若另做stored-output baseline，则仍须记录 `runner: "faux"`, `agent_executed: false`, `output_source: "stored"`，UI写明“stored-output baseline；Agent 未重跑”，不能报告为Agent质量。Task failure的确定性错误分类与正常0分区分，详细状态以本地run item为准。只有实际记录的duration或provider usage才写值；未知省略，不填零。该时间语义已由source-only的3c-2b publisher实现并通过SPEC/quality验证。3c-2b publisher已由源码controller调用；3c-2d终结组件已source-only验收；3c-2e后已挂接controller源码但未接产品HTTP/UI（见[0028](../knowledge/0028-controller-finalization-hooks.md)）。两者均未接入产品HTTP/UI，完整E1尚未实现，见[知识卡0025](../knowledge/0025-opik-run-item-results.md)与[0027](../knowledge/0027-experiment-finalization.md)。

确定性 score 写单对象（不是 batch 数组）：

```http
PUT /api/v1/private/traces/{traceId}/feedback-scores
```

```json
{
  "name": "exact_match",
  "value": 1,
  "reason": "exact string match",
  "source": "sdk"
}
```

`FeedbackScore` DTO 将 `name`, `value`, `source` 分别序列化为 `name`, `value`, `source`；`PUT` 返回204。按ID GET trace会返回完整input/output，不使用列表的slim预览。score不能按多作者聚合value确认：同一客户端请求身份不变时，先读取该trace的created_by，再要求同名feedback score的 `value_by_author[created_by]` 的value/source/reason与本次一致；不硬编码admin。score descriptor还须绑定预期author，作者改变不能复用旧claim确认。具体固定源证据见[逐项源码审计](2026-12-04-opik-sample-result-source-audit.md)；publisher已实现作者绑定的score读回核对并通过SPEC/quality验证，见[知识卡0025](../knowledge/0025-opik-run-item-results.md)。尚未做真实服务写入。

关联该样本到 experiment：

```http
POST /api/v1/private/experiments/items
```

```json
{
  "experiment_items": [
    {
      "id": "<本 run + dataset item 稳定派生的 UUIDv7>",
      "experiment_id": "<experiment ID>",
      "dataset_item_id": "<已选固定版本中的 item ID>",
      "trace_id": "<该样本 trace ID>"
    }
  ]
}
```

`ExperimentItem` 写入至少要求上述四个 ID，返回 204；再用 `GET /api/v1/private/experiments/items/{experimentItemId}` 读回确认。Dataset comparison 使用：

```http
GET /api/v1/private/datasets/{datasetId}/items/experiments/items?page=1&size=100&experiment_ids=%5B%22<experimentId>%22%5D
```

`experiment_ids` 是 JSON UUID 数组的 URL-encoded 值。响应是 `DatasetItemPage`，`content[]` 中每项有原始 `data` 和 `experiment_items[]`；compare view 提供关联的 `experiment_id`, `dataset_item_id`, `trace_id`, `input`, `output`, `feedback_scores` 等。比较两个 run 时传两个 experiment ID，并先验证它们的 dataset ID 和 dataset version ID 相同；不同版本应分别呈现，默认不混在同一差异表。

## 幂等、重试与恢复

一个用户显式启动动作生成新的本地 `runId` 和新的远端 experiment ID；即使 dataset/evaluator 配置相同，新 run 也不会覆盖旧 experiment。**只对同一个未完成 run 的网络重试/恢复复用同一组 ID。** 本地持久文件建议为 `<agent-dir>/platforms/opik/evaluations/<runId>.json`，保存 versioned config、runner kind、evaluator version、`dataset_id/version_id/version_hash`、样本 ID 列表、每样本状态与 trace/score/experiment-item ID；不保存 API key。运行开始和每个远端写入前后都原子保存状态。

对每个稳定远端 ID，只有本地持久记录证明**此写入从未 claim/发送**时，才可先 GET；若是 404，再原子持久化一次性 attempt claim，然后发送第一次请求。已 claim 的 ID 不论 GET 是 200 还是 404 都不能再次发送：200 时逐字段核对 `runId`、dataset/version/item/experiment 引用与 payload/score；完全相同则确认完成，不同则报冲突；404、超时、连接中断、进程重启或错误应答都保持 `outcome_unknown`，只能继续 read-only GET 核对或明确停止并请求人工处置，不能把旧 unknown 当作 not-sent，也不能据 404 自动重 POST/PUT。claim 是持久 tombstone，不因失败、恢复或超时删除；同一 run/item 的新 attempt 必须明确拒绝。固定源码核对未找到通用 HTTP 错误可证明零写入的契约，首版不实现 terminal-rejected 状态或重发规则。

这条规则适用于 dataset/items、experiment/finalize、trace、feedback score 和 experiment-item 写入。尤其 `ExperimentItemDAO` 是 plain multi-row insert，重复 ID 可以再追加物理行；read-after-write 404 可能只是提交尚未可见，不是安全重试令牌。Opik D1 客户端的稳定 ID + read-before-write + readback 可沿用作正常路径，但 E1 必须在首次请求前落盘 attempt claim，并区分 missing、claimed_outcome_unknown、confirmed；只有 confirmed 才表示逐字段对账完成。逻辑 operation ID 只绑定 kind 与 owner，换目标、资源 ID 或 payload 必须冲突，不能获得新的发送许可。服务端读取结果没有确认时，不允许在后台循环重写。

特别注意：固定版 `ExperimentItemDAO` 注释说明其 `INSERT` 是 plain multi-row insert，重复 ID 会追加一行，由 `last_updated_at` 选出最新行；不是物理 exactly-once upsert。客户端必须通过 GET-before-write 避免正常重试产生第二条物理记录；异步/不确定结果先查询恢复。Trace score DAO 写入也是追加/去重读模型；重试前从 Trace 读回并比较，不能把不同分数静默覆盖。

最小本地 run 状态：

- run：`preparing` → `running` → `completed`；用户取消为 `cancelling` → `cancelled`；进程重启或远端写入结果不明为 `interrupted`，只能显式 resume；不可恢复的 REST/存储错误为 `failed` 且 `failureKind: infrastructure`。
- item：`pending` / `running` / `scored` / `task_failed`。样本 schema 错误或任务自身失败记录在 item 上，并与 score=0 区分；Opik、profile/SDK 初始化等基础设施错误结束当前调度但保留已完成 items；取消也保留部分结果。
- 恢复时从固定版本重新分页，核对 item ID 集合，再查 experiment、trace、score 和 item 关联；不自动继续运行、不重新 prompt，直到用户显式 resume。新 run 永远拿新 ID。

E1 本地 evaluator 的确定性 faux runner 对 Opik Experiment 状态的映射是：所有样本均已得到结果（其中可含 `task_failed`）为 `completed`；用户取消为 `cancelled`；不可恢复基础设施错误为 `failed`。中断恢复状态应先保留或重新读取远端状态，不因宿主重启直接改写为失败。Opik API 读回不确定时，本地标 `interrupted`，而不是猜测远端写入失败。

## 最小代码边界建议

只在原 personal-web 中新增 E1，不碰 ML/D2，也不在 Pi 核心里增加通用评测平台：

1. `packages/personal-web/src/platforms/opik-evaluation.ts` 保留已验收 GET-only 版本读取；Slice3a 新增 `opik-evaluation-write.ts` 负责写入及相关只读查询，`evaluation/write-claims.ts` 负责永久发送记录；使用 loopback、workspace header、超时、redirect 与响应体限制。D1 的 `OpikClient.export()` 仍保持独立高层行为。
2. `packages/personal-web/src/evaluation/types.ts`：带 `kind` 标签的 runner outcome、run/item 状态、评测配置和持久化 record schema。
3. `packages/personal-web/src/evaluation/runner.ts`：`EvaluationRunner.run(sample, signal)` 边界，结果区分 `result`, `task_failed`, `infrastructure_failed`, `cancelled`；`exact_match` 只负责确定性评分。首选 faux runner 描述和真实执行范围随 run 持久化。
4. `packages/personal-web/src/evaluation/integration.ts`：固定版本 preflight、逐样本调度、Opik 读写/验证、本地原子 sidecar、显式 start/resume/cancel/compare。不能借用 `WorkbenchService.prompt()` 操作用户当前 session。
5. `server.ts` 增加窄的同源 routes：列 dataset/version、创建 run、读 run、resume、cancel、compare。`platform-client.ts`/`public/index.html` 只增加 dataset/version 选择、runner/evaluator 标识、逐样本结果与错误、真实 experiment 链接；不接受浏览器 URL 或凭据。

对应定向测试文件建议：Opik REST 契约与 wire fixtures；runner 的 exact-match/必需字段/取消；integration 的分页版本固定、run 重启恢复、超时后读回、防重复/不覆盖、不同 run 可并存、task failure vs infrastructure vs cancel、comparison 形状。未来测试使用 faux provider/本地 loopback fixture，禁止付费 provider 与 LLM judge；此合同审查没有新增或运行测试。

## Pi SDK faux runner 隔离路径

固定版 Pi SDK 支持独立 session，不必把 E1 绑定到聊天 service：`packages/coding-agent/src/core/sdk.ts` 的 `CreateAgentSessionOptions` 接受 `cwd`, `agentDir`, `modelRuntime`, `sessionManager`, `settingsManager`, `resourceLoader`, `tools`；`createAgentSession()` 在指定 `agentDir` 构建自己的模型/auth runtime。工作台当前主会话由 `WorkbenchService.open()` 创建并复用自己的 session/runtime。

若 E1 要求真的重新执行 Pi Agent，应由 runner 创建独立 scratch `cwd`、独立临时 `agentDir`/profile、独立 `SessionManager.inMemory()` 和独立模型 runtime；只在该 profile 配置随机端口的 loopback faux provider 与占位凭据，不传主聊天 runtime、不要读写默认 `auth.json`/`models.json`，也不要调用主 `WorkbenchService.setModel()`。Runner 显式选择模型并通过 SDK 允许的工具集限定为 `read/grep/find/ls`；首版不启用 `bash/edit/write`。执行 `session.prompt()` 后从该次 session 取实际输出；只有 provider response 有 usage 时记录 token，只有本地计时器实测才记录 duration。清理 runner 自己创建的 session/profile/server。

依据：当前 [service.test.ts](../../packages/personal-web/test/service.test.ts) 使用临时 profile 的 `models.json` 将真实 SDK 请求指向 loopback faux OpenAI endpoint，并断言请求只带 `find/grep/ls/read` 工具；[core/sdk.ts](../../packages/coding-agent/src/core/sdk.ts) 自动以指定 agentDir 的 `auth.json`/`models.json` 创建 runtime。[test/suite/harness.ts](../../packages/coding-agent/test/suite/harness.ts) 中 `createHarness()`/`registerFauxProvider()` 是测试 harness，不能从产品 runner 导入并假称那就是生产 SDK 配置。另一个可行的 E1 测试形状见 [platform-roundtrip.test.ts](../../packages/personal-web/test/platform-roundtrip.test.ts)，它用本地 faux provider、真实 Pi 工具执行和 faux Opik HTTP server 覆盖 D1 链路。

如首版采用纯 stored-output pipeline baseline，则不用 `AgentSession`：从所选 item 的既存 output 算分，持久化 `runner: "faux"`, `agent_executed: false`, `output_source: "stored"`，界面明确标作 baseline。不得把这个数据核对描述为重新执行 Agent。两种 runner 在日志、experiment metadata 和界面上必须可区分。

## 下一步与验收边界

当前进度与后续边界：

1. Slice 1 固定 dataset/version/items 只读读取与 snapshot 已完成验收；真实本机Opik 11 GET、快照再次读取及测试证据见[知识卡0018](../knowledge/0018-opik-evaluation-snapshot.md)。不重跑此 smoke，也不把最初合同审查的 3 GET 计作 11 GET。
2. Slice 2 的隔离 Pi SDK faux runner、本地 task set、run record/lease、串行调度、取消和显式恢复已完成验收；最终2b三个测试38/38，另有runner 7/7，修复后根独立完整 `npm run check` exit 0。具体源码和边界见[知识卡0019](../knowledge/0019-isolated-pi-faux-runner.md)。faux运行只证明本地执行链路，不表示Opik远端写入或LLM质量。
3. Slice 3a 请求客户端与永久发送记录基础已于2026-12-04通过最终双审和定向验证，详见[知识卡0020](../knowledge/0020-opik-evaluation-claims.md)。Slice 3b task-set dataset/items发布、固定版本完整读回、snapshot/receipt与只读reconcile也已于2026-12-04完成独立spec/quality最终双审，各自65/65；根组合65/65、修后完整check session13004 exit0，详见[知识卡0021](../knowledge/0021-task-set-publication.md)。3b仅用随机loopback faux验证，没有真实Opik写入；它不接入LocalRunController的experiment/trace/score调度。Slice 3c-1本地样本startedAt子片于2026-12-04通过spec与quality独立最终双审，各自49/49；根组合49/49（session68298）、完整check session5261 exit0，详见[知识卡0022](../knowledge/0022-evaluation-execution-timing.md)及[execution timing plan](../superpowers/plans/2026-12-04-evaluation-execution-timing.md)。本片不新增远端run ID或hook。Slice 3c-2a准备组件已完成验收，见[知识卡0024](../knowledge/0024-experiment-preparation.md)。3c-2b单项结果publisher已完成source-only验收（SPEC/quality PASS、根130/130、check session21495 exit0，见[知识卡0025](../knowledge/0025-opik-run-item-results.md)）；3c-2c controller生命周期source-only组件于2026-12-05通过验收（见[知识卡0026](../knowledge/0026-evaluation-controller-lifecycle.md)）；3c-2d experiment-finalization source-only组件于2026-12-06通过验收（SPEC/quality最终PASS、作者组合35/35、完整check EXIT0，见[知识卡0027](../knowledge/0027-experiment-finalization.md)）。3c-2e已源码挂接finalizer（见[0028](../knowledge/0028-controller-finalization-hooks.md)）；0029已实现source-only comparison投影（见[0029](../knowledge/0029-evaluation-comparison-projection.md)）。这些模块均未接产品integration/HTTP/UI、真实E1 Opik写入或comparison网络编排，完整Slice 3/E1仍未完成。不确定写入不能重试写，只能只读核对。
4. Slice 4 尚未实现：独立同源 HTTP/UI、run 历史与操作、Opik 链接和版本比较界面。真实 provider 与 LLM judge 继续在首版范围之外。

仍未验证的内容包括：真实Opik服务上的E1 dataset/items写入与读回，以及experiment status、trace、feedback score、experiment item和comparison endpoint；source-only controller调度虽已通过faux测试，但真实Opik run与远端写入；Slice 4 HTTP/UI交互；真实OS进程/宿主崩溃或断电恢复；真实provider/LLM能力。固定版本数据集与items的真实只读读取、Slice 3b在faux上的publish/reconcile、以及faux本地runner/run controller分别有Slice 1/3b/2证据；这些证据不扩展成E1整体验收。

## 固定源码索引

以下路径均相对 `D:/Python_Projects/Agent-platforms/opik`，对应 SHA `e74191da38197bbc47c24947736e99ed5c9de5f6`：

- `apps/opik-backend/src/main/java/com/comet/opik/api/resources/v1/priv/DatasetsResource.java`：`findDatasets`, `getDatasetItems`, `findDatasetItemsWithExperimentItems`, `versions`；version query 名为 `version`，comparison 的 `dataset_versions` 与 `experiment_ids` 互斥。
- `apps/opik-backend/src/main/java/com/comet/opik/api/resources/v1/priv/ProjectsResource.java`：`getById` 读取选定数据集关联 project 的名称，供 Trace 写入 `project_name`。
- `apps/opik-backend/src/main/java/com/comet/opik/api/resources/v1/priv/DatasetVersionsResource.java`：`listVersions`, `getVersionByHash`, `retrieveVersion`；版本路由检查 feature flag。
- `apps/opik-backend/src/main/java/com/comet/opik/infrastructure/FeatureFlags.java` 与 `ServiceTogglesConfig.java`、`apps/opik-backend/config.yml` 的 `serviceToggles.datasetVersioningEnabled`（`TOGGLE_DATASET_VERSIONING_ENABLED`，默认 true）：版本开关的 403 行为与配置键。若日后需要运维 override，`deployment/docker-compose/docker-compose.yaml` 的 `backend.environment` 是对应容器环境配置位置；本次未修改或重启。
- `apps/opik-backend/src/main/java/com/comet/opik/api/resources/v1/priv/ExperimentsResource.java`：`create`, `get`, `update`, `createExperimentItems`, `getExperimentItem`, `experimentItemsBulk`, `cancelExperiments`, `execute`。
- `apps/opik-backend/src/main/java/com/comet/opik/api/resources/v1/priv/TracesResource.java`：`getById`, `create`, `addTraceFeedbackScore`。
- `apps/opik-backend/src/main/java/com/comet/opik/api/{Dataset,DatasetItem,DatasetVersion,Experiment,ExperimentItem,ExperimentStatus,ExperimentUpdate,FeedbackScore,Trace}.java`：snake_case wire DTO、版本/样本/关联/score 字段和合法状态。
- `apps/opik-backend/src/main/java/com/comet/opik/domain/ExperimentService.java`：`create`, `resolveDatasetVersion`；显式 version ID 只在 versioning 开启时验证。
- `apps/opik-backend/src/main/java/com/comet/opik/domain/ExperimentItemService.java` 与 `ExperimentItemDAO.java`：`create`, `get`; item UUIDv7/workspace 校验和 plain insert 的 duplicate-ID 行为。
- `apps/opik-backend/src/main/java/com/comet/opik/domain/FeedbackScoreService.java` 与 `FeedbackScoreDAO.java`：`scoreTrace`, `scoreEntity`/写分数读取模型。

Personal-web 对照：`packages/personal-web/src/platforms/{config.ts,opik.ts,integration.ts,export-source.ts}`、`src/service.ts`、`src/server.ts`；Pi 对照：`packages/coding-agent/src/core/sdk.ts`、`src/core/agent-session.ts`、`test/suite/harness.ts`。
