# 第三阶段首版验收

2026-12-18 在 Windows 上使用 Node 24.14.0、npm 11.9.0 和 Chrome 159。两个个人包保持 0.1.0，Pi、MCP 和 Schema 固定在 1.7.0。本地工作树基于 Pi 提交 `3ba5859f119188e01c1442c4bdb82aa45af37465`，包含未提交的定制。该提交本身无法复原本地个人版。

## 最小回归任务

本机隔离验收已通过。离线安装 339 个包后重新构建，7 项启动诊断与恢复测试通过。Chrome 验收的[历史结果](history.json)记录一次实际检查，[资源结果](resources.json)记录一次扩展调用和一次 MCP 调用。现有 npm 版本会提示不识别两项最小发布时长配置，附带的 p3、p4 应用要求 Node 26.3.1，本轮未运行这两个应用。

在仓库根目录运行。需要已安装 Playwright 的 Python、Chrome、Git、Bash、本机 npm 缓存和已生成的 Pi 模型目录数据。脚本在新建临时目录复制构建所需源码和模型数据，使用锁文件离线安装，禁用安装脚本，再构建 Pi 和个人包。不会在当前工作区重新安装依赖。

```powershell
python docs/validation/2026-12-18-phase3-release/clean.py
```

1. 启动诊断检查固定版本、构建文件、工作目录、配置目录和回环端口。占用端口和缺失构建应产生失败退出码。Git 与 Bash 只检查可执行文件。
2. 备份后恢复到新目录，确认会话与分支编号、对话、项目检查和历史仍在。拒绝已存在的目标、嵌套目录、链接和被篡改的副本。模拟 Opik 返回 HTTP 503 时，本机模拟模型仍完成一次对话，恢复后请求计数没有增加。
3. [历史与中断](../2026-12-18-phase3-history/README.md)使用真实临时 Git 仓库。批准编辑后保留同文件用户改动。批准检查，脚本刻意以 17 退出。重启后能查看失败证据和前一轮变更。等待下一次审批时强停，重启后没有重放。通过 11 条记录核对翻页顺序。
4. [受信任资源](../2026-12-18-phase3-resources/README.md)使用一个本地技能、一个工具扩展及一个 stdio MCP 服务。取消启用不会加载。拒绝调用后没有执行，批准后扩展和 MCP 各执行一次。停用触发清理，重启后保持关闭。

## 本机校验值

| 文件 | SHA-256 |
| --- | --- |
| `package-lock.json` | `908626c1ad20e19405aa5eb40802226f5bdeb2d1239920a6888f443649e11cdd` |
| `packages/ai/src/providers/data/.manifest.json` | `8e195a9e41754ee07b7f43d160f6536b016ab8d86ca431d9e4be4ac24f5c1289` |
| `packages/personal-web/dist/public/client.js` | `e50a07595ae49897bff6bddb7ac870e12fa2200ea7d4b3a82aeea8a1536dcc8f` |
| `packages/personal-web/dist/server.js` | `aa1eecbbfe5099c81acf5a618f6b76d51ebe42d4848713d02d8776c425bb375a` |
| `packages/personal-web/dist/doctor.js` | `277412860a55c05a60fbb650f7a5cd7d53af8e291338f55b042c68d74d282a77` |
| `packages/personal-web/dist/profile-backup.js` | `7cb9c892e284bb8f2515d25e330f4e30b10a5e91bb64bc1b5481db4177bd39cf` |

## 范围

升级采用保留原版、在独立目录验证新版本、切换启动目录的方式，步骤见[升级与回退](../../usage.md#升级与回退)。已验证同版恢复。没有跨版本数据迁移、整机断电、新电脑从网络首次下载依赖或付费模型自主调用验收。备份是明文，需妥善保管。
