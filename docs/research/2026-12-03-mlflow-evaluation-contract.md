# E2：固定版本 MLflow 评测契约

**状态：固定版本研究完成；完整E2尚未部署或验收。** 2026-12-07后续本地子模块已完成：[0030指标](../knowledge/0030-ml-local-evaluation-metrics.md)、[0032精确快照读取](../knowledge/0032-ml-exact-annotation-reader.md)、[0039持久化](../knowledge/0039-ml-evaluation-persistence.md)、[0040 Tracking客户端](../knowledge/0040-mlflow-tracking-client.md)。本文其余机器状态和候选实现描述保留2026-12-03研究时点；正式单页客户端合同见0040。本文只依据 MLflow `v3.18.0` 固定提交的协议、服务端 handler、tracking store、validation 与 artifact 实现整理接口契约，没有启动服务或调用真实MLflow API；持久claim/恢复、inputs/工件等仍待后续。

## 版本、归属和当前机器状态

- 上游：[`mlflow/mlflow`](https://github.com/mlflow/mlflow)。用户 fork：[`CuiZhiyu712/mlflow`](https://github.com/CuiZhiyu712/mlflow)，公开仓库页面显示其 fork parent 为上游。机器记录将版本固定为 `v3.18.0`、提交 `ba41106d110b67096384da12b6b85473457598db`，许可证为 Apache-2.0。
- fork 记录见 [`docs/research/2026-12-01-platform-forks.json`](./2026-12-01-platform-forks.json)、[`docs/research/2026-12-01-mlflow-source.json`](./2026-12-01-mlflow-source.json) 与 [`docs/knowledge/0012-platform-forks-audit.md`](../knowledge/0012-platform-forks-audit.md)。此前核对时 `gh` 不可用、公开 API 受未认证速率限制；没有读取或索取 token。机器记录中没有 MLflow 本地 clone 或运行中的服务，不能将 fork 描述为已部署。
- 固定提交许可证为 [`LICENSE.txt`](https://raw.githubusercontent.com/mlflow/mlflow/ba41106d110b67096384da12b6b85473457598db/LICENSE.txt)，本地副本 `docs/upstream/LICENSE.mlflow` 的 SHA-256 与固定源一致。保留该许可证和上游归属。

## E2 边界与 D2 数据条件

E2 是独立的本地 ML 评测模块。它接收固定 `sample_id` 的预测，与 D2 已确认的不可变 annotation snapshot 及 `test` split 一对一配对；只计算并保存评测结果，支持读回和跨 run 比较。它不训练模型、不调用 GPU、不运行上传的代码、不提供模型 registry，也不使用 LLM judge。

D2 的 `MlSample` 有 `sample_id`、`text`，可选 `label` 与 `split`；annotation 版本的逐行结果是 `unlabeled`、`consistent`（含 `resolvedLabel`）或 `conflict`。匹配函数 `annotationVersionMatchesDataset()` 校验 row 数、顺序、sample ID、split、task ID 唯一性以及类别归属。评测真值必须来自所选的已确认 snapshot 中的 `consistent.resolvedLabel`，不能回退到上传数据的 `sample.label`。

当前 D2 样例只有 sample1 的 `train` annotation（`negative`），sample2 属于 `test` 且未标注。因此它不能作为 test 评测集：test annotation coverage 不完整。该拒绝条件来自 split 和缺失标签，不是 UI 来源要求。

D2 当前 annotation DTO 有 `completedBy` 等来源字段，但没有能够证明 annotation 是由人通过 Label Studio GUI 点击生成的来源类型。已记录的样例 annotation 是 API 合成数据，不能称为人工标注或人工验收。E2 不应从 `completedBy` 推断界面来源，也不需要增加“必须证明 GUI 来源”的计算门槛。满足完整 test split 与 confirmed immutable snapshot 的小型 synthetic gold 可以用于流水线回归；结果须标明这是 synthetic pipeline check，不声称人工评测或模型泛化。来源未知时如实写 unknown。

建议的未来上传 DTO（仅研究，不是现有类型）：

```ts
{
  schemaVersion: 1,
  datasetId: string,
  annotationVersionId: string,
  predictions: Array<{
    sample_id: string,
    split: "test",
    predicted_label: string
  }>
}
```

输入可从受限 JSON/CSV 解析；拒绝未知字段、超限文件、重复/空 ID、重复预测、遗漏或额外 sample、非 `test` split、非 manifest 类别的预测标签。必须完整覆盖选定 test split，且标注行完整、无冲突。预测 DTO 不接收原文、任意文件路径、模型、脚本或 artifact URI。D2 已有上传规模约束可作为本地上限（1 MiB、最多 2000 样本）；结果工件另设有限尺寸，例如 1 MiB。验证和指标计算完成前不得创建 MLflow run。

## 指标定义与手算样例

- 类别集合取 manifest 的 `classes`，顺序保持不变。混淆矩阵行是真实类别，列是预测类别。
- `test_count = N` 是选定 test split 的样本数；只有 annotation 和预测均完整时才计算。`prediction_coverage = 配对预测数 / test_count`，`gold_coverage = 可用 consistent 真值数 / test_count`。二者都必须等于 1；coverage 不完整时拒绝并不生成部分 accuracy。`accuracy = 正确预测数 / N`。
- 对每个 manifest 类别计算 `F1 = 2TP / (2TP + FP + FN)`；分母为零时取 0（`zero_division=0`）。`macro_f1` 是包含所有 manifest 类别的 F1 算术平均，不能只平均 test 中出现的类别。

独立的手算 synthetic 样例：`classes=[negative, positive]`，真值 `[negative, negative, positive, positive]`，预测 `[negative, positive, positive, positive]`。矩阵为 `[[1,1],[0,2]]`，accuracy `3/4 = 0.75`；negative F1 `2/3`，positive F1 `4/5`，macro F1 `11/15 ≈ 0.7333`。这只验证指标定义，不是当前 D2 数据、人工标签或模型结果。

## v3.18.0 REST 契约

以下路径相对 tracking base URL `/api/2.0`。请求和响应字段来自固定版本 `service.proto`；成功响应字段不应被客户端臆造。`SearchRuns` 虽使用 POST，但其 handler 只执行查询。

| 用途 | 请求 | 成功响应 / 约束 |
| --- | --- | --- |
| 创建实验 | `POST /mlflow/experiments/create`，`{name,tags:[{key,value}]?}` | `{experiment_id}`。ID 由服务端分配。名字必须稳定；创建响应丢失时先按精确名字查询并核对 E2 marker，不能盲目重发创建。 |
| 按名查询实验 | `GET /mlflow/experiments/get-by-name?experiment_name=...` | `{experiment}`，无匹配时服务端返回 Not Found。只用于查询；GET 404 不是授权客户端无限重试 create 的理由。 |
| 读实验 | `GET /mlflow/experiments/get?experiment_id=...` | `{experiment}`；读回核对实验 ID/name/tag。 |
| 创建 run | `POST /mlflow/runs/create`，`{experiment_id,run_name?,start_time?,tags:[{key,value}]?}` | `{run:{info,data,inputs?}}`。请求没有 `run_id`；FileStore 和 SQLAlchemyStore 都以 UUID4 hex 生成 run ID，属服务端分配。初始 status 为 `RUNNING`。 |
| 读 run | `GET /mlflow/runs/get?run_id=...` | `{run:{info,data,inputs?}}`，检查 run ID、status、params、tags、metrics 和 input lineage。 |
| 查询/比较 runs | `POST /mlflow/runs/search`，`{experiment_ids,filter?,run_view_type?,max_results?,order_by?,page_token?}` | `{runs,next_page_token?}`。使用精确 experiment 和 `tags.personal_agent_eval_id = '<stable-id>'` 过滤并分页；本地每页建议 100。`max_results` 服务端上限 50,000。以相同 dataset、annotation snapshot、split、metric definition 的 runs 比较。 |
| 批量写 params/tags/metrics | `POST /mlflow/runs/log-batch`，`{run_id,metrics:[{key,value,timestamp,step}],params:[{key,value}],tags:[{key,value}]}` | `{}`。参数相同值重复写允许；不同值冲突。tag 可覆盖。metric 是追加历史。错误时可能已有部分写入。 |
| 记录输入数据集 | `POST /mlflow/runs/log-inputs`，`{run_id,datasets:[{dataset,tags}]}` | `{}`。Dataset DTO 包含 `name,digest,source_type,source,schema,profile`；输入 tag 可标 `mlflow.data.context=test`。 |
| 结束 run | `POST /mlflow/runs/update`，`{run_id,status,end_time,run_name?}` | `{run_info}`。终态 `FINISHED`、`FAILED`、`KILLED`；确认完整写入且读回后才置 `FINISHED`，确定失败且写入已协调后置 `FAILED`，用户取消置 `KILLED`。`end_time` 为 Unix 毫秒。 |
| 读 metric 历史 | `GET /mlflow/metrics/get-history?run_id=...&metric_key=...&max_results=...&page_token=...` | `{metrics,next_page_token?}`。不确定写入时用它检查每个 key 的历史数量和值。 |
| 列工件 | `GET /mlflow/artifacts/list?run_id=...&path=e2&page_token=...` | `{root_uri,files,next_page_token?}`；每项有 `path,is_dir,file_size?`。 |
| 写/读代理工件 | `PUT` / `GET /api/2.0/mlflow-artifacts/artifacts/{artifact_path}` | PUT 成功是 HTTP 200、空 body；GET 返回原始字节。v3.18.0 的代理路由要求启用 `--serve-artifacts`。路径须为 run 下受限相对路径。 |

关键源文件：固定 SHA 的 [`service.proto`](https://github.com/mlflow/mlflow/blob/ba41106d110b67096384da12b6b85473457598db/mlflow/protos/service.proto)（`CreateExperiment`、`CreateRun`、`UpdateRun`、`GetRun`、`SearchRuns`、`LogBatch`、`LogInputs`、`GetMetricHistory`、`ListArtifacts` DTO）；[`handlers.py`](https://github.com/mlflow/mlflow/blob/ba41106d110b67096384da12b6b85473457598db/mlflow/server/handlers.py)（`_create_run`、`_update_run`、`_get_run`、`_search_runs`、`_log_batch`、`_list_artifacts`）；[`run_status.py`](https://github.com/mlflow/mlflow/blob/ba41106d110b67096384da12b6b85473457598db/mlflow/entities/run_status.py)（run 状态）。

### 限制与 DTO 长度

固定源码 `mlflow/utils/validation.py` 的 validator 常量包括：experiment name 500；experiment tag key/value 250/20,000；batch run param 和 metric key 250；param value 6,000；run tag key/value 250/8,000；Dataset name/digest/source 500/36/65,535；Dataset schema/profile 1,048,575/16,777,215；input tag key/value 255/500。proto 对单项 LogParam 保证 key/value 至少 255/6,000 bytes，对 SetTag 保证 250/5,000 bytes；LogBatch 的文字说明则称 key 与 param/tag value 最多 250 characters。服务端 validator 与 proto 保证值的单位也不同（Python `len` 与 wire 的 byte 保证）。本源码中没有 `MAX_RUN_NAME` 校验常量；E2 仍应使用短固定 run name，不依赖未声明的长度上限。为跨 backend 和 endpoint 保持可移植，E2 自己产生的 ASCII keys 和 values 控制在 250 以内，不以较宽松后端 validator 上限作为容量目标。

`LogBatch` 单个 JSON body 上限 1 MB；最多 1,000 个实体总数，其中 metrics ≤1,000、params ≤100、tags ≤100。experiment create 的协议至少保证每次请求支持 20 个 tags；这不是上限，E2 首版只需少量 tags。SearchRuns 上限 50,000，采用小页。源协议没有给这些选定读请求规定统一响应字节上限；E2 自己需限制页数、响应解析大小与结果文件大小。Dataset digest 上限为 36，而 D2 的完整 SHA-256 内容 ID 长 64；不可把 64 字符 ID 塞进 digest，也不可把截断 digest 当唯一数据版本。完整 `datasetId`、`annotationVersionId` 和 prediction SHA 放在受限 params/tags/source 字段中，digest 若使用只能是非权威索引提示。

来源：固定版本 [`service.proto`](https://github.com/mlflow/mlflow/blob/ba41106d110b67096384da12b6b85473457598db/mlflow/protos/service.proto) 与 [`validation.py`](https://github.com/mlflow/mlflow/blob/ba41106d110b67096384da12b6b85473457598db/mlflow/utils/validation.py)。

## Run 内容、可恢复写入与失败语义

本地 E2 先持久化 claim，再进行远端写入。claim 至少保存稳定 `eval_id`、所选 `datasetId`、`annotationVersionId`、prediction SHA、指标定义版本和当前阶段。MLflow `CreateRun` 不允许指定客户端 run ID，因此把唯一 `personal_agent_eval_id=<eval_id>` tag 随 create 一起写入；成功响应后持久化服务端 run ID。建议写入：

- params：完整 dataset ID、annotation version ID、`test`、prediction SHA、metric definition/version、manifest 类别顺序的 `class_order_sha256` 与 `zero_division=0`。完整有序 `classes` 数组放入有限尺寸的 `summary.json`；hash 是对 UTF-8 编码的紧凑 JSON 数组 `JSON.stringify(manifest.classes)` 计算 SHA-256。若 summary 超过工件大小上限则拒绝，不静默截断类别或顺序。完整 dataset/annotation/prediction 的 64 字符 SHA-256 ID 可原样保存在 params（低于 250 字符）。
- tags：稳定 eval ID、E2 标记、来源状态（仅填有证据的 `synthetic` / `unknown`，不宣称 human）。不可变参数不用于放置可变 run 状态。
- Dataset input：名称包含完整数据集/snapshot 标识；`source` 用本地不具下载语义的 opaque 标识，不用 `file://`、任意 URL 或用户路径。完整 64 位 ID 另存 params/tag/source，`digest` 受 36 字符限制。
- metrics：`accuracy`、`macro_f1`、`test_count` 与确定的 timestamp/step。有限工件：`summary.json`、`confusion-matrix.csv`、`per-sample.csv`；仅包含 ID、类别、结果和版本标识，不含样本文本、模型权重或路径。工件名由服务端代码固定 allowlist。

**CreateRun 响应丢失：** claim 已包含 stable eval ID。通过上述 `POST /runs/search` 查询唯一 tag，并核对 experiment、run marker 和 claim 关联字段；唯一匹配后再 `GetRun` 验证并补记服务端 run ID。零匹配、多个匹配或字段不符都保持 `uncertain`，进入受控恢复；不得因查询暂时无匹配或 `GET /runs/get` 404 就盲目再次 `CreateRun`。SearchRuns 的 HTTP 方法是 POST，但 `_search_runs` 只读 store，不创建 run。

**错误与取消：** 输入 schema、配对、类别和 coverage 错误在任何 MLflow 写入前归类为 `input_rejected`，不创建 run。确定的本地计算失败可记入本地 claim。HTTP 明确拒绝也不能一概当成“未写入”：若 endpoint 有部分写入语义，先按 run ID 读回协调；timeout、连接断开及可能部分落盘的 5xx 归类 `write_uncertain`，保留 claim，不盲重放。只有确认当前 run 写入已协调且评测失败时才置 `FAILED`。用户取消时，已知 run ID 且写入状态已协调则更新 `KILLED`；CreateRun 响应仍不明时，先按 stable tag 查找，无法唯一定位则本地标为取消待协调，不伪造终态或再创建 run。

**其他写入响应不明：** 已知 run ID 时先 `GetRun`、`GetMetricHistory`、ListArtifacts 并在需要时下载固定工件核对。MLflow 没有覆盖本地 claim、run、inputs、metrics、artifacts 和终态的单一事务。proto 明示 LogBatch 错误时可能部分写入；FileStore 顺序处理 params/metrics/tags，metric 落到 append-only history，完全相同的重试也会再追加。SQLAlchemyStore 能对部分完全相同元组去重，但时间戳变化时并不提供通用 exactly-once 保证。params 同 key 同值可重复，异值冲突；tag 可覆盖；不同 store 对 metric 的具体行为不构成跨 backend 幂等契约。LogInputs 和 artifact 同样不能推断整体事务成功。

LocalArtifactRepository 对上传文件使用 temp file + `os.replace`，固定路径重传会原子替换旧字节；这不是 create-only 或不可变保证。未知 artifact 上传后应读回比较固定路径字节；若不同、重复或无法读取则保持不确定，不能自动删除/覆盖已知结果。对 metric history 若条目数或值不是恰好预期状态，也不能重发整批。所有不确定写操作不得自动“再试一次”。

源码证据：[`file_store.py`](https://github.com/mlflow/mlflow/blob/ba41106d110b67096384da12b6b85473457598db/mlflow/store/tracking/file_store.py)（`create_run`、`log_batch`、`_log_run_metric`、`log_inputs`）；[`sqlalchemy_store.py`](https://github.com/mlflow/mlflow/blob/ba41106d110b67096384da12b6b85473457598db/mlflow/store/tracking/sqlalchemy_store.py)（`create_run`、metric/param 写入、`log_batch`、`log_inputs`）；[`local_artifact_repo.py`](https://github.com/mlflow/mlflow/blob/ba41106d110b67096384da12b6b85473457598db/mlflow/store/artifact/local_artifact_repo.py)（路径边界、原子替换）；[`artifact_router.py`](https://github.com/mlflow/mlflow/blob/ba41106d110b67096384da12b6b85473457598db/mlflow/server/artifact_router.py)（proxy artifact 路由）；[`mlflow_artifacts_repo.py`](https://github.com/mlflow/mlflow/blob/ba41106d110b67096384da12b6b85473457598db/mlflow/store/artifact/mlflow_artifacts_repo.py)（tracking endpoint 下的 artifact URI 解析）。

## 本地部署方向（仅研究）

未来可由个人 Web 后端连接单用户、本地无鉴权 MLflow：固定 loopback 地址 `127.0.0.1`，SQLite tracking store，专用本地 artifact root，启用 artifact proxy。无鉴权只限定在 loopback 单用户服务，不绑定公网接口。前端只调用本地 personal-agent 后端，不直连 MLflow，也不接收 artifact URL；artifact URI 必须由可信 run 读回，解析后仍限制为所配置 loopback 服务与 run 下固定路径。后端只生成有限 JSON/CSV/PNG 内存工件，不读任意本地文件，不请求外网，不自动发布或删除工件。

固定记录没有选定 MLflow 镜像来源或 digest，不能在此编造。未来部署前单独核实官方 image 来源并锁 digest。认证模式、allowed-host/Host 校验和 CORS 是部署配置变更，须另行审查；本研究没有修改配置或启动服务。源码依据：[`artifact_router.py`](https://github.com/mlflow/mlflow/blob/ba41106d110b67096384da12b6b85473457598db/mlflow/server/artifact_router.py)、[`fastapi_app.py`](https://github.com/mlflow/mlflow/blob/ba41106d110b67096384da12b6b85473457598db/mlflow/server/fastapi_app.py)、[`local_artifact_repo.py`](https://github.com/mlflow/mlflow/blob/ba41106d110b67096384da12b6b85473457598db/mlflow/store/artifact/local_artifact_repo.py)。

## 未来实现的验证清单（尚未执行）

### Faux 回归

- metrics：手算样例、manifest 类别排序、混淆矩阵方向、`zero_division=0`、test count 分母；coverage 完整才允许 accuracy。
- 配对拒绝：missing/extra/duplicate prediction、split 不一致、未知类别、数据集或 snapshot 不匹配、annotation 缺失/冲突、source `sample.label` 不得回退、空 test split。
- provenance：API synthetic fixture 只能显示 synthetic；来源不明显示 unknown；二者均不伪装成人工 GUI 标注。满足 complete confirmed test snapshot 的 synthetic gold 可测 pipeline。
- REST faux provider：丢失 CreateRun response 后 stable-tag 搜索恢复；0/多项/冲突匹配保持 uncertain；SearchRuns 查询自身不产生副作用；LogBatch 部分写入不能盲重试；FileStore metric append 重复必须识别；artifact 固定路径写后字节读回；重启后恢复本地 claim；取消映射到 `KILLED`。
- 确认 `FINISHED` 前验证 run status、params、dataset input、每项 metrics 及所有工件字节。错误与取消分别留下本地阶段及可读终态；未知写入响应保持 `uncertain`。

### 有真实小样本时的本地验收

仅在 D2 有完整 test split 和 confirmed immutable annotation snapshot 后，以手工构造的小型预测文件运行；逐项人工核算 metrics，读取 run、source/version 参数、test input、metric history 与工件字节，并验证可按相同数据版本比较 runs。若使用 synthetic labels，报告明确标作 synthetic pipeline check；不运行模型、不训练，也不据此声称泛化能力或人工标签质量。当前机器未完成此验收。

## 候选源码隔离与未决项

未来实现可新增 `packages/personal-web/src/ml/evaluation/` 下的纯指标、预测配对、持久 claim/recovery、MLflow REST client 和编排模块；复用 D2 的已确认读取接口，避免改 D2 DTO。该目录/符号目前不存在，是建议而非已实现代码；不包含占位 UI。

未决项：D2 test annotations 尚不完整；MLflow 服务未本地部署；镜像 digest、SQLite/artifact root 的具体路径未锁定；认证、Host/allowed-host、CORS 部署配置未审查；response 字节上限和 Windows 本地持久化故障恢复需在实施时明确。以上都不改变当前的评测数据门槛，也不构成必须由 GUI 生成标签的来源门槛。

## D2 本地依据

- [`packages/personal-web/src/ml/types.ts`](../../packages/personal-web/src/ml/types.ts)：`MlSample`、dataset manifest、annotation row/version 类型。
- [`packages/personal-web/src/ml/integration-types.ts`](../../packages/personal-web/src/ml/integration-types.ts)：D2 operation / annotation 来源字段和 integration DTO。
- [`packages/personal-web/src/ml/annotations.ts`](../../packages/personal-web/src/ml/annotations.ts)：confirmed snapshot 写入、标签归一化、dataset/snapshot 逐行匹配。
- [`packages/personal-web/src/ml/datasets.ts`](../../packages/personal-web/src/ml/datasets.ts)：dataset content ID、类别与 split manifest。
- [`docs/knowledge/0017-label-studio-deployment.md`](../knowledge/0017-label-studio-deployment.md)：D2 部署和 API 合成样例现状；该卡未证明 GUI 标注验收。

文档依据：批准的 [`docs/superpowers/specs/2026-12-01-platform-integration-design.md`](../superpowers/specs/2026-12-01-platform-integration-design.md)、[`docs/ROADMAP.md`](../ROADMAP.md) 与上述固定提交源码。该研究不更新知识卡索引，不代表 E2 已实现或通过验收。
