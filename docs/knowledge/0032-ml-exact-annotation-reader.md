# 0032：按 ID 精确读取不可变标注版本

记录日期：2026-12-06。**状态：完成（E2 前置只读入口；不是完整 E2）**。`MlIntegration.annotationVersion(datasetId, versionId)` 可读取已落盘的指定快照，复用原 reader 与关闭生命周期；不会刷新 Label Studio，也不会创建新快照。

前置：[0014 本地 ML 数据集](0014-label-studio-ml-data.md)中的 `DatasetStore`、内容 ID 与 dataset manifest；[0015 Label Studio 同步与标注版本后端](0015-label-studio-sync-backend.md)中的 snapshot、task ID、quota slot 与只读核验；[0030 ML 本地预测配对与分类指标](0030-ml-local-evaluation-metrics.md)中的固定 annotation version 作为评测真值。计划：[E2 精确读取 D2 标注版本](../superpowers/plans/2026-12-06-ml-exact-annotation-reader.md)。

本模块只提供本地精确读回。没有新增 HTTP/UI、平台写入、MLflow 部署或结果持久化，因此不能据此声称 E2 闭环已完成。

## 问题与解决

`annotations(datasetId)`会检查当前平台状态、拉取 Label Studio 标注，并可能保存一个新版本。评测若选择了较早的 `versionId`，调用该方法就会把“按 ID 读取固定金标”变成“刷新当前标注”。

`annotationVersion(datasetId, versionId)` 只把调用包装进现有 `run()`，再交给私有 `readAnnotationVersion()`。它不暴露文件路径、不复制 parser、不调用平台。示例：同一个 dataset 已有旧版本 A 与新版本 B；调用 A 始终返回绑定到 A 的 rows，即使 B 更新或新 `MlIntegration` 实例重启后也是如此。

## 核心概念与数据流

1. 公开 `annotationVersion()` 调用 `run(() => readAnnotationVersion(...))`。`run()` 负责登记有限操作、拒绝关闭后新工作，并让 `settle()` 等待正在进行的读取。
2. reader 先校验 dataset/version 是否为完整 64 位小写十六进制 ID。非法参数在 integration 开放时返回 `MlDataError(404)`。
3. `AnnotationVersionQuota.pathFor()` 扫描并刷新当前实例的 slot 索引，定位该 dataset 的不可变 snapshot。没有对应 slot、slot 结构损坏或无法读取时沿现有路径映射到 `MlIntegrationError(500)`。
4. reader 读取并验证本地 dataset 与 snapshot 文件：文件类型/大小、JSON schema、版本 ID 与 `annotationVersionId(datasetId, projectId, operationId, rows, source)` 内容哈希，以及 snapshot 与 dataset 的行绑定。
5. 绑定检查要求行数一致，按 dataset 顺序逐行匹配 sample ID 和 split；task ID 必须有效且唯一，source 的 task ID 必须引用这些 row；resolved label 与 annotation label 必须属于 dataset 类别。
6. 成功后只调用 `AnnotationVersionQuota.remember()` 更新当前实例的内存索引并返回 version DTO。读取不更新 slot 文件、不创建版本，也不发起平台请求。

## 错误顺序与保证

| 状态 | 条件 |
| --- | --- |
| `MlDataError(404)` | integration 仍开放，但 dataset ID 或 version ID 格式非法 |
| `MlIntegrationError(500)` | 格式有效但版本缺失、slot/snapshot 损坏、内容 hash 不符、dataset 不匹配或已实现的绑定检查失败 |
| `MlIntegrationError(503)` | `settle()` 已开始关闭；`run()` 先拒绝新工作，即使传入非法 ID 也返回 503 |

“只读”指无网络和磁盘业务写入。`AnnotationVersionQuota` 的进程内缓存仍会更新；这不是磁盘事务、远端 confirmation 或来源认证。

**task ID 限制：** reader 验证 task ID 是正的安全整数、全局唯一，且 source 只能引用 snapshot rows 中存在的 task ID；它没有读取独立历史 task map 来确认某个唯一 task ID 是否曾属于该样本。若同时改写 row 与 source 中的唯一 task ID，并重算有效 snapshot hash，reader 不会识别外部映射被替换。该模块沿用 D2 原有校验，没有扩展历史映射认证。

SHA-256 提供内容绑定和损坏检测，不是带密钥签名。reader 不重新访问 Label Studio，因此不证明 snapshot 当前仍被远端确认；也不证明 GUI 或人工标注来源。调用方对来源的 `synthetic` / `unknown` 认识不能从 snapshot 内容推导。

## 设计取舍

- **只增加窄入口。** 既有私有 reader 已承担 schema、hash、文件与 dataset 绑定校验；新方法不再实现第二套 parser。
- **重用 `run()`，保留错误优先级。** 若在公开方法里先检查 ID，关闭后的非法请求会错误返回 404，且不进入 `inFlight`。包装层直接委托 `run()`，所以 `settle()` 的 503 优先级与等待行为一致。
- **不调用刷新入口。** 不能用 `annotations()` 代替固定版本读取；它会刷新平台并可能发布新快照。
- **不扩大 task 来源承诺。** 本地内容 hash、task 唯一性与 row/source 自洽可发现损坏和结构冲突；它们不等于原始 Label Studio task map 的重新认证。

## 真实源码路径与关键符号

- [integration.ts：公开入口与生命周期](../../packages/personal-web/src/ml/integration.ts#L323)：`MlIntegration.annotationVersion()`、`run()`、`settle()`；私有 `readAnnotationVersion()`、`readStoredAnnotationFile()`、`annotationVersionMatchesDataset()` 与 `isStoredAnnotationVersion()`。
- [annotations.ts：快照内容 ID](../../packages/personal-web/src/ml/annotations.ts)：`StoredAnnotationVersion`、`StoredAnnotationSource`、`annotationVersionId()`。
- [annotation-quota.ts：不可变 slot 索引](../../packages/personal-web/src/ml/annotation-quota.ts)：`AnnotationVersionQuota.pathFor()`、`remember()`、`refresh()`；`publish()` 仅用于 snapshot 生产，本入口不调用它。
- [datasets.ts：本地 dataset 校验](../../packages/personal-web/src/ml/datasets.ts)：`DatasetStore.read()` 与 `create()`。
- [integration-types.ts：返回结构](../../packages/personal-web/src/ml/integration-types.ts)：`MlAnnotationVersion`、`MlAnnotationRow`。
- [新增 reader 测试](../../packages/personal-web/test/ml-annotation-version-reader.test.ts)：真实 `DatasetStore` 和 `AnnotationVersionQuota` 配合自有临时目录构造合成快照；无服务、用户 profile、密钥或真实标注。
- [既有集成测试](../../packages/personal-web/test/ml-integration.test.ts)：兄弟 fixture 展示原同步/标注数据流；本测试不改写既有刷新行为。

## 验证与审查

- **TDD RED：** 新测试先于公开 API 运行；五项测试都因 `annotationVersion` 方法不存在而以预期的 `TypeError` 失败。
- **定向 GREEN：** `node --test --test-timeout=30000 packages/personal-web/test/ml-annotation-version-reader.test.ts` 最终 **5/5**。覆盖旧/新 ID 精确读取、重启后读回、无平台配置、`fetch` 调用数为零、读取前后本地文件集合及字节不变、错误分类、有效 hash 下的 row 顺序/split/重复 task ID/类别绑定拒绝，以及关闭时等待和 503 优先级。
- settle 测试通过 gate 暂停 quota `pathFor()`，启动 `settle()` 后等待一次 `setImmediate` checkpoint，再读取 settled 状态。立刻读取布尔值不能证明事件循环已运行；gate 在断言前释放，最外层 `finally` 也先释放 gate，避免失败时 fixture 清理永久等待。
- 独立 SOURCE SPEC 与 QUALITY 最终均 PASS。第一次质量审查看出 gate 未释放时的失败清理风险，修复后复核通过。hash-valid task ID 测试限定为重复 ID，因为当前 D2 reader 不认证独立历史 task map。
- root 集成 A+B 后定向测试 **19/19**（本片 B 为 5/5）。检查记录 `99053` 虽 exit 0，但早于 settle gate 清理修正；不作为最终验证。冻结后 root 最终完整 `npm run check` 记录 `65656`：exit 0，2,889 个文件、37 秒、No fixes；依赖、import、entry、install-lock、TypeScript、examples 和 browser 检查通过。输出有既存 npm config warnings。本文档交接未重跑测试、check 或 build。

## 常见失败模式

- 评测选择旧 snapshot 却调用 `annotations(datasetId)`，读回当前平台状态并可能生成新版本。
- 认为 hash 格式有效就代表文件存在；有效但无 slot 的 ID 按现有契约是 500，不是 404。
- 在 `run()` 外做参数校验，破坏关闭后的 503 优先级，或不把读取加入 `inFlight` 导致 `settle()` 提前结束。
- 将 quota 的 `remember()` 误认为持久化；它只改内存索引，snapshot 文件不会因 reader 更新。
- 将 task ID 唯一性描述为与 Label Studio 历史 map 完全绑定；目前只能验证 ID 结构、唯一性及 row/source 自洽。
- 把无密钥 SHA-256 描述成来源签名，或声称此 API 验证了远端确认、GUI 操作或人工标注。
- settle 测试只在同一 tick 读取 `settled`，会因为尚未给事件循环机会而总是看到 `false`；用确定 checkpoint，并在断言前及最外层 cleanup 释放 gate。

## 可学习点与练习建议

先从公开 wrapper 跟踪到 `run()`、slot 查找、dataset 绑定和 hash 校验，标出各自能证明与不能证明的事实。再比较 `annotations()` 与 `annotationVersion()` 的副作用和输入：一个刷新当前平台，一个按 ID 读取本地快照。

可选练习（未执行，不是工程继续条件）：

1. 列出开放/关闭两种状态下，非法 ID、有效但缺失 ID 与损坏 snapshot 的状态码和实际负责层。
2. 交换两行顺序后重算合法 snapshot ID，说明为什么 hash 校验可通过但 dataset 绑定仍失败。
3. 同时改写 row/source 的唯一 task ID 并重算 hash，观察当前 reader 的 task 来源边界；说明若要更强认证需要哪个历史映射输入。
4. 逐步跟踪 `settle()` gate 测试，解释为什么 `setImmediate` checkpoint 和 outer `finally` gate release 分别解决不同问题。

练习只帮助理解已完成模块，不要求先完成后续工程。

## 冻结源码 SHA-256

| 文件 | 行数 | SHA-256 |
| --- | ---: | --- |
| `packages/personal-web/src/ml/integration.ts` | 1,963 | `dafada4c5645c65b03eb9777bccddf74eb4f3786216bae8fbacf2332dae763dc` |
| `packages/personal-web/test/ml-annotation-version-reader.test.ts` | 366 | `d987b514040d59a29f33a0e86567502327996ecda5b6e4ec0d98b9c6f0e125cd` |
