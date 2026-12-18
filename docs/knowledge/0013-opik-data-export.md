# 0013：Pi 会话显式导出到 Opik

记录日期：2026-12-01；状态更新：2026-12-04。D1业务/部署规格与TS质量复核关闭；17个测试文件83/83通过，完整check和Web build通过；Opik部署及真实API往返验证通过。本地Opik面板的合成fixture UI/状态读取已在Chrome验证；真实Pi数据预览、真实Opik导出GUI端到端仍未验收，因此本模块整体完成日期仍为空。前置：0004 会话可靠性、0006 轨迹投影、0009 Web 工作台、0012 平台来源与 fork。

## 问题与概念

Pi 能保存会话和工具结果，但如果把界面上的 `message:0` 一类展示编号直接当成远端来源 ID，重新投影或切换分支后关联就可能错位。D1 只导出用户明确选择的当前已保存分支：服务端从 Pi 原生条目生成数据，浏览器先检查完整预览，再用该预览的 ID 确认上传。

**原生来源**包含 Pi session ID、当前 leaf、原生 entry ID/parent ID、消息时间、运行结果和投影版本。`captureExportSource()` 使用 `SessionManager.getBranch()`；不把 `WorkbenchSnapshot` 中的展示记录当永久来源，也不改写 Pi JSONL。

**Trace、span 和 dataset item**是三种不同用途：一个 Opik trace 包含这次导出的会话；助手步骤和工具调用映射为 spans；dataset item 用 `source: "trace"` 和 `trace_id` 引用已确认的 trace，同时保存精确导出 payload，供之后的数据集/评测阶段使用。D1 不运行评测。

**内容 ID 与同意 ID**：`exportId` 是 `canonicalExportPayload` 的 SHA-256，规范内容 `schemaVersion` 保持为1，包含 run 和 `projectionVersion`。`previewId` 使用 `personal-agent:opik:export-consent` 域和 v2 版本，再将 `exportId` 与 URL、workspace、project、dataset 绑定。哈希可发现损坏或错绑，不是同用户恶意篡改的认证机制；没有引入 HMAC。内容或目标变化都会要求新的预览；提交只发送 `previewId`，服务器从持久记录取回预览并重验当前来源。

**实测字段与未知字段**：只记录原生消息已有的 `durationMs` 和 usage token。span 的 `start_time` 使用对应原生消息时间戳，元数据标明来源；这不是工具真实开始时间。缺失的结束时间和耗时不推算，未知 token 不填零。

## 数据流

1. 服务启动时，`readOpikConfig()` 从 `<agent-dir>/platforms.json` 读取显式配置。地址必须是 `127.0.0.1` 或 `localhost` 的 HTTP loopback URL。平台状态只在用户打开面板或刷新时检查，不加入每个 SSE snapshot。
2. 用户在空闲的 Pi 会话打开「Agent 数据 · Opik」。浏览器请求当前分支预览；`captureExportSource()` 先要求服务空闲，再从 Pi 原生 branch 抽取消息与 trace。
3. `readProfileCredentialValues()` 只读取服务端 profile 的 `auth.json`、`models.json` 和相关环境值。静态凭证会尽力脱敏；以 `!command` 配置的动态值不会执行或解析。预览把将发送的 JSON 原样显示，用户应自行检查敏感内容。
4. `OpikIntegration.preview()` 持久化包含目标和 payload 的 format 2 记录。`export(previewId)` 只接受预览 ID，重新检查配置与当前 native source；session 忙时 `captureExportSource()` 拒绝，内容改变时要求重新预览。同一 preview ID 的预览/提交按序共享操作状态；已确认receipt不会被再次预览降级，confirmed重试直接返回记录的receipt，不联系Opik。
5. `OpikClient.export()` 为 trace、span、dataset 和 item 生成稳定 UUIDv7 ID；每次写入前先按 ID 读取，不存在才创建，随后读回确认。dataset 按 Opik 返回的实际 `project_id` 隔离。item 的 source 是 `trace`，并携带 `trace_id`。
6. format 2 的 prepared/submitted/failed/confirmed 和确认回执保存在 `<agent-dir>/platforms/opik/exports/<previewId>.json`。旧 format 1 文件不迁改，旧 confirmed 记录拒绝提交；新预览通过 v2 consent 域取得新 ID，避免覆盖旧记录。相同已确认预览重试直接读取回执。HTTP请求体超限时流式取消并释放 reader；server所有 `close()` 调用（含重入）共用同一 Promise，等待 Pi 和平台任务实际收敛。

## 设计取舍

- **显式预览和确认，而非后台同步。** 会话内容可能包含提示、模型输出、思考文本和工具参数；即使做了脱敏，也不能保证识别任意秘密。界面只导出当前分支，展示完整 payload 后由用户确认。
- **以 Pi 原生条目为事实来源。** `message:index` 是视图编号，不是长期来源标识。导出使用 session/leaf/native entry IDs 和父子关系。
- **本地 opt-in 和故障隔离。** 平台配置不接受浏览器传来的任意 URL；Opik 默认不配置时不影响聊天启动。真实连通性按需检查。
- **稳定 ID 加读回确认。** 网络超时可能发生在服务端已写入之后；相同内容、目标与 native timestamp 会复用 ID，重试先查再写，避免盲目重复创建。
- **不伪造计时和 token。** 原生时间戳能给消息排序，但不能证明工具真实起止；duration/token 缺失时保留未知。
- **按固定版本验证健康响应。** Opik health 会验证固定 2.3.9 `DatasetPage` 响应结构，包括 `size: 0` 和 `sortable_by`，不把任意 200 JSON 当作服务可用。
- **明确动态凭证限制。** UI 提示不会读取或解析命令生成的凭证；服务端不执行 `!command`，也不承诺推断命令结果。
- **不把源码 fork 当运行服务。** Opik 固定 2.3.9 源码已在独立 checkout；当前部署使用官方不可变镜像，不包含用户 fork 定制。D1 adapter 对固定 REST 契约的真实服务集成已验证；这不表示用户 fork 已修改或发布。

## 真实源码路径与关键符号

- `packages/personal-web/src/platforms/config.ts`：`readOpikConfig()` 解析 profile opt-in 和 loopback 地址。
- `packages/personal-web/src/platforms/credentials.ts`：`readProfileCredentialValues()` 收集可识别的 profile/environment 静态凭证；不执行命令配置。
- `packages/personal-web/src/platforms/export-source.ts`：`captureNativeEntries()` 转换 Pi 原生消息；`redactExportSource()` 脱敏；`buildExportPreview()` 生成 DTO 与内容哈希。
- `packages/personal-web/src/service.ts`：`WorkbenchService.captureExportSource()` 要求会话空闲，从 `getBranch()`、session ID、leaf、run state 和投影版本捕获来源。
- `packages/personal-web/src/platforms/integration.ts`：`OpikIntegration.create/status/preview/export/settle()` 管理配置、预览、持久操作记录和重试；相同 preview ID 串行化，并保留已确认 receipt。
- `packages/personal-web/src/platforms/opik.ts`：`OpikClient.health/export()` 对接固定 Opik 2.3.9 私有 REST API，验证 `DatasetPage` health contract，并创建/读回 trace、span、dataset item。
- `packages/personal-web/src/server.ts`：`GET /api/platforms/opik`、`POST /api/platforms/opik/preview`、`POST /api/platforms/opik/export`。导出请求体只接受 `previewId`；关闭时并行 settle 平台和 Pi。
- `packages/personal-web/src/platform-client.ts` 与 `packages/personal-web/public/index.html`：独立平台面板、连接状态、JSON 预览、用户确认和回执；UI 明示不会解析命令生成的凭证。状态检查不轮询 SSE。
- `packages/personal-web/test/platform-roundtrip.test.ts`：以真实 Pi 工具链、faux provider 与本地 faux Opik 验证端到端映射、重试与读回。
- `platforms/opik/REST-CONTRACT.md`、`platforms/opik/DEPLOYMENT-STATUS.md`：固定源码契约和独立服务部署证据。

## 已执行验证与当前限制

- 最终定向回归为17个文件83/83（Web 74、launcher 9）。完整 `npm run check` exit 0（2826 files、No fixes）；`npm run build --workspace personal-web` exit 0。
- 独立规格复审列出的4项业务P2（原3项加format 1升级绑定问题）及部署3项P2/2项P3均已修复并复验关闭；部署2项纯测试、5项AST检查和隔离Compose检查通过。TS质量复审的2项P3（close共享Promise、4 MiB超限stream及时cancel/release）已按7/7复验关闭。
- 2026-12-04浏览器原生`fetch` receiver修复位于`packages/personal-web/src/platform-client.ts`的`PlatformPanelController.request()`：先保存局部transport再普通调用；普通函数fake在旧写法下真实RED（6/7），修复后7/7。根本轮完整`npm run check` session16050 exit0（2,870 files/44s/无格式修复），三项Web定向测试共51/51，personal-web build exit0，九文件quality review PASS且无Critical/Important/Minor findings。
- faux roundtrip 使用本机模拟 provider 和 Opik HTTP 服务，验证 Pi 执行只读 `ls`、trace/span 和 dataset item 写入/读回、相同预览在服务重启后复用，以及导出不调用模型。另完成独立真实服务验收：`/health` 返回200/healthy，`/api/health-check` 返回200/空错误列表，dataset health 的200响应含 `sortable_by`。
- 隔离 TEMP profile 配合本地 faux OpenAI 与 Pi 只读 `ls`，成功向真实 Opik 写入并读回一个 trace、3个span、dataset和item。item 的 `source`、`trace_id`、`dataset_id`、原生 entry IDs 均正确，读回数据与预览深度一致。验收标识：exportId `f0913da58ac1a57ee4ef546b537b63e0df09d7465e5712f9978a02ac4680ece9`；trace `01a23596-2e4e-792f-999e-00c2a349a0a5`；project `01a23596-99d4-72ae-a65c-635b6c19e122` (`personal-agent-smoke`)；dataset `019b76da-a800-7f6a-a45b-126aeb6caea8` (`personal-agent-smoke-dataset`)；item `01a23596-2e4e-7c59-99d9-fd6be886a28f`。源 entry IDs 包含 assistant `2f8eee80`、tool `0e275d6b` 和 tool result `731515ef`。
- 重复确认和新建 adapter 从 receipt 恢复都没有额外 Opik 请求。独立 stop exit 0 只停止 Opik project；Opik 停止期间 Web 的平台状态显示 unavailable，但会话状态、新会话、模型及 prompt API 均返回200，本地 faux provider 完成一次运行并保存 native entries。重新 `start-local` exit 0 后 health 返回200；原 trace、3个span、dataset和item通过 GET 仍存在，关联与内容正确，读取没有写操作。验收结束时 Opik 保持 healthy。用户 Redis 和 Pi 的4317端口未触碰。
- Opik 2.3.9 源码 checkout 在 `D:/Python_Projects/Agent-platforms/opik`，固定提交 `e74191da38197bbc47c24947736e99ed5c9de5f6`，分支 `codex/personal-integration`；origin 是用户 fork，upstream 是官方仓库。本地源码未修改、未 commit/push。
- 2026-12-04新dist真实Chrome合成fixture验证了本地Opik面板呈现并只触发`GET /api/platforms/opik`一次，fixture状态正常；三条页面状态GET均正常、0 POST、0外部请求、0 console/runtime error。没有在此运行中请求Opik preview/export，也没有新增真实平台写入。该浏览器证据不替代本卡既有真实API验收，不证明真实Pi会话导出或Opik平台操作UI端到端通过；preview/显式确认/receipt交互仍待真实流程验收。完整Chrome范围见[本地浏览器验收报告](../validation/2026-12-04-web-ui/README.md)。
- 本地独立 Compose运行使用8个已核对RepoDigest的固定镜像。runtime在执行前逐项直接核对 `platforms/opik/upstream-compose` 下8个实际文件的 Git raw blob 与锁定值匹配；这验证内容与锁定值，不是防篡改认证。未来改进仍是 `start-local` 自身不自动比较这些 raw blob。
- 启停实际使用已审查的 `start-local`，本地不 pull/import，但会创建容器、卷和网络，容器可出网。此前复合命令被工具策略拒绝且原因未知；后续单独只读 Docker image inspect获准exit 0，随后 `start-local` 两次均exit 0。不要推断先前拒绝是Docker本身故障。旧代理加 `opik.ps1 start` 的历史拒绝仍没有具体原因。
- Opik运行地址为 `127.0.0.1:5173`；Web端口 `4317` 的旧进程未在本轮停止。默认 profile 的 Opik配置不含密钥。浏览器 TrustedRPC 未配置；本地合成fixture只验证Opik面板状态读取与布局，真实Pi数据预览、Opik平台preview/export与receipt全流程仍未在浏览器验收。没有真实付费provider调用、密钥/profile读取、`npm test` 或 commit/push。真实往返和离线隔离使用TEMP合成测试数据；验收脚本留在TEMP，不作为项目维护源码。

## 常见失败模式

- 把 fork、源码 checkout、Compose 校验、远端 digest 查询或镜像下载误报成容器健康和真实 API 成功。
- 用视图编号或数组位置作为远端来源 ID，导致分支切换后错配。
- 在重复提交或超时后直接再发 POST，创建重复 trace/span/item；应使用稳定 ID 并先读后写。
- 将 dataset 仅按名称查找，可能误用其他 Opik project 的同名数据集；适配器同时核对真实 `project_id`。
- 把消息时间戳解释成工具执行开始时间，或根据 duration 推导未经记录的 `end_time`。
- 认为凭证脱敏覆盖所有敏感信息。动态命令值不会执行，正文中任意形式的秘密也可能漏过规则；预览仍需人工确认。
- 认为平台连接失败应阻断 Pi 启动。Opik 状态和导出操作与聊天运行隔离。

## 可学习点与可选练习

理解稳定来源 ID、内容寻址、同意绑定、持久状态和远端读回确认怎样组合成可重试的导出流程；对比视图投影与原生会话的职责；识别 `unknown` 与 `0` 在真实测量中的区别。

可选练习：查看 faux Opik 收到的 trace、span 和 dataset item，逐字段追到 native entry；修改一个 payload 字段并观察 `exportId`/`previewId` 变化；让 faux 服务在写入后断开，再用相同 preview 验证 read-before-write 是否复用远端 ID。练习不是后续工程推进条件。
