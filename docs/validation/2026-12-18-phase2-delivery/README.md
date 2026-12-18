# 第二阶段 Web 操作审批和交付报告验收

2026-12-18 在 Windows 使用 Chrome 验收通过。模型由本机回环地址上的模拟服务提供，工作台使用独立临时配置。文件编辑和 Node 检查均在临时 Git 仓库实际执行。

1. 在已提交的 `calc.cjs` 加入一行未提交的用户注释。保存检查命令 `node check.cjs`。
2. 请求将 `return 1` 改为 `return 2`。[拒绝审批](deny.png) 后文件字节保持不变，报告显示已拒绝、检查未运行。
3. 再次开启本轮申请并[批准编辑](approve.png)。确认只有返回值变化、注释仍在，交付报告包含已有变更、差异和文件预览。
4. 在项目设置中运行检查，单独批准命令。[交付报告](report.png) 显示 1/1 项通过、退出码 0 和实际输出，仍可展开上一次文件变更。本轮检查没有改动文件，因此显示 0 个文件。

[请求顺序与结果](result.json) 记录本轮验收。截图中已遮挡工作目录和文件绝对路径。

## 定向回归

Web 通过 76 项，个人终端包通过 17 项。真实 CLI 验证了工具注册，终端审批选择使用模拟界面。没有调用付费模型。重复检查命令曾共用同一条结果，修复后验证了同一命令第一次通过、第二次拒绝时分别记录，后续检查保留为未运行。该用例通过 Windows 目录联接打开工作区，并核对审批使用真实路径。

完成下方构建后，在仓库根目录执行以下命令可复跑定向测试。

```powershell
Push-Location packages/personal-agent
node --test test/brand.test.ts test/cli.test.ts test/config.test.ts test/controlled-tools.test.ts
Pop-Location
Push-Location packages/personal-web
node --test --test-concurrency=1 test/approval.test.ts test/delivery.test.ts test/delivery-client.test.ts test/project-store.test.ts test/project-client.test.ts test/project-http.test.ts test/service.test.ts test/server.test.ts test/workspace-navigation.test.ts test/reliability-http.test.ts test/client-helpers.test.ts
Pop-Location
```

## 复现

准备 Git、Node、Chrome 和安装了 Playwright 的 Python 环境。从仓库根目录运行以下命令。脚本将新证据写入终端打印的临时目录。

```powershell
npm run build --workspace personal-web
python docs/validation/2026-12-18-phase2-delivery/browser.py
```
