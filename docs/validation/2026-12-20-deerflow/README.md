# DeerFlow Java 只读联调

2026-12-20 在 Windows 上使用 Java 项目提交 `b4593c8` 的 Spring Boot 测试服务、H2 内存库、脚本模型和实际 Maven 进程。[Chrome 截图](evidence.png)和[验证结果](result.json)来自同一运行。

| 尝试 | 编译 | 模块测试 | 完整验证 |
| --- | --- | --- | --- |
| 第一次 | 通过 | 1 项失败，退出码 1 | 未执行 |
| 自动修复一次后 | 通过 | 1 项通过 | 1 项通过，退出码 0 |

测试脚本在 Java 临时服务直接创建示例任务并依次确认规格、计划和复核。个人工作台只读查看已完成的任务。Chrome 读取的五条记录与 Java 接口一致。工作台校验了 337 字节的最终补丁，显示 `App.value()` 从 2 变成 4。中间失败的实现返回 5。

## 复现

需要 Windows、PowerShell 7、JDK 21、已缓存的项目 Maven Wrapper 和离线依赖、Python Playwright、Chrome 和构建好的 Pi 依赖。在项目根目录执行以下命令，传入受信任的 Java 仓库路径。

```powershell
npm run build --workspace personal-web
python docs/validation/2026-12-20-deerflow/integration.py D:/JAVA_Projects/deerflow-java
```

脚本将固定提交导出到新临时目录，启动 Java 项目自带的离线演示。它只导入演示生成的示例仓库，使用独立工作台配置，在结束时关闭测试进程并清理临时工作区。截图和结果保存在脚本打印的结果目录。未修改 Java 源仓库，未使用付费模型或生产数据库。工作台发起任务、转发审批和取消不在本次验收范围。
