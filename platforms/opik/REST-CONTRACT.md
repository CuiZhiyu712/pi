# 固定版本 REST 契约

审查源：`comet-ml/opik` / `CuiZhiyu712/opik`，提交 `e74191da38197bbc47c24947736e99ed5c9de5f6`（2.3.9）。此处是源码契约；真实服务验证结果单独记录，不能混为已联调通过。

UI 反代入口为 `http://127.0.0.1:5173/api/`。Nginx 将 `/api/` 剥离，Java resource 根路径为 `/v1/private/`。请求写入 JSON 时设置 `Content-Type: application/json`，workspace 使用 `Comet-Workspace: default`。本地默认部署没有云 API key；不要把用户模型 API key 发送给 Opik。

|操作|相对 UI origin 路径|请求与返回|
|---|---|---|
|创建 trace|POST `/api/v1/private/traces`|单对象；201，空 body，`Location` 含 ID|
|读取 trace|GET `/api/v1/private/traces/{id}`|200，trace 对象|
|创建 span|POST `/api/v1/private/spans`|单对象；201，空 body，`Location` 含 ID|
|读取 span|GET `/api/v1/private/spans/{id}`|200，span 对象|
|创建 dataset|POST `/api/v1/private/datasets`|`{name, project_name?, description?, id?}`；201，空 body，`Location` 含 ID|
|列 dataset|GET `/api/v1/private/datasets?page=1&size=10&name=...&project_id=...`|200，`{content,page,size,total,sortable_by,...}`；`name` 为大小写无关的部分匹配，`project_id` 可筛选项目|
|读取 dataset|GET `/api/v1/private/datasets/{id}`|200，dataset 对象|
|写 dataset items|PUT `/api/v1/private/datasets/items`|`{dataset_id,items:[{id?,source:"sdk",data:{...}}]}`；204，空 body|
|列 dataset items|GET `/api/v1/private/datasets/{id}/items?page=1&size=10`|200，`{content,page,size,total,...}`|
|读取 item|GET `/api/v1/private/datasets/items/{itemId}`|200，item 对象|

trace/span 的字段均为 snake_case；`start_time` 必填，`end_time` 可选，时间是 ISO 8601 UTC Instant。trace 的 `usage` 是只读聚合结果；token 数写入 span 的 `usage`（整数 Map），成本写入 span 的 `total_estimated_cost`。span 必须包含 `trace_id`，可带 `parent_span_id`；工具 span 的 type 使用 `tool`，LLM 使用 `llm`，普通步骤使用 `general`。

Dataset 查询结果使用固定 `DatasetPage` 契约：响应必须包含 `sortable_by`，即使结果为空也不能省略该字段。health query 请求 `size=1`（源码参数最小值为 1）；空结果响应仍可能报告 `size=0`。

显式提供的 ID 必须为 UUIDv7；不能直接使用 `crypto.randomUUID()` 的 v4。省略 ID 由服务生成。item 的 `id` 是稳定 upsert key；省略会新建。item `data` 是非空对象。source 为 `sdk`/`manual` 时顶层 `trace_id` 与 `span_id` 必须为空；为 `trace` 时必须有 `trace_id` 且 `span_id` 为空；为 `span` 时两者必须同时存在。batch 最多 1000 项，`dataset_id` 与 `dataset_name` 至少一个；可指定 `project_name`。

trace 来源 item 示例（UUID 为结构示例；请求中的 dataset 必须存在，`trace_id` 必须替换为已存在的 trace ID）：

```json
{
  "dataset_id": "018f47b0-7c15-7cc4-9c5e-8f5a0a132201",
  "items": [
    {
      "source": "trace",
      "trace_id": "018f47b0-7c15-7cc4-9c5e-8f5a0a132202",
      "span_id": null,
      "data": {
        "input": { "question": "What is 2 + 2?" },
        "output": { "answer": "4" }
      }
    }
  ]
}
```

源码路径（均相对固定源码仓库）：

- `deployment/docker-compose/nginx_default_local.conf`：`@api` rewrite。
- `apps/opik-backend/src/main/java/com/comet/opik/api/resources/v1/priv/{Traces,Spans,Datasets}Resource.java`：endpoint、HTTP 状态、Location、分页参数。
- `apps/opik-backend/src/main/java/com/comet/opik/api/{Trace,Span,Dataset,DatasetItem,DatasetItemBatch,DatasetItemSource}.java`：write view、字段约束、JSON 命名与 source。
- `apps/opik-backend/src/main/java/com/comet/opik/domain/IdGenerator.java`：UUIDv7 生成及版本校验。
- `apps/opik-backend/src/main/java/com/comet/opik/api/validation/SourceValidator.java`：item 来源与引用 ID 的联合约束。
- `apps/opik-backend/src/main/java/com/comet/opik/infrastructure/auth/RequestContext.java`：workspace header。
