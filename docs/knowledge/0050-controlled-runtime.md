# 0050 运行记录、扩展授权与首版恢复

## 如何判断命令是否真的执行过

模型可能回复「已修复」，但检查在等待批准时工作台就退出了。重启后应分别查看工具结果、检查退出码和文件差异。若历史只显示已批准而没有执行结果，先核对实际文件或远端状态。自动重试有可能重复写入。

1. [会话服务](../../packages/personal-web/src/service.ts)在运行开始、展示审批、收到决定和运行结束时写入历史。未正常结束的记录保留中断状态。一次性审批只在内存中有效。
2. [历史存储](../../packages/personal-web/src/history-store.ts)按工作目录与会话 ID 区分目录，按分支祖先筛选运行，每页最多 10 轮。派生会话有新 ID。原生会话尚未保存时，重启后可能无法定位这些记录。
3. [交付报告](../../packages/personal-web/src/delivery.ts)对比轮初和轮末文件内容，核对受控写入的前后值。外部进程修改的文件可能标记为来源未知。重复检查命令分别记录。终端 [`/trace`](../../packages/personal-agent/src/trace.ts)读取 Pi 原生分支，每页 8 条。
4. [资源目录](../../packages/personal-web/src/resources.ts)只接受本机配置文件声明的来源。启用允许加载代码或启动进程。受控轮次再将工具目录与调用入口提供给模型，每次调用绑定一份来源、参数和审批。扩展具有主进程权限，不能用这层审批隔离恶意代码。
5. [启动诊断](../../packages/personal-web/src/doctor.ts)只做本机预检。[备份工具](../../packages/personal-web/src/profile-backup.ts)在服务停止后复制指定数据，恢复前核对清单及 SHA-256，恢复到新目录。切换版本时保留旧版代码与原配置，独立验证恢复副本。

## 复查入口

- [配置、诊断和恢复命令](../usage.md)
- [重启与取消证据](../validation/2026-12-18-phase3-history/README.md)
- [技能、扩展与 MCP 验收](../validation/2026-12-18-phase3-resources/README.md)
- [隔离构建与回归脚本](../validation/2026-12-18-phase3-release/README.md)
