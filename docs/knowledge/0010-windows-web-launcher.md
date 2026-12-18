# 0010：Windows bat 与桌面快捷方式

状态：完成。完成日期：2026-12-01（Asia/Shanghai）。前置：0001、0009、Windows 路径和进程。

## 问题与行为

每次启动都要切目录并输入密钥文件参数。现在双击桌面 Personal Agent Web 快捷方式即可启动同一 Web 服务；浏览器访问终端显示的本地地址。保持终端打开，Ctrl+C 停止服务。

## 核心概念与数据流

桌面 .lnk 保存目标和起始目录，本身没有复制项目。流程为 .lnk → 仓库根 start-web.bat → cd /d 到 bat 所在目录 → 检查 Node、构建和密钥文件 → node.exe 执行已有 server.js → 服务端读取文件并选择 DeepSeek → HTTP/SSE。

真实源码：`start-web.bat`，入口为文件首行，失败分支 `:failed`；复用 `packages/personal-web/src/server.ts` 的 main，未更改模型或会话实现。快捷方式本机路径为 `C:\Users\14290\Desktop\Personal Agent Web.lnk`，目标为 `D:\Python_Projects\Agent\start-web.bat`。

## 取舍与边界

bat 使用 UTF-8 和 CRLF，以正确解析中文密钥路径；setlocal 将环境改动限制在启动进程。保存的是用户已指定的文件路径，密钥内容仍只由 Node 服务读取。`PERSONAL_AGENT_KEY_FILE` 可覆盖默认位置。`%*` 原样转交现有 CLI 参数，例如另设端口。

启动器不自动安装、更新或构建；缺少依赖/产物时显示提示，错误暂停窗口以便查看。没有加入后台常驻或自动打开浏览器，也没有在登录时自启动。原 Web 视觉交互待验收状态不因快捷方式完成而改变。

## 已执行验证

- 创建 .lnk 后用 WScript.Shell 重新读取，确认目标和起始目录正确。
- 从临时目录通过 cmd.exe 实际运行 bat，在临时空闲端口获得真实 /api/state；workspace 为项目根目录，provider 为 deepseek。证明目录切换和中文密钥路径可用。
- 未发送模型请求；验证后只停止本次创建的 Node 和 cmd 进程，不影响原服务。

## 失败模式与可学习点

移动密钥文件会导致启动检查失败，可更新环境变量；移动项目会使快捷方式失效，需重建目标和起始目录。端口占用由服务报错，不会终止占用进程。缺少 dist 时按提示构建。Node 未加入 PATH 时需先修复安装。

可选练习：从不同磁盘目录调用 bat，解释为何 cd 需要 /d、为何路径要加引号；比较 .lnk、bat 与 server.js 各自负责的工作。练习不阻塞开发。
