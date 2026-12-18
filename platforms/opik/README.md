# 个人 Opik 本地部署

此目录提供独立于 Pi 的按需部署入口。固定 Opik 2.3.9；运行的是 Comet 发布的镜像，**不包含用户 fork 的新增源码**。用户源码 fork 为 [CuiZhiyu712/opik](https://github.com/CuiZhiyu712/opik)，上游为 [comet-ml/opik](https://github.com/comet-ml/opik)。

```powershell
./platforms/opik/opik.ps1 start
./platforms/opik/opik.ps1 start-local
./platforms/opik/opik.ps1 status
./platforms/opik/opik.ps1 stop
```

`start` 会下载缺失镜像并启动数据库、对象存储、Java 后端和 UI。`start-local` 只检查本地锁定 digest 或已验证 alias；缺少任何锁定镜像就列出缺项并退出。全部通过后，它才以 `--pull never --no-build` 执行同一个 Compose 启动。它不会自行下载或导入镜像，但成功运行仍会创建项目容器、网络和卷，且容器可以访问网络。UI 为 `http://127.0.0.1:5173`，REST 根为 `http://127.0.0.1:5173/api/`。只绑定 loopback；不发布数据库、管理和 OTLP 端口，不占用 Pi 的 4317。`stop` 只停止 `personal-agent-opik` 项目；保留容器与数据卷，不清理用户数据。运行 `config` 只显示服务、镜像、端口和卷名摘要，不输出 Compose 环境变量；`images` 查看运行镜像。

2026-12-02 的 `start-local` 启动、health、真实 SDK trace/span/dataset 导出回读及 stop/start 数据保留均已验证。当前 Opik 服务健康运行；GUI 尚未验收。测试 ID、精确结果和仍待处理的 GUI 验收记录在 [DEPLOYMENT-STATUS.md](DEPLOYMENT-STATUS.md)。

部署脚本读取当前选中的 Docker context 并核验它指向 Docker Desktop `desktop-linux` engine；不会修改该 context 或 Docker 全局设置。镜像命令使用临时 Docker config（空 `auths`），不使用用户 registry 凭据。`config` 解析 Compose JSON 仅供内存中的验证和白名单摘要生成，不保存或输出完整配置。若普通固定 digest 拉取失败，`start` 会对缺失镜像使用固定 crane 版本，从锁定的 Linux/amd64 manifest 拉 OCI；逐项验证 manifest、config 和 layer SHA256，导入后再检查 Docker `Descriptor.digest`，匹配锁定 child digest 才标记本项目本地 alias。该导入没有 registry `RepoDigest`，因此 Compose 临时 override 只对已核验服务使用这个 alias 和 `pull_policy: never`。普通拉取成功的镜像继续按原来的 index digest 使用。回退下载只读取当前进程已有的标准 `HTTP_PROXY`/`HTTPS_PROXY` 环境，不写入本机代理地址。

D1 的 trace/dataset 功能不启动 Python 评估器、Guardrails、演示数据或 OTLP collector。Compose 中仍保留其上游定义；只有明确选择相关服务才会运行。内存限制合计约 4.6 GiB，是各容器上限之和；空闲时实际使用较少。Docker Desktop 必须已经运行 Linux engine。

持久卷全部带 `personal-agent-opik_` 前缀：`mysql`、`redis-data`、`clickhouse`、`clickhouse-server`、`clickhouse-config`、`zookeeper`、`minio-data`。没有自动删除卷的命令。不要在需要保留数据时手动运行 `down --volumes`。

源码固定提交为 `e74191da38197bbc47c24947736e99ed5c9de5f6`。外部稀疏 checkout 位于 `D:/Python_Projects/Agent-platforms/opik`，origin 指向用户 fork，upstream 指向 Comet，个人分支为 `codex/personal-integration`。未 commit、push 或修改上游源码。需要扩大源码范围时可调整 sparse-checkout；获取缺失 blob 时按单次命令设置代理。

`upstream-compose/` 是固定提交中启动所需的原始配置副本和 Apache-2.0 LICENSE。保留原文可让启动入口不依赖另一目录是否存在；`compose.personal.yaml` 集中记录个人端口、内存和使用报告策略。crane 的固定版本、官方发布文件、Apache-2.0 许可证和 SHA256 也记录在 `upstream.lock.json`；工具只放入系统临时目录，不全局安装。更新时先审查新的 Compose、启动脚本与迁移要求，再更新原文、来源哈希和镜像锁，不能只把版本改成 latest。

`REST-CONTRACT.md` 记录适配器实际依赖的固定源码契约；服务健康状态和镜像下载结果应以 `DEPLOYMENT-STATUS.md` 为准。首次拉镜像可能受 registry 网络影响；脚本失败不会清理已经下载的层或持久数据。网络恢复后可重试 `start`；仅使用本地镜像时先运行 `start-local` 检查。
