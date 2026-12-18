# Label Studio 1.23.2 部署与本地账号初始化契约

日期：2026-12-02（Asia/Shanghai）

状态：固定源码和镜像已核实；独立PowerShell部署与bootstrap脚本已实现，并通过AST和合成策略测试。本文件原始部署状态为2026-12-02研究快照；当时未拉镜像或启动服务。2026-12-03实际运行更新见文末增补，覆盖本文中的旧“尚未执行”状态描述。

## 固定版本与镜像

| 项 | 值 |
|---|---|
| 官方仓库 | `HumanSignal/label-studio` |
| 固定发布 / commit | `1.23.2` / `df96d79183156e556d91825d15fa7721f1145e1a` |
| 用户 fork checkout | `D:\Python_Projects\Agent-platforms\label-studio` |
| Docker 拉取仓库 / tag | `registry-1.docker.io/heartexlabs/label-studio:1.23.2` |
| canonical upstream namespace | `heartexlabs/label-studio` |
| OCI 多架构 index digest | `sha256:afcc516a22775a39d0d66f4c2ddc95d01be3e3d3862b21fcf4f9de34b4ad4e12` |
| `linux/amd64` manifest digest | `sha256:844f82c5b08de3f77a57c66f480e0036d3c76c6eff53699e8d47686613faa922` |
| `linux/arm64` manifest digest | `sha256:3f48c5c333cd873ac5a80dd8669f35b64cacb61bc86a7c5b499d7f9308c8cad3` |

Label Studio 官方安装文档使用 `heartexlabs/label-studio`，并说明挂载目录需允许容器 UID 1001 写入。[官方安装文档](https://labelstud.io/guide/install) [Docker Hub 官方镜像标签页](https://hub.docker.com/r/heartexlabs/label-studio/tags)

2026-12-02 对 Docker Registry v2 的只读请求 `GET /v2/heartexlabs/label-studio/manifests/1.23.2` 返回 HTTP 200 和上表 OCI index。index 中 `linux/amd64` 子 manifest 是上表 digest；再按该 digest 请求 manifest 得到同一 digest 和 HTTP 200。index 同时列出 arm64 与 provenance/attestation manifests。部署时建议明确设 `platform: linux/amd64` 并固定 amd64 digest；需要跨架构部署时固定 index digest，让 Docker 按平台选择子 manifest。digest 由公开 registry 元数据核验，没有运行 `docker pull`。

部署锁把 Docker 拉取引用写成 `registry-1.docker.io/heartexlabs/label-studio:1.23.2@<amd64 digest>`，显式指定官方 Registry 端点。Moby daemon 对 `docker.io` / `index.docker.io` 的 mirror 解析与显式 `registry-1.docker.io` 的直连路径不同；这避免因 daemon 配置的第三方镜像站 blob 403 而改变默认源解析。本模块不修改 Docker daemon 的 mirror/proxy 配置、不 retag 或重建镜像，官方 tag、manifest、config 与 image digest 均保持已核验值。依据：[Docker Desktop Enterprise allow list](https://docs.docker.com/desktop/enterprise/allow-list/)、[Docker Registry API](https://docs.docker.com/reference/api/registry/latest/)、[Moby registry config](https://github.com/moby/moby/blob/master/daemon/pkg/registry/config.go) 与 [Moby registry service](https://github.com/moby/moby/blob/master/daemon/pkg/registry/service_v2.go)。实际 Docker daemon pull 仍待独立验证。

## 固定源码中的运行行为

- [Dockerfile](https://github.com/HumanSignal/label-studio/blob/df96d79183156e556d91825d15fa7721f1145e1a/Dockerfile) 设 `USER 1001`、`EXPOSE 8080`、`LABEL_STUDIO_BASE_DATA_DIR=/label-studio/data`、`HOME=/label-studio`，入口为 `deploy/docker-entrypoint.sh`，默认命令为 `label-studio`。构建阶段为 `/label-studio/data` 设置 owner `1001:0`。
- [生产设置](https://github.com/HumanSignal/label-studio/blob/df96d79183156e556d91825d15fa7721f1145e1a/label_studio/core/settings/label_studio.py) 默认使用 SQLite。数据库文件默认在数据目录下的 `label_studio.sqlite3`；上传媒体和导出也在 `/label-studio/data` 子目录。社区版设置 `REDIS_ENABLED=False`，本部署不需要连接现有 Redis。
- [入口脚本](https://github.com/HumanSignal/label-studio/blob/df96d79183156e556d91825d15fa7721f1145e1a/deploy/docker-entrypoint.sh) 在普通 `label-studio` 命令下运行 app-docker 初始化钩子后执行 CLI。上游 Compose 的 `label-studio-uwsgi` 模式才会经过 `app/` 下的迁移和初始化钩子；其 Compose 文件还会额外启动 Nginx 和 PostgreSQL，不适合作为只需本地 SQLite 的最小服务定义。
- 上游 Compose 将 `./mydata` 挂载到 `/label-studio/data`，但镜像按 UID 1001 运行。Windows 上更适合用独立 Docker named volume，避免 NTFS bind mount 的 UID/写权限差异；若改用宿主机目录，需在容器启动前验证 UID 1001 可写。
- 固定 Dockerfile 没有 `HEALTHCHECK`，上游 Compose 也没有 healthcheck。路由 `GET /health/` 返回 `{"status":"UP"}`，但它只检查 Django 视图可响应，不检查数据库。启动后还应使用已认证的 `GET /api/current-user/whoami` 确认账号、数据库和 API 鉴权。

## 最终受限本地服务

实现使用显式 Docker CLI 管理单容器，不提供 Compose 文件。这样可以在每个动作前核验 Docker Desktop Linux endpoint、镜像 digest、项目标签、bootstrap ID 与命名卷归属；也避免 Compose 从 `.env` 和调用方环境变量读取未审查配置，并省去第二份服务定义。部署仍将宿主机 loopback `8081` 转发到容器 `8080`，不占用 Opik `5173` 或 Pi `4317`，不启动或连接 Redis，也不需要上游 Compose 的 PostgreSQL/Nginx。`LABEL_STUDIO_DISABLE_SIGNUP_WITHOUT_LINK=true` 会关闭无邀请链接的自助注册；它不关闭登录或 API 鉴权。`curl` 已由固定 Dockerfile 安装。健康检查仍是 liveness 检查，账号验证应另行使用 authenticated `whoami`。

## 本地账号与 PAT bootstrap 可行性

### 账号可以由固定 CLI 原生初始化

[CLI 参数](https://github.com/HumanSignal/label-studio/blob/df96d79183156e556d91825d15fa7721f1145e1a/label_studio/core/argparser.py)支持 `init -q`、`--username`、`--password`、`--user-token` 和 `--enable-legacy-api-token`。`server._create_user` 从 `LABEL_STUDIO_USERNAME`、`LABEL_STUDIO_PASSWORD`、`LABEL_STUDIO_USER_TOKEN` 读取环境变量；`get_env()` 也支持 `HEARTEX_` 和无前缀名称。密码和 token 不应放在进程参数中。

在全新独立数据卷上，用账号环境变量执行一次 `label-studio init -q --enable-legacy-api-token`，会创建本地用户、设为 staff/superuser、创建并加入初始组织、运行数据库迁移。`init -q` 没收到 username 时会直接不创建用户；因此需显式提供随机生成的本地 email/密码。命令代码不会打印输入的密码或 token。CLI 的 `--enable-legacy-api-token` 只应为下节的一次 PAT 初始化临时开启。

示意命令（未执行；`<profile-secret-file>` 应放在 Git 仓库外并限制为当前 Windows 用户可读）：

```powershell
docker run --rm --platform linux/amd64 `
  --mount "source=personal-agent-label-studio_data,target=/label-studio/data" `
  --env-file "<profile-secret-file>" `
  "registry-1.docker.io/heartexlabs/label-studio:1.23.2@sha256:844f82c5b08de3f77a57c66f480e0036d3c76c6eff53699e8d47686613faa922" `
  label-studio init -q --enable-legacy-api-token
```

环境文件至少临时含 `LABEL_STUDIO_USERNAME`、`LABEL_STUDIO_PASSWORD`、`LABEL_STUDIO_USER_TOKEN`。`USER_TOKEN` 应为本地生成的高熵随机值；源码只接受长度大于 5 的值。密码需满足源码 8–128 字符限制。`--rm` 让一次性容器结束后移除其环境配置；不要把 secret file 放在仓库、命令历史或日志里。数据卷必须是 Label Studio 独有的新卷；若卷已有数据或初始化结果不明，应先停下核对，不能更换环境密码后盲目重跑。

### PAT 可由固定认证 API 创建，无需伪造登录

固定源码包含原生 Personal Access Token API，不需要直接改数据库或模拟已登录用户：

1. 新组织的 `JWTSettings.api_tokens_enabled` 默认开启；社区版 feature flag 文件中 `fflag__feature_develop__prompts__dia_1829_jwt_token_auth` 为 on。CLI 的 `--enable-legacy-api-token` 会让首次创建的组织临时允许 legacy token。
2. 服务启动后，用刚才保存的临时 token 通过真实认证调用 `POST /api/token/`，header 为 `Authorization: Token <bootstrap-token>`。成功响应含一次性完整 refresh PAT。`LSAPITokenView` 在已有有效 token 时返回 409；列表接口刻意只返回截短 token，无法从列表恢复签名。因此创建响应必须由本地 bootstrap 流程直接写入 Git 外、仅当前用户可读的 profile secret store，不能写 stdout、日志或仓库文件。
3. 用 `POST /api/token/refresh/` 和 `{"refresh":"<PAT>"}` 换取短时 access JWT；后续 API 用 `Authorization: Bearer <access>`。固定路由源码含末尾 `/`。社区版源码给 API token 的 lifetime 设为 200 年，实质上长期有效；PAT 应按长期秘密保管。
4. 通过 Bearer access token 调用 `POST /api/jwt/settings`，保存 `{"api_tokens_enabled":true,"legacy_api_tokens_enabled":false}`，关闭临时 legacy token 认证。再用 Bearer token 请求 `/api/current-user/whoami` 验证身份。服务以 `WARNING` 及以上日志级别运行，避免固定源码 `UserResetTokenAPI` 的 debug 语句记录 token。

这些行为可从固定版本的 [CLI](https://github.com/HumanSignal/label-studio/blob/df96d79183156e556d91825d15fa7721f1145e1a/label_studio/server.py)、[JWT models](https://github.com/HumanSignal/label-studio/blob/df96d79183156e556d91825d15fa7721f1145e1a/label_studio/jwt_auth/models.py)、[JWT serializers](https://github.com/HumanSignal/label-studio/blob/df96d79183156e556d91825d15fa7721f1145e1a/label_studio/jwt_auth/serializers.py)、[JWT views](https://github.com/HumanSignal/label-studio/blob/df96d79183156e556d91825d15fa7721f1145e1a/label_studio/jwt_auth/views.py)、[JWT URLs](https://github.com/HumanSignal/label-studio/blob/df96d79183156e556d91825d15fa7721f1145e1a/label_studio/jwt_auth/urls.py) 和 [access token 文档](https://github.com/HumanSignal/label-studio/blob/df96d79183156e556d91825d15fa7721f1145e1a/docs/source/guide/access_tokens.md)核实。官方文档同样说明 PAT 是 refresh token，HTTP API 需先换成短时 access token。[在线官方 Access Tokens 指南](https://labelstud.io/guide/access_tokens)

这是基于固定源码的建议流程，PAT 端点、签名返回值、legacy 关闭后的 JWT 认证尚未在真实实例执行。若创建 PAT 后客户端丢失 POST 响应，不能重试创建并假定成功；现存 token 会阻止重复创建，需在 UI 撤销后再创建。

### 用户 GUI 使用方式

服务就绪后，用户访问 `http://localhost:8081`，以 bootstrap 保存的 email/密码登录。在右上角用户菜单打开 **Account & Settings → Personal Access Tokens**，可检查已有 token 并撤销。UI 列表仅提供截短值；完整 PAT 只在创建响应出现一次，遗失后应撤销并重新创建。账号和 PAT 应保存在仓库外、限制本机用户访问的 profile secret store；不要贴到聊天、终端输出或提交到 Git。

### D2 REST 客户端配置衔接

REST 适配器可配置 `labelStudio.url: "http://127.0.0.1:8081"`，并在 `tokenFile`（绝对路径）或 `tokenEnv` 中恰选一个 PAT 引用。两者指向完整 refresh PAT，只有服务端读取；适配器调用 `/api/token/refresh/` 换短时 access JWT 后，业务 API 才使用 Bearer access token。不要把 PAT 或 access token 返回给前端、写日志或放进 Agent 仓库。

## 独立部署脚本实现状态

- [部署入口](../../platforms/label-studio/label-studio.ps1)、[账号与 API bootstrap](../../platforms/label-studio/bootstrap.ps1)、[共享策略](../../platforms/label-studio/common.ps1) 与 [使用说明](../../platforms/label-studio/README.md) 实现了独立 `config/status/pull/start-local/stop` 和 `init-account/configure-api` 流程。Docker 固定使用未创建的唯一 TEMP `--config` 路径、指定 Linux named pipe、锁定官方 `registry-1.docker.io` image reference 与既有 digest；启动只接受本机已有镜像，不 pull、不 build，不读取 Compose 或 `.env`。实际 Docker daemon pull 未验证。
- profile 文件固定在 `$env:USERPROFILE\.personal-agent\agent\platforms\label-studio\{account.json,pat.txt,bootstrap-state.json,bootstrap.env}`。state 不含秘密；账号密码、bootstrap token 与 PAT 由当前用户和 `SYSTEM` ACL 保护。PAT 创建前先落盘阶段，结果未知时不会重复 POST；服务通过 Bearer settings 与 `whoami` 核验后才原子合并仓库外的 `platforms.json`，保留 Opik 项。
- 新卷名为 `personal-agent-label-studio_data`，并带项目、角色和随机 bootstrap-id 标签。无匹配 state 的现存卷或非空卷会拒绝初始化；服务容器核验固定镜像、loopback 端口、卷归属、bootstrap 秘密未进入容器环境、两个显式服务环境项、健康检查和资源上限。`stop` 只停止匹配容器且保留卷。
- `platforms/label-studio/test/deployment-policy.test.ps1` 的 PowerShell Parser AST 检查和合成策略测试已运行通过。测试不调用 Docker，不创建账号，不读取本机 profile。`LICENSE` / `NOTICE` 副本与固定源码 checkout 字节一致，并对应 lock 记录的 Git LF 规范哈希。
- 尚未执行 `docker pull`、容器创建/启停、volume/UID 行为、真实账号初始化、PAT 创建/refresh、关闭 legacy 后鉴权、真实 `platforms.json` 写入或 GUI 登录。后续真实部署前应独立审查脚本；本记录不表示 Label Studio 已启动、账号已创建或已登录。

## 来源与核验边界

- 固定 checkout、fork、许可和 commit 记录：[2026-12-02-label-studio-source.json](2026-12-02-label-studio-source.json)。读取时分支为 `codex/personal-integration`、HEAD 为固定 SHA、工作树干净；只扩展了 sparse checkout 读取路径，没有改上游源码或切换分支。
- D2 REST 行为和已读源码索引：[2026-12-02-label-studio-contract.md](2026-12-02-label-studio-contract.md)。
- 许可继续以固定 checkout 中的 `LICENSE` 和 `NOTICE` 为准。
- 已完成只读 Registry manifest 查询、源码读取和官方文档核对。没有运行 Docker、没有 pull/start/stop 容器、没有部署、没有访问用户 profile/key/本地 Docker 凭证、没有对真实 Label Studio API 登录，也没有创建账号或 token。
- **未实测**：Docker Desktop 上的 amd64 镜像启动、named volume 权限、`/health/` 容器探针、CLI 初始化、PAT 创建与 refresh、关闭 legacy 后的 Bearer 验证，以及 GUI 登录。后续实现应在独立新卷和本机 loopback 绑定下做这些验收，并确认 Opik、Pi 与 Redis 仍正常运行。

## 2026-12-03 服务配置与project 1空页运行（历史快照）

- host OCI导入成功，固定crane release archive hash/version、OCI所有blob、Docker load后RepoDigest与linux/amd64均通过。真实服务configured/healthy；init-account、start-local、configure-api成功，whoami user/org=1/1、legacy token关闭、PAT配置与`platforms.json`已验。
- 第二次新合成运行project POST返回201/projectId=1；只读project GET 200核对ID、`task_number=0`及owner-target user/org 1/1；tasks第一页GET返回404。没有发送task import或annotation POST。TEMP保留30项prepared tasks、无`tasks.claim`。
- 固定源码 `label_studio/projects/api.py::ProjectTaskListAPI.filter_queryset`（约728–785行）先解析project，再分页；空project首屏会因结果列表为空触发`Http404`。适配器窄处理已实现：project存在且计数为0时请求首屏，404后复读project仍存在且仍为0才映射为空数组；其他HTTP/auth错误、计数缺失/非零、project删除或响应ID不匹配仍失败，满页后的既有404处理不变。该项目当前处理通过22项REST测试两次独立复跑、独立spec/quality审查及最新83项D2回归、check/build。
- 在project 1这次历史快照时，后续project/task/annotation运行和stop隔离尚未执行。后来的project2真实API闭环及第四次停服隔离见下方增补；Browser TrustedRPC不可用，人工GUI仍未验，D2完成日期保持空值。

## 2026-12-03 第四次真实数据运行补充

- 空项目404处理已通过独立spec/quality；D2定向测试83项、full check和build通过，REST 22/22独立复跑两次通过。
- 新运行UUID `366bcf1608804bc28d82c18a30696877`、dataset `fe5bf25fd4ce14592ba727af422cd95f310e7397335b05d3c563ef239123beab`、operation `8fc8e4d9013e532452c83a377397ea8ca9c55012902c7daf5724fce1ef9cd9b9`在独立profile创建project 2、tasks 1/2和API annotation 1项。远端readback、repeat sync和新adapter实例恢复通过且没有增加写入；annotation结果为1 annotated / 1 unlabeled，reference labels保持。
- Label Studio停机时faux chat和新session断言通过；finally恢复后服务running/healthy。没有据此声称创建了第二份native Pi空session JSONL：Pi会懒写空会话；当次读取只确认一个已有JSONL header与新session recovery sidecar idle。
- 主TEMP验收脚本因为缺少`getCounts` helper在try内抛ReferenceError，记录scenarioFailure并跳过末尾adapter复读；try外再次调用同样错误，主run exit 1。mapping/blocked aggregate count未最终持久化，值未知。该脚本仅在TEMP修复并通过单文件Node undeclared-variable检查，未再次执行全场景。
- 独立只读/auth-refresh tail经独立review与guard stub selftest通过，固定第四profile执行一次exit0；所有HTTP 200，refresh4/health3/identity3/project6/task3/annotation6；business writes/blocked/non-auth mutation attempts全0。fresh/repeat adapter恢复project2/tasks1,2/annotation1及exact payload/marker/identity-owner匹配，并复用annotation version `9cec676b9c4f818f116b3dbdb852eae4bc158af0f39581de3cd5f27a5fb813d5`。这些tail零值不能替代主TEMP run未持久化的mapping/blocked聚合计数。只读尾部已完成；没有第五次全流程，没有新建project/task/annotation或重播operation。GUI仍待验，D2整体完成日期仍留空。恢复纪律见[项目检查点](../PROJECT-CHECKPOINT.md)。
