# 阶段 4 智能体创建与试跑验收

Windows Chrome 使用独立临时工作目录和配置目录。浏览器使用本地工单模拟，测试结束后删除临时项目。[结果](result.json)和[试跑截图](studio.png)记录了本次运行。

- 导入两行示例，复制模板，名称改为「缺陷分级」。仅授权 `title` 并映射为 `issue`，评分答案不可勾选。第一行预览只含标题，草稿试跑为 P1。
- 发布 v1，将输出上限从 512 改成 256，保存并发布 v2。回退到 v1 后第二行结果为 P0，试跑快照仍为 512。
- 终止工作台进程，使用同一配置重启。核对完整数据、两条试跑和当前版本 v1，未重放请求。390 像素宽时智能体页面无横向溢出。

在仓库根目录复现，需要已构建的 Pi 依赖、Python Playwright 和 Chrome。脚本打印新的结果目录。

```powershell
npm run build --workspace personal-web
python docs/validation/2026-12-18-phase4-studio/browser.py
```

全仓 `npm run check` 和以下 73 项定向测试通过。HTTP 与执行器测试使用本机模拟接口验证模型请求、字段隔离、重复提交、工具限制、超时和取消。未验证付费服务或跨模块数据同步。

```powershell
Set-Location packages/personal-web
node --test --test-concurrency=2 --test-reporter=spec test/studio-store.test.ts test/studio-runner.test.ts test/studio-client.test.ts test/studio-http.test.ts test/workspace-navigation.test.ts test/profile-backup.test.ts test/profile-transfer.test.ts test/server.test.ts test/service.test.ts test/project-http.test.ts test/history-store.test.ts test/reliability-http.test.ts test/client-helpers.test.ts
```
