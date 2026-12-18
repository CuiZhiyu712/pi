# Label Studio 本地部署

此目录提供独立的 Windows / Docker Desktop 部署入口。运行官方 Label Studio 1.23.2 amd64 镜像；它不构建或包含 `CuiZhiyu712/label-studio` fork 的源码改动。固定上游仓库、提交、镜像 digest、数据卷和 Docker endpoint 记录在 [upstream.lock.json](upstream.lock.json)。此目录同时保留该固定源码的 [LICENSE](LICENSE) 和 [NOTICE](NOTICE)。

当前验收状态：host OCI镜像导入、真实服务启动与账号/API配置均已通过。首次 `init-account` 报告旧ACL路径缺少`SeSecurityPrivilege`；没有保存精确`ScriptStackTrace`。只读检查发现匹配锁的`credentials-prepared` state，保留该state/bootstrap ID后已成功续跑。当前phase为`configured`，容器健康且镜像/卷/ownership policy核验通过；whoami user/org为1/1，legacy token关闭，bootstrap token和bootstrap.env移除，PAT保存于受保护profile文件。account/state/PAT的DACL均为受保护的当前用户与`SYSTEM`两个FullControl allow ACE。Opik前端HTTP 200，既有URL和`retain: true`保留。project 1旧运行遇到task首屏404，prepared tasks保留；适配器窄处理已通过spec/quality，D2定向测试83项和full check/build通过，REST22/22独立复跑两次。最新第四次真实运行在独立profile创建project 2、tasks 1/2和API annotation 1项并通过远端readback；repeat sync和新adapter实例恢复没有增加写入，reference label未覆盖。Label Studio停机期间faux chat与new session断言通过，随后恢复running/healthy。主TEMP验收脚本因缺少`getCounts` helper exit 1，末尾adapter复读跳过、main aggregate counts未知；随后独立GET/auth-refresh tail经review和stub selftest后exit0，HTTP全200且没有业务写入/阻断/non-auth mutation，读取内容与身份绑定一致，不以tail的0替代main未知计数。D2 API/data子范围已验，GUI仍待验，整体D2未关闭。细节见[DEPLOYMENT-STATUS.md](DEPLOYMENT-STATUS.md)与[项目检查点](../../docs/PROJECT-CHECKPOINT.md)。

## 首次配置

要求 Windows、PowerShell 7（`pwsh`）和 Docker Desktop Linux engine。按顺序运行：

> 下列命令是首次部署的操作顺序，本轮已按此完成至 `configure-api`。`init-account`、`start-local` 和 `configure-api` 已成功；不要重复运行已完成的 bootstrap 初始化步骤。API数据往返及同容器stop/start后恢复GET回读已验；浏览器GUI、容器重建、主机重启和断电恢复仍待验收。

```powershell
pwsh -NoLogo -NoProfile -File .\platforms\label-studio\label-studio.ps1 -Action config
pwsh -NoLogo -NoProfile -File .\platforms\label-studio\label-studio.ps1 -Action import
pwsh -NoLogo -NoProfile -File .\platforms\label-studio\bootstrap.ps1 -Action init-account
pwsh -NoLogo -NoProfile -File .\platforms\label-studio\label-studio.ps1 -Action start-local
pwsh -NoLogo -NoProfile -File .\platforms\label-studio\bootstrap.ps1 -Action configure-api
```

命令在仓库根目录运行。`config` 只显示固定配置摘要。`pull` 单独拉取并核对锁定的 linux/amd64 manifest；失败时只显示固定错误分类、HTTP 状态码和 endpoint 主机名摘要，不显示原始 Docker 错误文本或 URL 凭证、路径与查询参数。`init-account` 要求该镜像已经本地存在；它只在新建并标记的项目卷上运行一次性 `label-studio init -q --enable-legacy-api-token`。`start-local` 只使用本地锁定镜像，明确设置 `--pull=never`，不使用 Compose、`.env` 或调用方环境变量为服务注入配置。它会等到容器的 `/health/` 探针通过。最后 `configure-api` 通过真实 API 创建并保存 PAT；在关闭 legacy token 或写入平台配置前，会先用 PAT 换取 access token，并核对 `whoami` 的邮箱、用户 ID 和活动组织 ID。

拉取引用显式固定为 `registry-1.docker.io/heartexlabs/label-studio`，避免通过 `docker.io` 默认别名走 Docker daemon 配置的第三方镜像站。本模块不修改 daemon mirror、proxy 或镜像内容；tag 与已核验 digest 不变。Registry manifest 元数据已核对；此前的 Docker daemon 官方 qualified pull 历史及本轮导入结果见 [DEPLOYMENT-STATUS.md](DEPLOYMENT-STATUS.md)。Host OCI `import` 已 exit 0，Docker `load` 后锁定镜像策略和额外只读 RepoDigest/platform 复核均通过。

如果 Docker daemon 的 `pull` 无法完成，可显式改用主机侧导入：

```powershell
pwsh -NoLogo -NoProfile -File .\platforms\label-studio\label-studio.ps1 -Action import
```

`import` 使用锁定的 Google `go-containerregistry` crane `0.22.1` Windows x86_64 release，下载前按锁中 SHA-256 校验归档，保留 Apache-2.0 LICENSE，只提取 `crane.exe` 与 `LICENSE`。镜像从固定的官方 `repository@linux/amd64 digest` 获取为 OCI layout；导入前逐个核对 manifest、config 和 layer 的 digest 与大小，并核对 config 为 linux/amd64。Docker `load` 后仍按原镜像引用与精确 RepoDigest 策略检查；失败时不会改用本地别名或启动容器。

Docker Desktop 默认使用 containerd image store，但实际设置可能不同；本轮 OCI layout `docker load`、导入后的锁定镜像策略检查和额外只读 RepoDigest/platform 复核均通过，镜像为 `linux/amd64` 且 RepoDigest 精确匹配锁定的官方 child digest。若其他环境的 image store 不接受该归档，动作会失败并停止在启动服务之前，不会改写 Docker Desktop 设置。crane pull 参数与 OCI annotation 行为按 [crane 0.22.1 pull.go](https://github.com/google/go-containerregistry/blob/v0.22.1/cmd/crane/cmd/pull.go) 固定；Docker Desktop image store 行为见[官方说明](https://docs.docker.com/desktop/features/containerd/)。

工具归档、提取出的 crane/LICENSE、OCI layout 和 load archive 留在 `%LOCALAPPDATA%\personal-agent\cache\label-studio\crane\0.22.1\` 下的独立运行目录，不写入仓库，也不会自动清理。crane 子进程使用单独的 `config.json`，内容只有空 `auths`；系统 HTTPS proxy 只映射到该子进程环境，不改全局代理，也不输出 proxy userinfo。crane 使用 Go HTTP 客户端，所以主机 .NET 能访问 Registry metadata 还不能证明 layer 下载成功；每个子进程的 stdout 与 stderr 分别限制为 64 Ki 个 UTF-16 字符，以 4 Ki 字符块并发读取，stdin 立即关闭，超限或超时会停止该子进程并只输出固定摘要。此动作不创建或启动容器，也不初始化账号；`start-local` 仍只使用本地精确锁定引用，不自动调用 `import`。

单容器部署使用显式 Docker CLI，因为服务只需要一个容器，并且脚本需要逐项核验 Docker endpoint、镜像、资源标签与卷归属；省去 Compose 的 `.env` 和变量插值来源，也避免维护第二份服务配置。

部署配置固定为：

- 容器：`personal-agent-label-studio`；数据卷：`personal-agent-label-studio_data`。两者都有平台、项目、角色和 bootstrap ID 标签。bootstrap 只接受同一 profile state 拥有的空卷；发现无主资源或已有数据会停止。
- 宿主端口只绑定 `127.0.0.1:8081`，容器端口为 `8080`。启动前先检查端口；占用时脚本停止，不会关闭占用者。
- Label Studio 使用镜像默认 SQLite 数据库，不接入 Redis 或 PostgreSQL。容器限制为 2 GiB 内存与 2 CPU，并以固定 `/health/` 路径做存活检查。
- Docker CLI 固定使用 Docker Desktop Linux named pipe 和 TEMP 下唯一但不存在的 `--config` 路径；脚本不创建该配置目录/文件，不读取用户的 Docker registry 凭证。脚本显式传入关闭无邀请链接注册和 `WARNING` 日志级别两项设置；容器策略拒绝 `LABEL_STUDIO_USERNAME`、`LABEL_STUDIO_PASSWORD`、`LABEL_STUDIO_USER_TOKEN` 三项 bootstrap 变量，并要求这两项设置。此检查不把镜像自身默认环境变量当成完整白名单。

## 账号与 PAT 文件

所有秘密都放在仓库外的 `$env:USERPROFILE\.personal-agent\agent\platforms\label-studio\`，该目录及文件 ACL 仅允许当前 Windows 用户和 `SYSTEM`：

- `account.json` 保存 Label Studio GUI 登录 email/password 及经 `whoami` 核验的数值用户 ID、活动组织 ID；首次初始化时也暂存 bootstrap token，API 配置成功后脚本移除 token，只留下 GUI 登录信息和身份绑定。
- `pat.txt` 保存完整的长期 refresh PAT。不要粘贴、提交或手动复制到日志中。
- `bootstrap-state.json` 仅记录阶段、随机资源归属 ID 和非秘密文件路径，不保存账号密码、bootstrap token 或 PAT。
- `bootstrap.env` 是一次性 CLI 使用的秘密环境文件；只有 PAT 创建、Bearer 身份核验、legacy 关闭及 `platforms.json` 原子更新全部成功后才会删除。失败时保留，便于人工恢复，不代表可以盲目重试。

成功配置后，`$env:USERPROFILE\.personal-agent\agent\platforms.json` 保留 Opik 等其他顶层项，只增加或替换下面这个 `labelStudio` 对象。已有 `labelStudio` 只有在 URL 与 tokenFile 路径都完全匹配且对象恰有这两个字段时才接受；其他配置视为冲突，脚本会停止且不会覆盖：

```json
{
  "labelStudio": {
    "url": "http://127.0.0.1:8081",
    "tokenFile": "<绝对路径>\\.personal-agent\\agent\\platforms\\label-studio\\pat.txt"
  }
}
```

已有的其他平台配置（包括 Opik）会保留。此次配置后 Opik URL 仍为 `http://127.0.0.1:5173`，其 `retain` 设置保持 `true`。写入先生成同目录临时文件，再原子替换；已有文件的 DACL 会复制到替换文件。ACL helper 只读写 DACL，不操作 owner/SACL；不保证 `File.Replace` 对任意 owner/SACL 元数据逐位保留。新文件限制为当前用户与 `SYSTEM`。

## 日常操作与恢复

```powershell
pwsh -NoLogo -NoProfile -File .\platforms\label-studio\label-studio.ps1 -Action status
pwsh -NoLogo -NoProfile -File .\platforms\label-studio\label-studio.ps1 -Action stop
pwsh -NoLogo -NoProfile -File .\platforms\label-studio\label-studio.ps1 -Action start-local
```

`status` 只检查本项目的精确容器名并输出白名单摘要，不显示容器环境。`stop` 只停止通过镜像、标签、卷、端口和资源策略核验的本项目容器；保留容器与数据卷，不提供删卷操作。用户可访问 `http://localhost:8081` 并从 `account.json` 本地读取 GUI 登录信息。

`bootstrap-state.json` 阶段为 `init-requested` 时，账号初始化的结果未知；阶段为 `pat-creation-requested` 且没有 `pat.txt` 时，PAT POST 结果未知。两种状态都禁止重复请求。后者需先在 GUI 核实并撤销可能已生成的 PAT；确认远端没有有效 PAT 后，才可将阶段人工恢复为 `account-initialized` 并再次运行 `configure-api`。初始化结果未知时不要重跑 CLI、清空或复用数据卷；先人工核实 SQLite 数据和账号状态。

部署脚本与host OCI导入器的PowerShell策略测试、synthetic镜像导入测试、六个脚本AST检查均已通过。`deployment-policy.test.ps1`在隔离TEMP验证受保护目录/文件DACL、原子替换及`platforms.json`合并后DACL字段保留；`import-image.test.ps1`也通过。ACL修复的独立spec/quality、PowerShell回归和全仓check已通过；真实Windows ACL/WinAPI probe为旧流程RED、新流程GREEN。空项目首屏404修复spec/quality已通过，最新83项D2回归、完整check/build通过，REST 22/22独立复跑两次。project 1旧运行与30项prepared tasks保留为历史状态。第四次真实运行project 2、tasks 1/2、API annotation 1项写入与readback通过，repeat sync、新adapter实例恢复没有新增写入，reference label不变；停服期间faux chat和new session断言通过，服务恢复running/healthy。主TEMP验收脚本缺少`getCounts` helper而exit 1，末尾adapter复读跳过、main aggregate counts未知。后续独立只读/auth-refresh tail exit0，所有HTTP 200、writes/blocked/non-auth mutation attempts为0，恢复数据/绑定匹配；GUI仍待验。ACL helper只操作DACL，不保证`File.Replace`对任意owner/SACL元数据逐位保留。loopback只限制宿主访问入口；Docker默认bridge下容器仍可能发起出站连接。
