# 阶段 6 任务链验收

Windows Chrome 使用临时工作目录、独立配置和两名本地模拟智能体。[运行截图](chain.png)展示了第二步收到的标题和第一步输出。[验收结果](result.json)记录最终评分与外部编号。

1. 发布工单分级和复核两个智能体。选择同一数据版本的第二行，第一步读取标题，第二步将第一步输出映射到 `description`。
2. 启动本机 HTTP 替身，读取模拟的 DeerFlow Java 运行、两次验证记录和已校验的最终补丁。手动关联工程编号。检查保留编号且未保存补丁内容。
3. 第二步等待人工确认时终止工作台和模拟服务。用原配置重启，不再提供 Java 地址。核对等待状态，批准后确认两步执行记录未变，仅一次最终保存，输出 P0 与答案一致。
4. 再次刷新，核对唯一运行、已保存结果和未重复提交。390 像素宽度下没有横向溢出。

本机模拟模型测试还覆盖真实调用前的授权确认、失败步骤重试、重复审批、取消和结果未知时拒绝恢复。未调用付费模型，未启动实际 Java 服务，未验证 Java 写操作。

## 复现

从仓库根目录执行，需要已构建的 Pi 依赖、Python Playwright 和 Chrome。脚本打印新建的临时结果目录。

```powershell
npm run build --workspace personal-web
python docs/validation/2026-12-19-phase6-chain/browser.py
npm run check
```

初次验收时以下命令覆盖 110 项定向测试。后续新增了两项任务链恢复测试。

```powershell
Set-Location packages/personal-web
node --test --test-concurrency=2 --test-reporter=spec test/studio-store.test.ts test/studio-runner.test.ts test/studio-client.test.ts test/studio-http.test.ts test/workspace-navigation.test.ts test/profile-backup.test.ts test/profile-transfer.test.ts test/server.test.ts test/service.test.ts test/project-http.test.ts test/history-store.test.ts test/reliability-http.test.ts test/client-helpers.test.ts test/studio-batch-client.test.ts test/studio-batch-http.test.ts test/studio-scoring.test.ts test/evaluation-comparison.test.ts test/studio-chain-client.test.ts test/studio-chain-http.test.ts test/studio-chain-runner.test.ts test/studio-chain-store.test.ts test/studio-deerflow-client.test.ts test/studio-deerflow.test.ts
```

## 2026-12-20 恢复记录复查

复现了等待确认的记录误标为暂停后仍能读取的问题。存储层现在根据尝试顺序核对下一步、审批顺序、重试预算、最终输出与评分。已保存的尝试和审批只能追加。重试预算还要为剩余步骤各留一次尝试。

在临时工作区分别写入 11 种不一致记录，重新打开时全部被拒绝。恢复原始文件后可正常取消等待中的任务。额外覆盖两步链在第 28 次和第 29 次失败后的重试边界。以下 21 项定向测试通过。

```powershell
Set-Location packages/personal-web
node --test test/studio-chain-store.test.ts test/studio-chain-runner.test.ts test/studio-chain-http.test.ts test/studio-chain-client.test.ts test/studio-store.test.ts test/studio-http.test.ts test/studio-batch-http.test.ts test/profile-backup.test.ts
```

检查针对记录内部一致性，无法证明本地文件来源。如果工作区文件损坏，读取整个智能体目录会失败，需核对文件或从可信备份恢复。

## 2026-12-20 任务链批量评测

在 Chrome 中用同一条两步任务链评测两行工单。第一行等待审批时关闭工作台，重启后逐行批准。核对批准前后两步执行记录相同，第二行单独等待批准，最终两行都评分正确。刷新后没有重复提交，390 像素视口无横向溢出。运行上方脚本可在临时目录的 `result.json` 查看 `batch` 字段。

本机 HTTP 模型替身还覆盖了拒绝未授权批量调用、旧版本重复审批、取消后保留第一行结果、无审批点连续评测三行。未使用外部模型。

## 2026-12-20 跨版本对比

在同一份两行工单上，复制 v1 并将第二步的上一输出映射从 description 改为 title，取消第二步审批后发布 v2。第二行原始标题「数据丢失」被替换，复核步骤从 P0 改判为 P2。Chrome 显示 v1 正确率 100%，v2 正确率 50%，共同评分 2 行，退步 1 行。展开第二行能核对基线 P0 与当前 P2。选择基线和展开样本没有新增 POST 请求。脚本在临时结果目录生成 `comparison.png`。

## 2026-12-20 任务链错例回归集

在 Chrome 390 像素视口中，复核 v2 第二行后切换对比基线，勾选仍保留。保存「工单复测」后检查字段、角色和原始行完全一致。参考答案仍为 P0，未写入预测 P2。刷新后从移动导航打开智能体页面，数据选择器中有且仅有一个该名称的版本。

HTTP 测试验证重复、越界、未审批、已取消、正确行和过期提交均被拒绝。逆序勾选按原始行序保存，同名再次保存生成 v2。模型替身的调用次数在保存前后保持不变。

## 2026-12-20 复用链版本复测

在 Chrome 中选择 v1，以 v2 的一行错例集「工单复测」发布 v3。两个智能体均新增绑定回归集的版本，各自的草稿和当前启用版本仍绑定原数据。发布时未新增评测批次。手动启动 v3 后只运行一行，原有的末步审批仍生效，批准后输出 P0，与参考答案一致。原数据集上的报告未出现在复测基线里。

本机 HTTP 模型替身验证了重复使用同一智能体版本的步骤只创建一个新版本，再次发布时可复用该版本。字段角色不一致、过期请求和附带自定义步骤的请求均被拒绝。发布和未确认的评测均未增加模型调用次数。

## 实现取舍

本机运行了仓库内 Pi Durable 的审批和外部任务示例，验证等待、拒绝、重复通知和取消。当前任务链直接复用已有项目存储和单条试跑入口，沿用数据授权、模型预算和评分规则。每步调用前写入运行状态，结果不明时阻止自动重试。暂未引入额外编排服务或新依赖。

```powershell
Set-Location packages/durable
node --conditions=source --experimental-strip-types test/examples/44-approval-gate.ts
node --conditions=source --experimental-strip-types test/examples/40-tool-waits-for-webhook.ts
```
