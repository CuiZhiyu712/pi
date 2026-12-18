# Label Studio 1.23.2 固定源码与 D2 REST 契约

日期：2026-12-02；状态更新：2026-12-03（Asia/Shanghai）

状态：固定源码 checkout 和接口契约已核实。D2本地数据、同步/标注adapter和工作台UI/HTTP代码已实现。本文记录固定上游契约；2026-12-03真实部署、API数据往返与停服隔离证据另列于末尾。GUI及验收脚本的聚合计数尾部尚未关闭。

## 固定源码

| 项 | 值 |
|---|---|
| 上游 | `HumanSignal/label-studio` |
| 用户 fork / `origin` | `CuiZhiyu712/label-studio` |
| 发布 | `1.23.2` |
| commit | `df96d79183156e556d91825d15fa7721f1145e1a` |
| 本地路径 | `D:\Python_Projects\Agent-platforms\label-studio` |
| 本地分支 | `codex/personal-integration` |
| checkout | `--depth=1 --filter=blob:none`，非 cone 稀疏 checkout，仅取契约、许可和分页测试所需文件 |

已从 fork 和官方 `upstream` 分别取得该 SHA，并核对官方 `refs/tags/1.23.2` 指向同一 commit。checkout 分支仍位于该 SHA，`git status` 干净；没有上游源码定制。`LICENSE` 和 `NOTICE` 均保留。以 Git 规范 LF 内容计算的 SHA-256 分别为 `ca656b15c1e22468c7798df4356660755fb1ccd12d7ee0bade82bd65e3038e1b` 和 `c2878293b2b07a7d4513e6938fd73b0fbe2bb5f441b0dcb4f200f2e8cf87fcf7`，与项目现有许可记录一致。机器记录见 [固定来源 JSON](2026-12-02-label-studio-source.json)。

本机没有 `gh` CLI；这里只验证了公开 fork 的 Git fetch，没有读取 GitHub 登录凭证，也没有 push。

## D2 数据流边界

D2 是独立的机器学习数据模块：用户显式上传 UTF-8 CSV/JSON，映射 `sample_id`、`text`、可选 `label` 和 `split`。服务端校验 schema、唯一 ID、大小和样本数量；只处理上传内容，不接受任意本地路径。保存本地数据版本、schema、SHA-256、样本数、split 和 Label Studio 的数字 project/task ID 关联。它不读取或复制 Pi 会话，不训练模型、不调用 GPU。

Label Studio 中的 `label` 应用作本地数据集里的原始标签；不能作为已完成人工标注导入。人工标注在 Label Studio UI 完成，工作台将标注作为新版本导回，不覆盖输入数据或已有标注版本。文本分类项目使用 `<Text name="text" value="$text"/>` 与单选 `<Choices>`；`Choices` 的每个 `<Choice>` 是允许的类别。若数据没有可用类别值，项目配置阶段需要用户给出类别列表。拼装 XML 时需转义类别文本。

推荐 task 数据中保留可见的 `data.sample_id`，把数据集 ID、内容哈希和 split 放入 `meta.codex_ml` 作为远端恢复标记；本地清单仍是来源事实。示例：

```json
{
  "data": {"text": "要标注的文本", "sample_id": "sample-001"},
  "meta": {
    "codex_ml": {
      "dataset_id": "local-dataset-id",
      "content_sha256": "dataset-version-sha256",
      "split": "train"
    }
  }
}
```

这不会让 Label Studio 自动按 `sample_id` 去重；它只为客户端关联和超时恢复提供标记。

## 固定版本 API 契约

以下路径相对于本地配置的 Label Studio base URL。状态码和body以固定源码为准；截至2026-12-03，真实实例已核验health、whoami、项目创建读取、task/annotation写入读回、重复sync与新adapter实例恢复。实际运行中还出现过空project首屏404，固定源码解释和处理边界见末尾。

| 用途 | 请求与成功响应 | 访问与行为 |
|---|---|---|
| 存活探针 | `GET /health/` → `200`，body `{"status":"UP"}` | Django 视图直接返回，不验证数据库或用户身份；还需认证后的 whoami 检查。 |
| PAT 换 access token | `POST /api/token/refresh/`，JSON `{"refresh":"<PAT>"}` → `200 {"access":"<短期 JWT>"}`；业务请求使用 `Authorization: Bearer <access>` | 官方文档说明 access token 约 5 分钟过期。token 类型是否启用受组织设置影响。固定源码默认不启用 legacy token；D2 应使用用户提供的 PAT，且仅服务端持有。 |
| 身份检查 | `GET /api/current-user/whoami` → `200` 用户信息 | 需认证。可在平台 API 操作前检查当前用户/组织上下文。 |
| 项目列表/查找 | `GET /api/projects/?page=1&page_size=100&title=<文字>` → `200 {count,next,previous,results}` | `page_size` 默认 30、最大 100；`title` 是 `icontains` 搜索，不是唯一标识。列表受当前组织和用户权限约束。 |
| 创建项目 | `POST /api/projects/`，JSON 至少含 `title`、`description`、`label_config` → `201`，项目序列化对象含数字 `id` | 需 `projects.create`。保存返回的数字 project ID；用 `GET /api/projects/{id}/` 校验和恢复。title 是展示字段，不能当 source ID。 |
| 同步批量导入 | `POST /api/projects/{id}/import?return_task_ids=true`，JSON body 为任务数组；Community 成功为 `201` | 需 `projects.change` 且用户可访问项目。同步响应含 `task_count`、`annotation_count`、`prediction_count`、`duration`、`file_upload_ids`、`could_be_tasks_list`、`found_formats`、`data_columns`；设置 `return_task_ids=true` 且至少导入一项时还含 `task_ids`。JSON 根可以是单 task object 或 task array。 |
| 分页读取项目 tasks | `GET /api/projects/{id}/tasks/?page=1&page_size=50` → 有任务时返回 `200` JSON 数组 | 当前接口没有 `count/next/results` 包装；默认每页 50。源码也支持 `start`、`length` 别名和 `page_size=-1` 全量读取。D2 应使用有界 `page`，不要请求无界全量。超出末尾会`404`；固定实现也会让存在但`task_number=0`的项目第一页返回`404`。因此不能把任意404当正常结束：适配器必须先验证project和计数，并仅在请求后复核仍为0时对这个特定首屏404返回空数组。 |
| 读取单 task 标注 | `GET /api/tasks/{taskId}/annotations/` → `200` JSON 数组 | 列表排除 `was_cancelled=true` 的跳过项。关联键是 task 数字 ID；结果含 `id`、`task`、`project`、`result` 等字段。当前 D2 只读取 UI 人工完成的 annotation，不用 API 代替人工提交。 |
| 创建 annotation | `POST /api/tasks/{taskId}/annotations/`，JSON body 含配置相关 `result` 数组，可含 `lead_time`、`was_cancelled` 等 → `201`，响应是 annotation 对象 | 需 `annotations.create`。服务端从路径关联 task/project；若未提交 `completed_by`，默认当前 API 用户。D2 不调用此接口，避免把原始标签或工作台操作伪装成人工标注。 |
| 导出格式列表 | `GET /api/projects/{id}/export/formats` → `200` | 需 `projects.view`。实现返回含 `name`/`disabled` 等字段的对象数组，尽管该 view 的 OpenAPI schema 标成字符串数组；运行时应按返回对象选择启用的 `JSON`。 |
| 同步导出 | `GET /api/projects/{id}/export?export_type=JSON&download_all_tasks=true` → `200` 文件附件 | 需 `projects.change`。同步导出返回文件流，不是 REST JSON envelope。默认只导出已标注项；`download_all_tasks=true` 才包含未标注任务。固定 view 文档将同步导出标为 Enterprise 弃用，并说明 Enterprise 可返回 404；D2 目标是 Community 固定版本。 |

项目创建的最小文本分类配置示意：

```xml
<View>
  <Text name="text" value="$text" />
  <Choices name="label" toName="text" choice="single">
    <Choice value="Positive" />
    <Choice value="Negative" />
  </Choices>
</View>
```

相应的人工 annotation `result` 结构由标签配置决定；单选 `Choices` 的单条结果形如：

```json
{"from_name":"label","to_name":"text","type":"choices","value":{"choices":["Positive"]}}
```

## 权限、限制与重复导入

REST 默认要求已认证用户和对象权限。固定源码为项目、任务和标注分别声明 `projects.view/create/change`、`tasks.view/change`、`annotations.view/create` 等权限码；有效 PAT 只代表该用户身份，不绕过其组织、项目或对象访问控制。没有 token、token 过期/禁用与权限不足分别按认证/权限失败处理；前端不应把失败解释成平台未运行。

固定源码默认 `DATA_UPLOAD_MAX_MEMORY_SIZE = 250 * 1024 * 1024` 字节，`TASKS_MAX_FILE_SIZE` 默认同值；文件导入拒绝总文件大小 `>=` 此阈值。JSON task 根数组最多 `1,000,000` 项（超过时拒绝）。这是上游服务配置上限，不是 D2 的安全上传策略；当前适配先将本地输入限制为1 MiB/2,000样本，再要求生成的project/tasks payload不超过2 MiB。超过时返回413，不会拆成多个导入批次。当前在线官方 API 文档写的是250K tasks / 200 MB，与固定release源码默认值不同，因此不能把在线文档的数字当作此checkout的契约，也不能依赖上游较大的默认限制。

重复语义：`Task.id` 是自动数字主键，`Task.data` 是 JSON，没有 `sample_id` 唯一约束。`ImportAPI.sync_import` 将列表交给 `BaseTaskSerializerBulk.add_tasks`，后者对每项构造新 `Task` 并 `bulk_create`。相同 payload 再 POST 会新增任务；没有服务端 idempotency key。项目表也有同一创建者下 title 唯一的数据库约束，但它不能识别数据集；项目列表 title 过滤只是子串搜索。因此：

1. 首次创建后立即本地保存 `{datasetVersion, projectId}`，并在项目 description 留稳定来源标记辅助恢复；按所有项目页精确核对 marker。无唯一匹配、多个匹配或请求超时状态不明时停止自动创建，要求用户消歧，不按 title 复用，不盲目重试。
2. 为每个导入 task 保存本地 `{projectId, datasetSHA256, sample_id} -> taskId` 映射，并将同一稳定来源标记放进 task `meta`。发请求前分页检查相同 marker；成功后读回并核对 `sample_id`、text、split 后再持久化 ID。对于未知响应，只有远端恰好有一条完全匹配记录时才能恢复映射；零条或多条进入人工恢复状态，不批量重导、不自动删改。
3. 串行化同一 project/dataset 的导入。task 导入 API 不提供覆盖或去重；现存 task 的变更、重导和 annotation 覆盖都需要独立的用户动作与版本记录。
4. 导回人工标注时，通过 `projectId + taskId + sample_id` 核验目标，只新增本地 annotation 版本和远端 annotation ID 关联；原始数据集、已有标注和实验结果均不可原位覆盖。

## 关键固定源码

本地源码根目录：`D:\Python_Projects\Agent-platforms\label-studio`。下列路径均位于 commit `df96d79183156e556d91825d15fa7721f1145e1a`：

- `label_studio/core/urls.py::urlpatterns`、`label_studio/core/views.py::health`：health 路由及 body。
- `label_studio/jwt_auth/urls.py::urlpatterns`、`label_studio/jwt_auth/views.py::DecoratedTokenRefreshView`、`label_studio/jwt_auth/auth.py::TokenAuthenticationPhaseout`：token 路由和认证。
- `label_studio/projects/api.py::ProjectListPagination`、`ProjectFilterSet`、`ProjectListAPI`、`ProjectAPI`、`ProjectTaskListAPI`；`projects/serializers.py::ProjectSerializer`：项目创建、查找、分页和 task 列表。
- `label_studio/data_import/urls.py`、`data_import/api.py::ImportAPI.sync_import`、`data_import/uploader.py::load_tasks`、`check_max_task_number`、`check_tasks_max_file_size`：导入 body、响应、限制。
- `label_studio/tasks/models.py::Task`、`tasks/serializers.py::BaseTaskSerializerBulk.add_tasks`：来源字段和重复导入语义。
- `label_studio/tasks/urls.py`、`tasks/api.py::AnnotationsListAPI`、`tasks/serializers.py::AnnotationSerializer`：标注读写结构。
- `label_studio/data_export/urls.py`、`data_export/api.py::ExportFormatsListAPI`、`ExportAPI`、`data_export/models.py::DataExport.get_export_formats`：格式列表与文件导出。
- `label_studio/core/utils/common.py::paginator`、`label_studio/tests/project_tasks_api_paging.tavern.yml`：project task 分页行为和固定版本测试样例。
- `docs/source/guide/api.md`、`docs/source/guide/access_tokens.md`、`docs/source/guide/tasks.md`：该 release 随源码附带的官方指南。

固定源码可用 GitHub commit permalink 查看：[HumanSignal/label-studio@df96d791](https://github.com/HumanSignal/label-studio/tree/df96d79183156e556d91825d15fa7721f1145e1a)。官方在线文档入口：[API 指南](https://labelstud.io/guide/api)、[Access Tokens](https://labelstud.io/guide/access_tokens)、[创建项目](https://api.labelstud.io/api-reference/api-reference/projects/create)、[导入任务](https://api.labelstud.io/api-reference/api-reference/tasks/create)、[Choices 标签](https://labelstud.io/tags/choices.html)。在线文档会随时间更新；若与固定 SHA 冲突，以本地固定源码为本地 D2 适配契约，并在真实实例上再次核对。

## 查验结果与未完成项

- 已核对 fork fetch、官方同 SHA fetch、release tag 指向和干净工作树；未改主 Agent checkout 的分支。
- 已读固定源码路由、项目/导入/任务/标注/导出 serializer 与 view、权限、token 文档、导入器大小限制和分页测试；API shape 来自源码与 OpenAPI 定义，并标出了内部 schema 不一致处。
- 保留了 `LICENSE`/`NOTICE` 并检查规范 LF SHA-256。固定源码审查时没有安装上游依赖或运行安装脚本，没有读取用户profile/key/registry凭证，也没有登录或对Label Studio实例做HTTP调用。
- D2应用侧已按固定契约实现本地数据集、预览/两阶段导入、来源回读、拒绝后只补缺失task、未知写入只读恢复、标注版本和UI/HTTP接口。空项目首屏404窄处理已通过spec/quality，最新83项D2定向测试、完整check/build通过；REST 22项独立复跑两次均通过。更早24文件173/173是历史回归；具体状态见[0014](../knowledge/0014-label-studio-ml-data.md)、[0015](../knowledge/0015-label-studio-sync-backend.md)、[0016](../knowledge/0016-ml-workbench-http.md)。
- **2026-12-03首次数据运行增补**：固定镜像已导入；服务configured/healthy，whoami与owner/target user/org为1/1，legacy token关闭，PAT配置已验。project 1运行POST返回201；只读GET确认`task_number=0`，tasks第一页404。没有发送task import或annotation POST；该profile保留30项prepared tasks且无`tasks.claim`。这是历史运行，不能代表后续批次结果。
- 固定源码 `label_studio/projects/api.py::ProjectTaskListAPI.filter_queryset`（commit `df96d79183156e556d91825d15fa7721f1145e1a`，方法约728–785行）先验证project再分页；空project第一页也可抛`Http404`。适配器先核对project ID、owner、target与`task_number=0`，tasks GET遇404后再读project；只有仍存在且计数仍为0才映射为空数组。计数缺失/非零、项目删除、响应ID不符或其他认证/HTTP错误均拒绝，满页后原有404行为不变。新处理spec/quality审查通过，REST测试22/22独立复跑两次。
- Browser TrustedRPC不可用，GUI仍待验；同一容器stop/start后的数据持久性与恢复后独立GET回读已分段核验。容器重建、主机重启和断电恢复尚未测试，D2整体完成日期仍留空。

## 2026-12-03 第四次真实数据运行增补

- 空项目404处理的独立spec/quality均通过；最新83项D2定向测试、full check和build通过。REST22/22另独立运行两次，均通过。
- 运行UUID `366bcf1608804bc28d82c18a30696877`、dataset `fe5bf25fd4ce14592ba727af422cd95f310e7397335b05d3c563ef239123beab`、operation `8fc8e4d9013e532452c83a377397ea8ca9c55012902c7daf5724fce1ef9cd9b9`在独立profile创建project 2、tasks 1/2和API annotation 1项。远端readback通过；repeat sync与新adapter实例恢复未增加写入。标注初始unlabeled 2，最终annotated 1 / unlabeled 1；reference label保持原值。
- Label Studio停机期间faux chat及新session断言通过，finally重新`start-local`并通过受保护status确认running/healthy。这不表示有第二份native Pi空session JSONL：Pi首次收到真实输入前采用lazy persistence；当次只确认唯一已有JSONL header和新session sidecar idle，没有声称第二份JSONL已落盘。
- 主TEMP验收脚本缺少`getCounts`：try内ReferenceError导致scenarioFailure并跳过末尾adapter复读；try外第二次调用也ReferenceError，主run exit 1。mapping/blocked aggregate count没有最终持久化，具体值未知。helper已仅在TEMP脚本修复，`noUndeclaredVariables`旧脚本RED两处（754/825）后修复GREEN，单文件Node检查1 file/0 errors，未重跑全scenario。
- 独立只读/auth-refresh tail经review与guard stub selftest通过，第四profile执行一次exit0；HTTP全200，请求计数refresh4/health3/identity3/project6/task3/annotation6，remote business writes/blocked/non-auth mutation attempts全0。fresh/repeat adapter读回project2/tasks1,2/annotation1及exact payload/marker/identity-owner，并复用version `9cec676b9c4f818f116b3dbdb852eae4bc158af0f39581de3cd5f27a5fb813d5`。这些0计数不替换主run里未落盘的聚合值。尾部核验已完成；没有第五次全流程，也没有新建project/task/annotation或复播operation。GUI仍待验，D2整体未关闭。恢复纪律见[项目检查点](../PROJECT-CHECKPOINT.md)。
