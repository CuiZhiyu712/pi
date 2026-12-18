# 项目配置浏览器验收 · 2026-12-14

在 Windows 使用编译后的 Web 服务、无头 Chrome 158、临时个人配置目录和回环模拟模型。客户端指纹以 `f660788f` 开头，见[构建指纹与请求记录](result.json)。未访问真实模型或用户配置。

| 操作 | 结果 |
| --- | --- |
| 两个标签页同时读取 A 项目，分别编辑 | 先保存的请求返回 200，另一页收到 409。旧草稿保留，服务端记录不变，点击放弃草稿并重读后显示新值。[390×844 截图](conflict.png)中工作区路径已遮挡，页面无横向溢出。 |
| 保存另一个模型、编码约定和两条检查命令 | 活动会话模型不变，无模型请求。新会话显式发送一次，模拟服务实际收到所选模型和编码约定，消息不包含检查命令。 |
| 同一配置目录依次启动 A/repo、B/repo、A/repo | B 初始为空，写入 B 后重启 A，模型、约定、检查命令和版本均与 A 的原记录一致。 |
| 检查本机存储 | 两个项目目录均为空，没有生成检查命令中的标记文件。个人配置目录有两个项目文件，均不含模拟提供方的占位密钥。 |

首轮驱动在冲突检查附近长时间等待，手动终止了该轮测试进程，未定位具体卡点。复跑检查 HTTP 状态、页面草稿和服务端回读结果，省去了读取 409 响应体的步骤。

## 定向回归

以下 62 项通过，包括项目存储 6 项、设置页 5 项、服务与 HTTP 3 项，以及原有会话、导航和连接回归。测试发现项目模型不可用时切换会话可能恢复到工作台默认模型。修复后，返回该会话仍然禁止发送，直到用户明确选择可用模型。另用[首次启动脚本](../2026-12-13-phase1-startup/startup.py)复验空配置禁止发送、切换模型和窄屏菜单。

```powershell
Set-Location packages/personal-web
node --test --test-concurrency=1 --test-reporter=spec test/project-store.test.ts test/project-client.test.ts test/project-http.test.ts test/service.test.ts test/server.test.ts test/workspace-navigation.test.ts test/reliability-http.test.ts test/client-helpers.test.ts
```

## 复跑浏览器验收

从仓库根目录执行[脚本](browser.py)。需要 Python 3.13、Playwright 和本机 Chrome。脚本打印临时证据路径，测试结束后关闭自身服务并清理临时工作区。

```powershell
npm run build --workspace personal-web
$deps = Join-Path $env:TEMP 'personal-web-phase1-20261213-playwright-deps/lib'
if (Test-Path -LiteralPath $deps) { $env:PYTHONPATH = $deps }
python docs/validation/2026-12-14-phase2-project/browser.py
```
