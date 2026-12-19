# 阶段 5 智能体评测验收

2026-12-19 在 Windows Chrome 和隔离工作目录执行。浏览器只使用固定的本地模拟分类器，结果用于验证流程，不能衡量真实模型的泛化能力。见[报告截图](comparison.png)和[运行记录](result.json)。

| 版本 | 授权字段 | 正确数 | 第二条工单 |
| --- | --- | --- | --- |
| v1 | title | 2/2 | 数据丢失，预测 P0 |
| v2 | description | 1/2 | 保存后记录消失，预测 P2 |
| v3 | title 和 description | 2/2 | 恢复标题后预测 P0 |

三次评测绑定同一数据版本、评分列 `answer` 和输出键 `severity`。在 v2 对比 v1 时展开退步行，复核后保存到独立回归集，核对字段角色和原始样本。v3 对比 v2 时显示改进一行。终止服务并重新启动，验证三份完整报告、原数据和回归集均保留，无重复提交。390 像素宽度下页面无横向溢出。

## 复现

需已构建的 Pi 依赖、Chrome 和 Python Playwright。从仓库根目录运行以下命令，浏览器脚本将结果写入独立临时目录。

```powershell
npm run build --workspace personal-web
python docs/validation/2026-12-19-phase5-evaluation/browser.py
```

以下 94 项定向测试通过。其中本机模拟模型接口验证了批次取消、重复请求、付费调用确认和逐行数据隔离。工程评分测试使用预先构造的验收记录，未在浏览器内执行项目测试或调用真实模型。

```powershell
Set-Location packages/personal-web
node --test --test-concurrency=2 --test-reporter=spec test/studio-store.test.ts test/studio-runner.test.ts test/studio-client.test.ts test/studio-http.test.ts test/workspace-navigation.test.ts test/profile-backup.test.ts test/profile-transfer.test.ts test/server.test.ts test/service.test.ts test/project-http.test.ts test/history-store.test.ts test/reliability-http.test.ts test/client-helpers.test.ts test/studio-batch-client.test.ts test/studio-batch-http.test.ts test/studio-scoring.test.ts test/evaluation-comparison.test.ts
```
