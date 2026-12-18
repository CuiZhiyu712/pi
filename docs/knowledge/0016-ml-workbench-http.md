# 0016：ML 数据工作台与本地 HTTP 边界

记录日期：2026-12-03；状态更新：2026-12-04。**本卡范围的UI/HTTP模块已实现**，既有独立规格与质量复审通过。UI controller测试21/21、HTTP测试8/8；空项目首屏404修复的独立spec/quality通过。最新83项D2定向测试（integration 32、client 21、REST 22、HTTP 8）、全仓check和personal-web build均通过，REST 22项另独立复跑两次均通过。此前compiled TEMP server HTTP smoke仍只验证隔离的ML UI入口、idle只读状态、空数据集和正常关闭。真实第四次运行完成project/tasks/annotation写入与读回、重复sync和新adapter实例恢复无新增写入；独立只读/auth-refresh tail exit0，HTTP共200，fresh/repeat adapter恢复project2/tasks1,2/annotation1及原绑定关系，writes/blocked/non-auth mutation attempts均为0。主TEMP汇总脚本仍exit 1且原aggregate计数未知；不能以tail的0覆盖原脚本缺失汇总。停服务期间faux chat与新session断言通过，服务恢复healthy；之后tail从同一project/task/annotation读回数据。TrustedRPC不可用；本地ML合成fixture UI和状态/数据集读取已在Chrome验收，真实Label Studio文件选择、preview、sync、reconcile和annotation交互仍待验；容器重建、主机重启和断电恢复未测试，**D2整体仍未完成**，本模块完成日期：—。前置：[0014 本地数据集](0014-label-studio-ml-data.md)、[0015 同步与标注版本后端](0015-label-studio-sync-backend.md)、[0009 Web工作台](0009-web-workbench.md)、同源HTTP与DOM基础。

## 问题与核心概念

ML数据面板要能管理本地版本、显示准备发送的内容，并让用户明确确认远端导入；网络失败时还要保留每次操作属于哪个项目和账户。例：数据集A的创建项目请求可能已被Label Studio执行，但响应丢失。用户切换到目标B完成另一项操作，再切回A核对时，界面不能把A的结果覆盖成B，也不能重复发A的创建请求。解决方式是让浏览器只持有服务端生成的预览ID和操作ID，保留带目标身份的未决操作清单，并只在同一目标下允许逐项核对。

**控制器与视图DTO**：`MlPanelController`拥有单独的面板状态（连接状态、数据版本、当前选择、预览、同步结果、标注快照、忙碌操作和刷新要求），不读取Pi聊天消息。`MlDatasetView`组合数据manifest、当前同步状态、标注版本列表和 `pendingOperations`。`MlSyncState`是带`kind`标签的状态联合；`MlPendingOperation`只包含`submitted`或`uncertain`状态，不能把已确认回执和未决操作混作一类。

**目标身份与回执**：一次同步目标由服务URL、user ID和organization ID组成。预览绑定数据集ID及目标，提交只传不透明 `previewId`；操作/回执也保留原始目标。切换当前连接目标后，可继续处理新目标上的独立操作；旧目标的未决记录保留但禁用核对，切回原目标后可单独核对。确认项目链接使用回执里的URL和project ID，而不是可能已经变化的当前连接状态。

**预览与真实标注的区别**：用户看到服务端生成的项目JSON和任务JSON，之后确认只发送preview ID，不回传或信任浏览器可修改的JSON。输入数据中的 `label` 明确是参考标签，不是人工标注。标注快照单独显示 `unlabeled`、`consistent`、`conflict` 状态；冲突不投票消除，未标注也不拿参考标签补齐。

**同源请求保护**：“同源”指浏览器页面与API使用相同协议、主机和端口。服务还校验Host、可选Origin及Fetch Metadata，限制路径，设置CSP与其他安全响应头；这些保护针对本机工作台HTTP入口，不等于操作系统沙箱或远端身份认证。

## 数据流

1. `client.ts`挂载聊天面板、Opik面板和独立ML面板。ML状态不依赖聊天SSE快照，也不随聊天更新轮询；用户打开面板或按刷新时，`MlPanelController.refresh()`并行读取`GET /api/ml/status`与`GET /api/ml/datasets`。某一请求失败不会把另一请求的结果当成成功。
2. 用户选择CSV/JSON文件，面板先检查扩展名和1 MiB上限，调用`File.arrayBuffer()`后用UTF-8 fatal decoder解码；`ignoreBOM: true`保留BOM，由后端CSV parser处理。解码失败不发HTTP请求。请求`POST /api/ml/datasets`只保存本地数据，不自动同步；成功后刷新版本列表。后端坏配置会让平台状态显示`unavailable`，不阻止`MlIntegration.create()`初始化本地数据功能。
3. 选择本地版本时请求`GET /api/ml/datasets/:id`。面板显示来源格式、字节数、source SHA-256、类别、样本划分及最多20条样本。至少两个类别且Label Studio状态ready时，才可请求`POST /api/ml/preview`；preview只提交dataset ID，服务端生成项目和任务。UI用`textContent`写入预览JSON，展示为文本，不执行其中的HTML。
4. 用户检查完整JSON后，`POST /api/ml/sync`只带`previewId`；服务端不接受浏览器指定目标URL、token或改写后的任务正文。交互式按钮与`MlPanelController.operation`共同阻止重复点击；请求丢失时设置`requiresRefresh`，在刷新服务器状态前不允许重试。
5. `submitted`/`uncertain`操作进入dataset view的`pendingOperations`。列表保留原始URL、用户、组织和失败阶段；目标不匹配时明确提示切回原目标，不能核对其他目标的任务。通过`POST /api/ml/reconcile`只带服务端operation ID；返回后的旧目标结果写回对应历史项，不覆盖当前目标的active receipt。
6. 只有已确认同步时，才可调用`POST /api/ml/annotations`读取本地不可变标注快照。项目和任务链接由确认回执构造，快照保留未标注与冲突行，并将导入时的参考标签与回读的人工作业分开展示。
7. `server.ts`关闭时先同步登记唯一的`closePromise`，关闭调用重入也共用它；并行等待HTTP停止、Opik/Ml集成`settle()`和Pi service `dispose()`真正完成。

## 设计取舍

- **服务端拥有目标和提交正文**：浏览器上传文件内容或发出预览/操作ID，不传Label Studio地址、凭据或用户可编辑的远端payload。这样预览和提交引用同一服务器保存的请求。
- **有限请求体，按路由分配上限**：普通POST最大64 KiB；仅`POST /api/ml/datasets`可读到8 MiB JSON外层，以容纳最多1 MiB数据文本和JSON封装。数据核心另执行1 MiB/2,000条限制。body以fatal UTF-8解码；超限或无效JSON拒绝请求。
- **请求安全检查覆盖API和静态资源**：拒绝不匹配的Host、跨origin与`Sec-Fetch-Site: cross-site`；解码路径后拒绝反斜杠、NUL和`..`段，静态文件还用`realpath`确认未越出public目录。CSP限制脚本、样式、连接等来源为`self`，并设置nosniff和no-referrer。
- **错误给出安全结论，不泄露异常对象**：client网络异常显示本地通用文本；若响应是有效错误对象，显示服务端的安全`error`文本；未知响应格式以HTTP状态码作fallback，不把token、URL或原始异常串显示出来。
- **按稳定ID恢复UI而不抢焦点**：数据集列表和未决操作列表以稳定`data-list-item-id`记录焦点项；重绘后只有同ID仍存在时才用`focus({ preventScroll: true })`恢复。被过滤掉就不把焦点转给其他项；页面外部焦点不变。
- **失败后保留历史，列表不同步就暂停**：相同内容再次上传会复用同一dataset ID。若数据已保存但`GET /api/ml/datasets`刷新失败，界面保留旧sync、annotation versions和未决操作记录，设置`requiresRefresh`阻止下一步，要求先重新读取服务端状态。
- **本地数据先于远端平台可用**：Label Studio配置损坏或服务不可用只影响连接、预览/同步状态，不应阻止本地文件保存和聊天服务启动。Opik和ML集成关闭时均由各自状态呈现，不合并成Pi agent启动依赖。

## 真实源码路径与关键符号

- `packages/personal-web/src/ml-client.ts`：`MlPanelController.refresh/selectDataset/upload/preview/sync/reconcile/loadAnnotations()`管理数据流、generation过期响应保护与busy状态；`canPreview/canSync/canReconcilePending()`检查目标和操作状态；`presentMlSyncState()`用回执目标生成project链接；`writeMlJsonText()`及`renderButtonListPreservingFocus()`保护文本和焦点；`renderPendingOperations()`与`renderAnnotations()`呈现未决操作及标注行。
- `packages/personal-web/src/client.ts`：独立调用`mountMlPanel(openDialog)`，与聊天、SSE snapshot和Opik panel并列挂载。
- `packages/personal-web/src/server.ts`：`startServer()`处理ML API路由和HTTP边界；GET为`/api/ml/status`、`/api/ml/datasets`、`/api/ml/datasets/:id`，POST为`/api/ml/datasets`、`/api/ml/preview`、`/api/ml/sync`、`/api/ml/reconcile`、`/api/ml/annotations`。`readBody()`按路由限制字节数并fatal解码，`httpStatus()`映射服务/集成错误。
- `packages/personal-web/src/ml/integration-types.ts`：冻结的浏览器DTO含`MlPlatformStatus`、`MlDatasetView.pendingOperations`、`MlSyncPreview`、带tag的`MlSyncState`和`MlAnnotationVersion`/`MlAnnotationRow`。UI只看DTO，不读取存储内部操作记录。
- `packages/personal-web/public/index.html`：`#ml-dialog`及连接、文件上传、数据版本、样本预览、同步JSON、未决操作和标注快照的静态DOM；页面文字标明“仅保存到本地”、参考标签区别和需用户点击确认。
- `packages/personal-web/public/styles.css`：`.ml-modal`、`.ml-upload-form`、`.ml-pending-operation`、`.ml-annotation`等样式，移动布局独立处理。
- `packages/personal-web/test/ml-client.test.ts`：原D2验收为21项controller与DOM边界测试；2026-12-04新增receiver敏感fetch调用测试，当前22项，覆盖fatal UTF-8/BOM、状态/忙碌、preview consent、仅传ID、丢响应后刷新、跨目标历史、回执目标链接、焦点、safe error、参考标签和单一ID列表刷新失败。
- `packages/personal-web/test/ml-http.test.ts`：8项真实loopback HTTP host测试，覆盖大于普通body limit的本地上传、disabled/坏配置、同源与路径、仅转发preview ID、错误状态、64/8 MiB分界以及关闭时等待进行中的请求和ML settle。

## 已执行验证与当前限制

- 独立UI测试21/21；HTTP测试8/8；最新integration 32/32、client 21/21、REST 22/22、HTTP 8/8（合计83/83）。空首屏404适配修复的REST测试另独立复跑两次，均22/22。全仓 `npm run check` 与personal-web build均exit 0；更早全局Node 24文件173/173仅作为历史验证。
- 2026-12-04浏览器原生`fetch` receiver修复位于`packages/personal-web/src/ml-client.ts`的`MlPanelController.request()`：局部保存transport后普通调用；receiver敏感普通函数fake旧写法真实RED（21/22），修后22/22。根本轮完整check session16050 exit0（2,870 files/44s/无格式修复），三项Web定向测试共51/51，personal-web build exit0，九文件quality review PASS且无Critical/Important/Minor findings。
- UI/HTTP模块与空首屏404修复的独立规格和质量复审均闭环。完整`npm run check`检查2843个文件，无自动修复；dependency/TS imports/entry graph/install lock/root TSC/examples TSC/browser smoke均通过。npm min-release-age有unknown configuration warnings。
- compiled TEMP server HTTP smoke exit 0：验证ML UI entry、idle只读状态、datasets为空、Label Studio状态disabled和正常close。M1个人包构建、9项启动器测试及compiled help空格profile路径smoke也exit 0；这些验证没有调用真实provider、读取用户profile/key或使用Docker。
- D2仍未整体完成，但真实API数据往返和服务隔离已有实际验收：第四次运行创建project 2、tasks 1/2并写入/读回1项API annotation；重复sync和新adapter实例恢复没有新增写入，初始unlabeled 2变为annotated 1/unlabeled 1，reference labels保留。独立GET/auth-refresh tail exit0后，fresh/repeat `MlIntegration`读回project2/tasks1,2/annotation1和exact payload/marker/identity-owner；version `9cec676b9c4f818f116b3dbdb852eae4bc158af0f39581de3cd5f27a5fb813d5`复用。tail HTTP共200，writes/blocked/non-auth mutation attempts为0。Label Studio停止期间faux chat与新session断言通过，随后服务恢复healthy。主TEMP汇总脚本仍因缺少`getCounts`而exit 1，末尾复读被跳过、原聚合计数未知；TEMP修复及单文件Node检查通过，没有重跑完整真实scenario。先前project 1空首屏404及30项prepared tasks记录属于旧运行，不能与project 2混算。
- 固定Label Studio 1.23.2源码中，`ProjectTaskListAPI.filter_queryset`先查project再分页；空project第一页也可404。适配器只在发送前核实项目存在且计数为0、404后复读仍满足这两个条件时返回空列表；认证/其他HTTP错误、计数缺失或非零、项目删除和ID不匹配都拒绝，满页后的404行为不变。此适配已通过spec/quality和22项REST测试两次独立复跑。
- Browser TrustedRPC尚不可用。2026-12-04新dist真实Chrome合成fixture验证了本地ML面板呈现，并对`GET /api/ml/status`、`GET /api/ml/datasets`各请求一次，fixture状态正常；全部三条状态GET正常，0 POST/外部请求/console/runtime error。该运行没有访问Label Studio真实服务，没有选择文件、preview、sync、reconcile或annotations；这些真实平台操作流程仍待验。完整浏览器证据见[本地验收报告](../validation/2026-12-04-web-ui/README.md)；DOM测试与compiled HTTP smoke不替代平台端到端验收。真实adapter新实例恢复、同一容器stop/start后的数据持久性与恢复后GET回读、以及服务停止期间聊天隔离均已验；容器重建、主机重启和断电恢复未测试。
- 本次验证未启动Pi 4317 Web服务，也未触碰用户Redis。Opik真实API已验但GUI未验，详见0013；MLflow仍只有fork。D2总体状态及固定源码来源见[知识索引](INDEX.md)、[路线图](../ROADMAP.md)与[来源契约](../research/2026-12-02-label-studio-contract.md)。

## 常见失败模式

- 预览时显示服务器生成内容，确认时却把浏览器JSON原样回传；这会让用户确认的内容与提交内容不同。
- 请求超时后立即再次提交，而不是先刷新或按operation ID核对；可能重复创建项目/任务。
- 从当前连接URL拼旧回执的项目链接；用户切换服务后会打开错误project。链接应绑定confirmed receipt里的target。
- 切换目标A/B后把旧未决任务覆盖为active状态；需要保留operation ledger并严格核对URL、user ID和organization ID。
- 上传返回成功但列表刷新失败时清空pending/annotation历史；应提示刷新，保留已有ledger并暂停新操作。
- 把label字段展示为“人工标注”，或把冲突、未标注样本合并成单一类别。
- 在列表重绘时始终focus第一行；会抢走用户正在编辑的其他控件焦点，并导致滚动位置跳变。
- 把同源CSP和loopback Host检查当作本机用户隔离或安全沙箱；当前服务仍是单机信任边界。
- 把`faux` HTTP/JSON测试、UI代码实现或项目源码checkout当作真实Label Studio已连接、账户已配置或已人工标注。

## 可学习点与可选练习

区分local dataset、server preview、operation receipt与annotation version；跟踪“用户确认ID → 服务端查回请求 → POST → 未知状态保留 → GET核对 → receipt link”的边界。理解浏览器File从原始字节fatal解码、JSON HTTP body字节上限、服务端路由校验是三个不同的输入检查层；对照same-origin校验与登录认证的能力差异。

可选练习：阅读`MlPanelController.sync()`，模拟服务端已完成导入但响应丢失，说明为什么必须先刷新；把目标从A切到B再切回A，手工追踪两个operation ID与project URL；筛选掉当前焦点数据集后观察焦点为何不跳到无关项；对照`reference label`与`consistent/conflict/unlabeled`标注行，说明它们在数据语义上的区别。练习不是工程推进条件。
