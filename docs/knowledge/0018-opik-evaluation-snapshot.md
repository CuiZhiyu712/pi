# 0018：Opik 固定版本数据集快照

记录日期：2026-12-03。**E1 Slice 1 已完成**：规格与代码质量复审最终双 PASS；定向测试 24/24、D1 回归 8/8、完整 `npm run check` exit 0。真实 Opik 只读 smoke exit 0。Slice 2 已于2026-12-03完成验收，见[知识卡0019](0019-isolated-pi-faux-runner.md)；E1整体仍未完成。前置：0013（Opik/D1 数据）、HTTP/JSON、UUID、SHA-256、Node 文件系统。

## 问题与核心概念

评测输入必须绑定到明确的数据集版本，否则同一名称下的内容变化会让两次运行读到不同样本。D1 导出的 item 使用 `{ export_id, payload }`，不是评测 task 的 `{ input, expected_output }`；不能从历史输出推测人工期望答案。Slice 1 因此只读取用户明确选择的版本、保留完整 item，并将每条数据标成可用或 `invalid_input`，尚不运行 Agent 或产生分数。

`EvaluationSampleValidation` 是带 `kind` 的结果：合法项保存原样字符串 `input` 和 `expectedOutput`；无效项保存明确原因，例如字段缺失、字段类型错误或字段超过 8 KiB。空字符串可通过 schema；不 trim、不从 `output` 或嵌套 payload 回填。D1 payload 在测试及真实 smoke 中都按 `input_missing` 保留为无效项。

`EvaluationDatasetSnapshot` 将 Opik loopback target/workspace、dataset/project、固定 `versionId` 与 `versionHash`、`itemsTotal`、有序 item IDs、原始 item data 和 validation 一起保存。`snapshotId` 由 target 与 dataset/version 身份稳定派生；`contentHash` 校验已保存内容。身份相同但内容变化时拒绝覆盖。

## 数据流

1. `createOpikReadOperation()` 验证 server-owned Opik 地址是 loopback HTTP、workspace 格式合法；每个 operation 最多 60 秒和 80 次请求，单请求最多 5 秒。请求只用 GET、`Comet-Workspace` 和 JSON header，不跟随 redirect；响应最多 4 MiB，错误不回显响应正文。
2. `listEvaluationCatalog()` 与 `listEvaluationVersions()` 分开分页。目录最多 500 个、每页 100；版本最多 1,000 个、每页 100。读取 snapshot 时先核对 dataset/project，再从版本列表中查找明确的 `versionId`，以 `versionHash` 调版本读回 endpoint 并逐项核对 ID、hash 和数量。没有版本能力或未找到选择项时失败关闭，不回退 `latest`。
3. items 请求固定使用已核实的 `versionHash`，每版本最多 200 项、每页 25 项；完整读取前后核对 page、请求 size、total、版本 `items_total`、实际条数和唯一 item IDs。每项保留原始 `data`，schema-invalid 项也留在 snapshot 中。
4. `EvaluationSnapshotStore.publish()` 校验项目、版本、条数和 sample tags；将随机临时文件以 `wx`/`0600` 写在同目录，再用 hard link 原子占用最终文件名。落盘后重新读取核验；已存在时只复用完全相同的 snapshot，否则报冲突。读取会重验 schema、路径身份、项目/版本、条数及内容 hash。snapshot 上限 8 MiB。

## 设计取舍

- **固定版本而非 latest。** 版本列表、版本对象和 item query 都使用显式版本身份，避免数据集变化后静默换题。
- **保留无效项而非过滤。** 调用方可以看到哪些远端记录不符合评测 schema，也不会把样本数误认为只剩可运行项。该 slice 不决定 invalid item 后续的 run 状态。
- **独立 GET adapter。** `opik-evaluation.ts` 不改 D1 `OpikClient.export()`，也不实现本slice范围内的发布。手工task-set dataset/items发布已由Slice 3b完成，见[知识卡0021](0021-task-set-publication.md)；experiment准备组件已由3c-2a完成，见[0024](0024-experiment-preparation.md)，逐项trace、score与comparison仍未实现。
- **有限完整读取。** 超出分页、请求或文件上限时拒绝整份 snapshot，不返回部分结果；单项 input/expected 超过 8 KiB 则保留原值并标记 `invalid_input/field_too_large`。
- **内容 hash 是完整性校验。** SHA-256 能检测损坏或意外更改，不是认证或防恶意本地修改的签名。

## 真实源码路径与关键符号

- `packages/personal-web/src/evaluation/types.ts`：`EvaluationDatasetSnapshot`、`EvaluationDatasetSnapshotDraft`、`EvaluationSampleValidation`、`EvaluationSnapshotItem` 定义绑定版本的快照与 schema tag。
- `packages/personal-web/src/platforms/opik-evaluation.ts`：`createOpikReadOperation()`、`normalizeEvaluationTarget()`、`validateOpikUuid()`、`validateOpikVersionHash()` 与 `BoundedOpikReadOperation` 实现受限 loopback GET。
- `packages/personal-web/src/evaluation/dataset.ts`：`listEvaluationCatalog()`、`listEvaluationVersions()`、`loadEvaluationSnapshot()`、`validateEvaluationItemData()` 及 `readAllPages()` 负责分页、wire DTO 和 item 校验。
- `packages/personal-web/src/evaluation/snapshot-store.ts`：`EvaluationSnapshotStore.publish()`/`read()`、`parseSnapshot()` 和 `hashStoredContent()` 实现原子发布及恢复时验证；Slice 3b 新增的 `assertEvaluationSnapshotFits(draft)` 与发布共用 `prepareSnapshot()`，只计算并返回 UTF-8 序列化字节数。
- `packages/personal-web/test/evaluation-dataset.test.ts`：Slice 1 初验的24个用例覆盖本地 faux Opik GET-only、分页/版本固定、样本 schema、上限、不可变落盘及损坏读取；Slice 3b 扩展到26项，Slice 3c-2a 对共享 GET 与 snapshot match 的扩展使当前文件为30项。
- endpoint 与 wire DTO 来源：`docs/research/2026-12-03-opik-evaluation-contract.md`、`platforms/opik/REST-CONTRACT.md`。D1 数据结构见 `packages/personal-web/src/platforms/opik.ts`。

## 已执行验证与范围

- `node --test --test-timeout=20000 packages/personal-web/test/evaluation-dataset.test.ts`：24/24 通过；D1 回归 8/8 通过。规格复审和代码质量复审最终双 PASS。`npm run check` 完整运行，exit 0。
- 对真实本机 Opik 完成一次只读 smoke，exit 0：dataset `019b76da-a800-7f6a-a45b-126aeb6caea8`、project `01a23596-99d4-72ae-a65c-635b6c19e122`、version `01a23596-a66a-709b-b3d1-dae0f093f2c4`，version hash `f093f2c4`。版本共 1 item：valid 0、`input_missing` 1；该 D1 export payload 未被当成 gold。11 个 GET 全部 200，writes 0、blocked 0。
- 首次与二次读取得到相同 snapshot ID `17810275ec37b7772f235c62702917ea1caa522b7a5d423bcb83f2751479d2b3` 和 content hash `15579e9983dd8891d71bcf49832639e6d46b807e25cc80617e242d2f9e042127`。TEMP snapshot 文件 SHA-256 为 `acb44e872079f6f711901541d8b11e709aa008c6aa6bfe0f193641869b92abda`；文件不在仓库中。
- 本 slice 是 source-only，未构建 `dist/`。未运行 faux Agent、未写 Opik 对象、未新增 UI/runner；这些属于后续 slices。以上真实 smoke 只执行一次，未重跑。

## 常见失败模式与待改进项

- 用 dataset 的 `latest_version` 或名称代替用户选中的 `versionId`；或把 versions endpoint 的 `versionId` 和 items query 的 `versionHash` 混用。
- 只相信第一页面的 `total`，忽略后续页面 total 变化、重复 ID 或实际行数不闭合，结果可能悄悄少样本。
- 从 D1 的 `payload.output` 推断 `expected_output`，会把模型历史答案误作人工 gold；缺字段应保留为 invalid。
- 把 200 状态当成数据完整/契约正确；代码仍需逐字段、总数和版本身份验证。
- 版本页的 `size` 表示请求 size；最后一页较短时不能误用返回行数校验它。回归测试覆盖了该契约。
- Snapshot hash 必须保留 JSON 中自有的 `__proto__` 字段；测试覆盖了 tampered file 的拒绝行为。
- **未来非阻断改进**：60 秒 operation deadline 当前基于 `Date.now()`；墙钟跳变可能影响耗时预算。Slice 1 未改为单调时钟，这项改进留待后续处理。

## 可学习点与可选练习

可学习固定版本读取与内容完整性校验的区别、分页计数闭合、tagged validation、原子文件发布，以及 `versionId`/`versionHash` 的职责分离。

可选练习：观察两个版本 ID 如何决定 item 请求；给 faux item 加 `output` 但去掉 `expected_output`，确认仍为 `invalid_input`；篡改已保存 snapshot 的一个字段，观察 `read()` 如何拒绝。练习不作为后续工程推进条件。

## Slice 3b 复用证据（完成日期：2026-12-04）

任务集发布在首次远端 claim 前调用 `assertEvaluationSnapshotFits()`，让“请求小于 8 MiB、但 snapshot 因重复保存 data/validation 而大于 8 MiB”的情况在远端副作用前失败。它与 `EvaluationSnapshotStore.publish()` 共用 `prepareSnapshot()` 序列化、校验和大小计算；实际发布仍按远端真实 version identity 再检查。容量估算使用固定 Opik version UUID/hash 长度作为占位，不写文件、不联网，也不保证异常长度的远端 metadata 能保存。

Slice 3b 验收时 `evaluation-dataset.test.ts` 为26项；该文件扩展测试包含新增 helper 的真实文件字节数与 8 MiB 边界对照。Slice 3b 三组测试组合为 65/65（dataset 26、publication store 7、publication 32，session 50909，exit 0）；spec 与 quality 独立最终复核均 PASS，各自 65/65。根完整 `npm run check` session 13004 exit 0，Biome 2,866 文件、41 秒、No fixes applied。此处只补充已验收 3b helper 的复用证据；本卡原 Slice 1 的 24/24 验收、完成日期与只读 smoke 历史保持不变。3b 未进行真实 Opik 写入，也未接 HTTP/UI 或构建 `dist/`；完整 Slice 3 与 E1 仍未完成。

## Slice 3c-2a 复用证据（完成日期：2026-12-04）

3c-2a 扩展共享 GET adapter 的 `createOpikReadOperation(target, signal?)`，把调用方 `AbortSignal` 传到原生 fetch 与响应 body 读取；每请求 5 秒、每 operation 60 秒/80 请求和 4 MiB response cap 保持不变。`evaluation-dataset.test.ts` 覆盖预先取消时不发 HTTP，以及收到 native fetch 流的首个 body chunk 后触发取消、读取在 5 秒超时前结束。无 signal 的旧调用保留既有有界行为。

同一有界operation新增 `getExperiment()`：仅HTTP 404返回缺失；HTTP 200但JSON正文为null属于无效响应，不可当成“远端不存在”。对应回归使用本机faux HTTP，避免把无效响应当作可新建远端对象的依据。

同片新增纯 `assertEvaluationSnapshotMatches(expected, draft)`，复用 `prepareSnapshot()` 的身份、schema、JSON 编码与 SHA-256 内容 hash；相同 draft 通过，同一 version 下原始 data 或 identity 改变则拒绝。helper 不写入、不覆盖 snapshot；测试核对既有文件字节及目录内容保持不变。

当前根 `evaluation-dataset.test.ts` 为30项。根独立 3c-2a 五文件组合为93/93（dataset 30、experiment preparation 17、remote-run store 7、publication 32、publication store 7；session 12925、exit 0）；独立 SPEC 与 quality 最终双 PASS，各自复核93/93。根完整 `npm run check` session 52815 exit 0，Biome 2,870 文件、62 秒、No fixes applied；既有 npm 配置 warnings 保留。本段记录共享 adapter/helper 被3c-2a复用后的验证，不更改 Slice 1 原24/24、2026-12-03完成日期、真实只读11 GET smoke或 Slice 3b 26/65历史。3c-2a为source-only，无新 `dist/`、真实 E1 Opik 写入、产品HTTP/UI或真实provider；完整 Slice 3与E1仍未完成。准备组件知识交接见[0024](0024-experiment-preparation.md)。
