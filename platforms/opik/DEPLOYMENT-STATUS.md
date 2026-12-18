# 部署验证记录

## 当前状态：服务与 API 已运行验证（2026-12-02，Asia/Shanghai）

Opik 当前通过已审查的 `start-local` 本地镜像路径运行，UI/REST 绑定 `http://127.0.0.1:5173`。开始前对 Alpine 锁定镜像执行只读 inspect，exit 0；`start-local` 首次运行 exit 0。此前自动策略拒绝的组合 `start` 记录及未知原因保留在下方历史中。本次运行使用单独审核的本地镜像检查与 `--pull never` 路径；不对旧拒绝推断原因，也不将其视作启动授权。

- Opik `/health` 返回 healthy/200；`/api/health-check` 返回 200 和 `[]`；`datasets?page=1&size=1` 健康查询返回 200，并包含 `sortable_by`。
- 临时 profile 使用本地 faux OpenAI provider 与真实 `ls` 工具运行后，适配器导出和回读成功（exit 0）。trace `01a23596-2e4e-792f-999e-00c2a349a0a5` 含 3 个 spans；project `01a23596-99d4-72ae-a65c-635b6c19e122`（`personal-agent-smoke`）；dataset `019b76da-a800-7f6a-a45b-126aeb6caea8`（`personal-agent-smoke-dataset`）；item `01a23596-2e4e-7c59-99d9-fd6be886a28f`；export ID `f0913da58ac1a57ee4ef546b537b63e0df09d7465e5712f9978a02ac4680ece9`。source、`trace_id`、`dataset_id` 正确，回读内容与 preview 深度相等。重复确认及新的 adapter cache receipt 未再次请求 Opik。
- `stop` exit 0，仅停止 `personal-agent-opik`。Opik 停止期间 temporary webhost 报 platform unavailable；agent state、新 session、model、prompt 请求均返回 HTTP 200，faux provider 调用 1 次，run 成功且 native messages 保存。之后 `start-local` exit 0、health 200；回读原 trace、3 spans、dataset 和 item 均匹配，未额外写入。native tool IDs `0e275d6b`、结果 `731515ef` 保持不变。
- 用户 Redis 与 Pi `127.0.0.1:4317` 未停止或修改。临时 profile、HTTP 服务和 faux provider 已清理。清理无秘密 `readback.mjs` 的 TEMP 目录命令被自动策略拒绝，未执行，也未通过其他方式重试；该 artifact 保留。NodeBrowser TrustedRPC 不可用，因此 GUI 尚未验收。

## 历史记录：2026-12-01（未部署阶段）

当日尚未部署健康，D1 真实服务验收未完成。配置与源码固定完成不等于服务已经可用。

已验证：

- 外部源码 `git rev-parse HEAD` 返回 `e74191da38197bbc47c24947736e99ed5c9de5f6`；`git status --short --branch` 仅显示 `codex/personal-integration`，工作区无改动；origin 为用户 fork，upstream 为 Comet。
- 首次完整历史 clone 无有效进展；改用 `git fetch --depth=1 --filter=blob:none origin <SHA>`，成功接收 1997 个对象约 544 KiB，再完成所需目录的 sparse checkout。未提交或推送。
- 部署用的 8 个原始配置/LICENSE 均用 `git hash-object --no-filters` 与固定提交的 Git blob 对比，一致。Windows checkout 的 CRLF 不作为来源哈希，使用 Git 原始 blob。
- `docker compose ... config --format json` 成功。解析结果恰为 10 个 D1 服务，全部镜像带 immutable sha256；仅 frontend 发布 `127.0.0.1:5173`；后端、数据库、对象存储没有宿主端口；7 个持久卷均有独立项目名前缀。
- PowerShell parser 检查 `opik.ps1`，无语法错误。`opik.ps1 status` 可运行，当前无本项目容器。
- 官方 GHCR/Docker Hub 的 manifest 已实际查询，index 与 Linux/amd64 digest 记录在 `upstream.lock.json`。这些是远端镜像身份，尚无成功加载并运行的证据。

已执行真实启动：

```powershell
docker pull ghcr.io/comet-ml/opik/opik-backend:2.3.9
./platforms/opik/opik.ps1 start
```

启动命令实际请求 frontend/backend、MySQL、Redis、ClickHouse、ZooKeeper、MinIO 和初始化镜像。拉取仍受网络限制，尚未达到容器启动阶段；不能进行真实 trace/span/dataset HTTP 联调。20:46 的 backend 大层进度约为：`06f7c4fd9139` 10.49 / 243.81 MB，`d2b9518d2fa9` 7.34 / 183.43 MB，`4068529981df` 9.44 / 54.57 MB。未观察到内存不足或磁盘不足错误。

只读网络诊断：Docker 已有 HTTP(S) proxy `http.docker.internal:3128`，以及已有 Docker Hub mirror；未更改全局配置。CLI 直接访问官方 Docker Hub 时曾解析至 `59.188.250.54:443` 并连接超时；只为查询命令临时设置 `HTTP_PROXY`/`HTTPS_PROXY=http://127.0.0.1:7897` 后，官方 registry manifest 查询成功。宿主经该代理读取 GHCR 1 MiB Range 返回 HTTP 206，12.656 秒，82,850 bytes/s。一次 8 路分段实验在 GHCR 重定向后的 TLS 连接遇到 WinError 10054 reset，未得到可可靠拼接的数据，因此没有引入未经验证的 OCI 下载/加载器。临时诊断脚本已删除。

20:46 检查原有 Redis 仍运行，Pi 的 `127.0.0.1:4317` 仍由原 PID 2476 监听。没有停止其他服务、调整系统资源、清除容器/镜像/数据卷或修改业务源码。C 盘剩余约 34.36 GB，D 盘约 17.53 GB（十进制），资源尚未形成部署拒绝证据。

当日后续验收要求是：镜像拉取完成后确认 Compose 健康、`/health` 与 `/api/health-check`，再通过个人适配器验证 trace/span 及 dataset item roundtrip。以上要求已由本文件开头的 2026-12-02 最终运行验收补齐。

## 2026-12-02 网络恢复与导入验证（中间记录）

新检查确认 Docker Desktop Engine 29.8.1 当前使用 Linux engine 和 containerd snapshotter；已选 context `desktop-linux` 的本地 endpoint 为 `npipe:////./pipe/dockerDesktopLinuxEngine`。未改 Docker 全局 mirror、代理、context 或系统配置。

默认 Docker CLI 凭据路径下的拉取遇到两种不同错误：`docker.1panel.live` 对 `cloudpirates/image-minio` manifest 返回 403；Redis layer 返回 403；MySQL manifest 请求直达 `registry-1.docker.io` 后返回 401。随后使用新建临时 `DOCKER_CONFIG`（空 `auths`）和显式相同本机 endpoint 重试：Alpine 固定 index digest 已完整拉取，`docker image inspect` 的 `RepoDigests` 与锁定 `sha256:25109184...3f659` 一致；GHCR Opik frontend 2.3.9 固定 digest 已完整拉取，Docker 返回并 inspect 的 digest 为 `sha256:222e7ca2...bfedc`。Redis 匿名 exact-index 重试曾遇一个 layer `unexpected EOF`，重试仍在进行。MinIO release tag 的匿名拉取已有多个 layer 完成，尚未结束；需要完整后核对 tag 的 `RepoDigests` 是否等于锁定 index digest，不能据 tag 成功直接启动。

为受控回退，已从 Google `go-containerregistry` 官方 v0.22.1 release 获取 Windows x86_64 包；官方 `checksums.txt` SHA256 `0e073ea8192c3b8442ec8aaf44d53c1050a09084669fae3a6ceb0f2026cf8b21` 校验通过。crane 仅在用户临时代理环境中执行，不将本机代理地址写入部署配置。对 Alpine 的锁定 Linux/amd64 child manifest `sha256:59855d3d...ce3a95` 实测 OCI layout 导入：导入前 digest 与测试 alias 均不存在；Docker `load` 后 image-ID/Descriptor digest 与该 child digest 完全一致，但 `RepoDigests` 为空，原远端 `repo@digest` 引用不能直接解析。再以该 image-ID 显式 `docker image tag` 到本项目 alias，inspect 后 Descriptor.digest 仍匹配，并以 `--pull=never` 成功运行。仅 OCI ref-name annotation 导入的 alias 出现在 `docker image ls`，但不能 inspect/run，必须先验证 Descriptor.digest 再显式 tag。没有移除任何镜像。

**截至本记录：Opik 服务尚未启动，MinIO、Redis 及其余依赖的真实服务健康与 API roundtrip 均未验收。** 当前正在完成匿名固定镜像拉取及 RepoDigest 核验；随后把一次性匿名 Docker 配置和必要的 digest-checked local-alias 回退接入个人启动入口，再执行真实健康与接口验收。不得把当前镜像导入验证描述为 deployed。

## 2026-12-02 部署预检截止阶段（仅静态与只读核验）

按当前部署复核要求，未再次调用 `start`，也未执行新的镜像拉取。此前被自动策略拒绝的完整 PowerShell 命令为：

```powershell
$env:HTTP_PROXY = 'http://127.0.0.1:7897'; $env:HTTPS_PROXY = 'http://127.0.0.1:7897'; & './platforms/opik/opik.ps1' start
```

CreateProcess 返回 `Rejected(... blocked by policy)`；工具没有提供更具体原因。该命令未执行，不能将预检修复描述为解决了自动拒绝。另一次未设置代理的 `start` 在 Compose `up` 前被本地断言停止：PowerShell 将 null `ports` 计为一个元素；现已改为仅在 ports 非 null 时检查，并增加七个卷名 `personal-agent-opik_` 前缀检查。本节记录的脚本核验只通过 PowerShell AST 与只读 `config`/`status` 完成，没有用 `start` 做检查。

只读验证：`opik.ps1 status` 正常执行，输出项目容器列表为空；`docker compose config --format json` 的断言通过：10 个服务，只有 frontend 绑定 `127.0.0.1:5173`，其余服务没有发布宿主端口，恰有 7 个预期隔离卷。`opik.ps1` 与 `import-pinned-image.ps1` 均通过 PowerShell Parser AST 检查。

当前精确锁定的本地镜像检查结果：frontend、Redis、MinIO、Alpine 存在且其 `RepoDigests` 分别匹配 lock 中的 index digest；backend、MySQL、ClickHouse、ZooKeeper 的锁定 index 引用目前无法本地 inspect。MySQL 有一个此前已启动的匿名 pull 会话仍在运行，最近只读轮询未返回新输出；本阶段未重启该 pull。此前 Compose grouped pull 在 ClickHouse 403 时失败并取消其它镜像下载，因此 backend 不视为已下载。MinIO 固定 tag 的完整拉取成功且 RepoDigest 匹配 index digest `sha256:8dc02a7e509336c8bbb67962086d691bdcde20a2c9327ed68e5081a681f6dbfc`。

服务未启动；无健康检查或 trace/span/dataset API 真实 roundtrip 证据。`deployed` 仍为 false。

## 2026-12-02 固定镜像获取与部署审查修订（启动前快照）

本阶段只获取公开、已锁定的镜像并修改本地部署检查；没有调用 `opik.ps1 start`、`start-local`、镜像导入 helper 或 Compose `up`。所有镜像拉取使用空 `auths` 临时 Docker config 和已核验的同一 Docker Desktop Linux endpoint，没有用户 registry 凭据或本地代理覆盖。

既有 MySQL pull session 9274 以 exit 0 完成，RepoDigest 为锁定 index digest `sha256:ac80b6e09e5b12b4f9d5cd4f6425e43464247aa4ba4f6169da5daf59e5877f7d`。本阶段为 backend、ZooKeeper、ClickHouse 各自执行独立固定 digest pull，全部 exit 0：backend session 85088 / `sha256:f55d23e54318026d5a8bb231480544d67fa4f091709d9de67f3c4f586a15c2fd`；ZooKeeper session 88426 / `sha256:3b6f2194309c5db3314a1c3a27ac6698b3e1145679983782a9402510b8789086`；ClickHouse session 10495 / `sha256:1d45e52080e6ed136a6377863046a0e53d69fb0418d799f12e23184ed6460c55`。三份逐镜像日志位于 `%TEMP%\personal-agent-opik-pulls-20261202\{backend,zookeeper,clickhouse}.log`。没有出现策略拒绝、403、EOF 或其他失败；ClickHouse 无需走 crane 回退。

随后通过空 Docker config 对 8 个锁定 index 引用逐项执行本地 `docker image inspect`，RepoDigest 后缀均匹配 `upstream.lock.json`：backend、frontend、MySQL、Redis、ClickHouse、ZooKeeper、MinIO、Alpine。MinIO 的 daemon canonical RepoDigest 名称省略 `docker.io/`，但 digest 精确匹配；初次 ad-hoc 核验把 `Regex.Escape` 后的 `$` 当作字面字符，误报一次 MinIO mismatch。改为直接按 `@sha256:...` 后缀比较后八项全部通过，镜像未重拉。

部署脚本审查修订：`upstream.lock.json` schema version 2 增加每镜像对应的 Compose service 映射，导入 helper 从 lock 读取服务映射；`start` 与新增 `start-local` 均在 Compose up 前核对每个 service image 是否精确匹配锁定 index 引用或对应 alias。alias 必须符合 lock 计算规则，helper 输出不得改变 image/service mapping，并在使用前再次 inspect Docker `Descriptor.digest` 与 `linux/amd64` 平台。`start-local` 仅 inspect 本地锁定 RepoDigest/alias，缺项逐条列出后退出；全部可用才用 `--pull never --no-build` 启动。该 action 尚未执行。

`config` 不再直接输出 resolved Compose JSON；只返回经过有效镜像映射、端口和卷校验后的 service/image/port/volume-name 白名单摘要。纯合成 summary 测试包含假 `MINIO_ROOT_PASSWORD` 与 `HF_TOKEN` 哨兵值，确认它们不会出现在摘要；不调用 Docker、不读取用户环境。纯合成 policy 测试确认镜像映射漂移、额外 frontend host port 和 descriptor 错误的本地 alias 会被拒绝，并静态确认 `start-local` 分支不调用 pull/import/downloader 且 `up` 使用 `--pull never`。两个 PowerShell 测试均通过。五个项目 PowerShell 文件均通过 AST parse。

`compose.personal.yaml` 为 ClickHouse init 源目录和 ClickHouse 两个 XML bind mount 设置 `read_only: true`；`clickhouse` 与 init service 的四个 named volume 保持可写。独立 Compose v5.5.1 配置解析在空白子进程环境中通过，核验 10 个服务、仅 frontend 的一个 loopback 端口、三个只读源 bind mount 与四个可写 named volume。该检查使用显式空 Docker config、空 env-file 和固定非敏感插值变量；没有继承用户环境变量或输出完整 Compose 配置。

使用 `config --no-interpolate` 的第一次只读验证未通过：upstream `python-backend` 的 `extends.file` 包含 `${PYTHON_CODE_EXECUTOR_STRATEGY:-process}`，保留字面变量后成为不存在的路径。根因记录后改用隔离子进程和空 env-file 解析；修复了审查 patch 中重复声明 `clickhouse-init` 的 YAML key，最终 Compose 配置校验通过。一次纯 sentinel 脚本探针因自动策略在 CreateProcess 阶段被拒绝而没有执行；工具没有提供更具体原因。没有通过换 shell 或包装方式重试该探针；改以不接触环境变量的纯函数合成对象测试验证白名单行为。

**截至本节：锁定镜像全部已在本机验证，但 Opik 服务仍未启动。** 尚无 Compose health、`/health`、`/api/health-check`、trace/span/dataset API roundtrip 证据；不能标记 deployed。
