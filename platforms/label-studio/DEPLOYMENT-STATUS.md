# Label Studio D2 部署状态

日期：2026-12-03

状态：D2尚未整体关闭。默认镜像站曾返回403；显式官方Registry qualified pull运行超过20分钟后受控中断，原因未知。Host OCI `import` exit 0，镜像已加载；独立只读检查确认linux/amd64与锁定RepoDigest。首次`init-account`报告旧ACL路径缺少`SeSecurityPrivilege`，精确调用栈未保存；只读检查确认匹配锁的`credentials-prepared` state，保留state/bootstrap ID续跑成功。`init-account`、`start-local`、`configure-api`均exit 0，phase为`configured`。服务健康、whoami user/org=1/1、legacy token关闭、PAT与平台配置已验；account/state/PAT DACL为受保护的当前用户与`SYSTEM`两个FullControl allow ACE。Opik frontend HTTP 200，既有URL与`retain: true`保留。project 1旧运行在task首屏遇404，TEMP 30项prepared tasks与无`tasks.claim`均保留。空project404处理已通过spec/quality；最新83项D2定向测试、全仓check与personal-web build通过，REST22/22独立复跑两次。第四次真实运行在另一profile创建project 2、tasks 1/2、API annotation 1项并通过readback；repeat sync和新adapter实例恢复未增加写入，reference label未被覆盖。Label Studio停机期间faux chat与新session断言通过，finally恢复running/healthy。主TEMP汇总脚本缺少`getCounts` helper导致scenarioFailure、跳过末尾adapter复读，之后第二次ReferenceError令主run exit 1；mapping/blocked counts未持久化，值未知。仅修复TEMP helper并通过单文件Node检查，未重跑完整scenario。独立只读/auth-refresh尾部已exit0，GUI仍待验；不提权、不弱化ACL、不重置state。

## 当前实现与导入进度

- `platforms/label-studio/import-image.ps1` 已实现独立 host OCI 路径：下载前校验固定 crane release 归档 SHA-256，保留其 Apache-2.0 LICENSE；以锁定的官方 `repository@linux/amd64 child digest` 生成带来源 annotation 的 OCI layout；逐一核对 manifest、config、layer 的摘要和大小、layout 引用与 linux/amd64 平台；随后打包给 Docker `load`，最后仍要求精确锁定引用具有原始 RepoDigest。OCI layout/tar 是导入封装，不改变原始镜像身份；若 `docker load` 后 daemon 没保留精确仓库和 child RepoDigest，检查失败，不回退到默认 registry alias、tag 或 image ID，也不会启动容器。
- 锁定工具为 Google `go-containerregistry` crane `v0.22.1` Windows x86_64 release；归档地址、SHA-256 `0e073ea8192c3b8442ec8aaf44d53c1050a09084669fae3a6ceb0f2026cf8b21` 与 Apache-2.0 来源记录在 `platforms/label-studio/upstream.lock.json`。固定 release 的 `crane pull` 参数参考 [v0.22.1 pull.go](https://github.com/google/go-containerregistry/blob/v0.22.1/cmd/crane/cmd/pull.go)。
- `deployment-policy.test.ps1` 与 `import-image.test.ps1` 均 exit 0；六个PowerShell脚本AST检查exit 0。ACL修复的独立规格/质量审查与Windows ACL/WinAPI RED/GREEN probe均通过。最新D2定向测试83/83、完整`npm run check`及personal-web build通过；空project404处理spec/quality审查关闭，REST22/22另独立复跑两次。更早Node 24文件173/173为历史结果，compiled TEMP HTTP smoke不代表真实数据闭环。
- 凭证边界：crane 的 `DefaultKeychain.ResolveContext` 对 `HOME/.docker/config.json` 使用 `Stat` 检查文件存在性；实际读取调用 `config.Load(os.Getenv("DOCKER_CONFIG"))`，显式目录由本次运行创建，且 `config.json` 仅有空 `auths`。Docker CLI `config.Load(configDir)` 读取同一个显式目录下的 `config.json`；固定 CLI 还使用锁定 named pipe 和未创建的 `--config` 路径，不回退读取用户 Docker home。crane 子进程环境显式设置 `DOCKER_CONFIG` 并重建 proxy 变量；没有记录或展示秘密值。[go-containerregistry v0.22.1 keychain.go](https://github.com/google/go-containerregistry/blob/v0.22.1/pkg/authn/keychain.go)、[Docker CLI v29.7.2 config.go](https://github.com/docker/cli/blob/v29.7.2/cli/config/config.go)。
- **真实 host `import` 已成功完成。** 命令 exit 0 并输出 `Imported and verified registry-1.docker.io/heartexlabs/label-studio:1.23.2@sha256:844f82c5b08de3f77a57c66f480e0036d3c76c6eff53699e8d47686613faa922.` crane 官方归档下载、SHA-256 与版本校验，OCI blob/layout 校验、Docker `load` 和加载后锁定的 RepoDigest/平台策略均通过。最终统计为 23 blobs、379,021,475 bytes；其中 21 层共 379,005,648 bytes，归档 tar 为 379,043,328 bytes。独立只读 image inspect 随后再次确认 `linux/amd64` 与该官方 child RepoDigest。此前 `imagePresent=false` 检查发生在成功导入之前。
- Browser TrustedRPC 复查返回 `Trusted RPC service is not configured: browser`；GUI交互仍未验收，不用被用户停止的 Computer Use，也不把 API 合成标注称为人工 GUI 验收。
- 首次 `init-account` 调用 exit 1，报告旧 ACL 路径的 `Set-Acl` 缺少 `SeSecurityPrivilege`；当时没有保存精确 `ScriptStackTrace`，不能断定失败调用点，也不能据此推断 state 未写入。首次失败后、续跑前的只读 metadata 快照确认 `bootstrap-state.json` schemaVersion 为 1、phase 为 `credentials-prepared`；project、volume、bootstrap ID 格式、service URL 与 profile 文件路径严格匹配支持的 deployment lock。该历史快照时间为 `2026-12-02T18:32:28.4065555Z`。续跑后 phase 已变为 `configured`；account.json 与 pat.txt 存在，bootstrap.env 已移除。没有读取或输出秘密值、bootstrap ID 和用户 profile 路径。
- 旧私有文件替换流程可能先将新秘密写入临时文件，再替换仍带较宽 DACL 的现有目标，造成目标路径新内容短暂对宽权限用户可读。当前 `Write-LabelStudioPrivateText` 先收紧已有目标 DACL，再以已受保护的临时文件原子替换，最后重新应用目标私有 DACL。受保护 DACL 文件/目录旧 `Set-Acl` privilege failure 和旧 `File.Replace(..., $null)` 空 backup path 均曾在隔离 TEMP 得到 RED。新的真实 Windows ACL/WinAPI probe 验证旧替换流程 RED、新流程 GREEN；PowerShell 两测试、六个 AST 检查和全量 `npm run check` 再次通过。`platforms.json` 仍只复制/检查 DACL 的 ACE 字段。ACL helper 不触碰 owner/SACL；不保证 `File.Replace` 对任意 owner/SACL 元数据逐位保留。
- DACL与替换修复的独立规格和质量审查均已通过。服务、账号/PAT身份、legacy token关闭与平台配置已验；不得删除或重置已续跑state/bootstrap ID，不提权、不放宽ACL。TEMP验收脚本bug修复已通过review；真实联调仍未整体完成。
- 此前project 1的空首屏404是单独历史运行：`task_number=0`，未发送task/annotation POST，TEMP 30项prepared tasks及无`tasks.claim`保留。第四次真实运行UUID `366bcf1608804bc28d82c18a30696877`、dataset `fe5bf25fd4ce14592ba727af422cd95f310e7397335b05d3c563ef239123beab`、operation `8fc8e4d9013e532452c83a377397ea8ca9c55012902c7daf5724fce1ef9cd9b9`在独立profile创建project 2、tasks 1/2、API annotation 1项。远端readback、repeat sync和新adapter实例恢复均通过且未增加写入；annotated/unlabeled由0/2变成1/1，reference labels保持。停Label Studio期间faux chat和new session断言通过，finally恢复`running/healthy`。主TEMP scenario脚本因缺少`getCounts` helper，在try内ReferenceError触发scenarioFailure并跳过adapter复读；try外汇总再次ReferenceError并令run exit 1，mapping/blocked aggregate counts未保存、值未知。此为TEMP脚本bug，已只在TEMP内修复且单文件Node检查通过，没有重新执行写入全流程，也没有创建第五个project。独立只读/auth-refresh尾部已完成并exit0；GUI未验。没有第二份native Pi空session JSONL落盘证据：Pi懒写空会话，当次仅核对一个已有header与新session sidecar idle。D2完成日期仍留空。

## 已执行检查

- PowerShell 7.6.9 / .NET 10.0.14 可用。指定 Docker Desktop Linux engine 返回 Docker Desktop、linux、x86_64。
- 初始只读检查时 Label Studio 同名容器、数据卷和固定镜像均不存在，宿主机 8081 端口空闲。固定镜像随后通过 host import 加载。首次 `init-account` 失败后的历史 metadata 快照显示 volume 与 container 当时仍不存在；其后已按原 state 成功创建并启动。
- 首次调用之前的只读检查未发现 Label Studio profile 文件。首次调用后、续跑前的历史 metadata 快照确认 `bootstrap-state.json` phase 为 `credentials-prepared`；文件 Created/Modified 时间均为 `2026-12-02T18:32:28.4065555Z`，其 schema、project/volume/bootstrap ID 格式、URL 和路径字段严格匹配部署 lock。该快照时 account.json、bootstrap.env、pat.txt 尚不存在。续跑后当前 phase 已为 `configured`，上述文件状态已变化；用户 platforms.json 原有 Opik 项保留。
- Opik 前端在 127.0.0.1:5173 健康运行；Opik 后端、ClickHouse、MySQL、MinIO、Opik Redis、ZooKeeper 也处于健康状态。Opik 的一次性初始化容器已退出。
- 4317 端口空闲；没有依据假设用户 Pi 服务仍在运行。Redis 原状态：Opik 内部 Redis 健康；独立 redis 容器运行并发布 6379；zyagent-redis 已退出约四周。没有停止或重启这些服务。
- 主机内存约 15.4 GiB，总空闲约 2.2 GiB。Docker engine 内存为 8,009,216,000 字节。只读 stats 样本中 Opik 后端约 913 MiB、ClickHouse 约 1.0–1.08 GiB、MySQL 约 464 MiB，其他选中容器占用较低。
- 固定磁盘空闲空间：C: 31.4 GiB，D: 13.2 GiB。没有在默认 Docker WSL 目录或已知 Docker Desktop 设置位置找到 VHDX 主机盘路径，因此具体数据盘位置未核实。
- 六个 PowerShell 脚本 AST 检查、`deployment-policy.test.ps1` 与 `import-image.test.ps1` 均通过，退出码 0。部署策略回归只操作隔离 TEMP 文件/目录，不调用 Docker、Label Studio API 或仓库外用户 profile；host image import 的真实结果另列于上方。

## 镜像拉取历史与官方直连尝试

第一次执行独立的 label-studio.ps1 pull，退出码 1。部署包装器会抑制 Docker 错误输出，因此未能从该次调用确定原因。

按协调要求执行了一次原始 Docker pull 诊断：仍使用唯一且不存在的 TEMP --config 路径、指定 Docker Desktop Linux named pipe、固定 linux/amd64 和上游锁定 digest。该次退出码 1，Docker 返回：

> GET https://docker.1panel.live/v2/heartexlabs/label-studio/blobs/sha256:… 返回 403 Forbidden

诊断程序已对 URL 查询字符串和认证字段做脱敏。它没有通过用户全局 Docker 配置读取凭证，也没有创建 --config 目录。该次后续只读检查得到 `lockedImage=absent`；当时 Label Studio 容器和卷仍不存在。拉取期间可能留下 Docker 下载缓存，但没有删除或清理 Docker 数据。

随后将镜像引用固定为官方 Registry 主机名 `registry-1.docker.io/heartexlabs/label-studio:1.23.2@sha256:844f82c5b08de3f77a57c66f480e0036d3c76c6eff53699e8d47686613faa922`，并独立验证其 tag index、amd64 manifest 与 config digest/platform 均与锁一致。单独执行 `pwsh -NoLogo -NoProfile -File platforms/label-studio/label-studio.ps1 -Action pull`，退出码 1；脚本的 Docker 包装器抑制了 daemon 错误输出，只能确认 `docker pull` 失败，无法从这次输出判断 HTTP/网络原因。此次调用没有触发成功路径上的镜像 inspect。没有再次拉取，也没有查看或清理可能产生的下载缓存。

在 pull 失败可观察性修复并通过策略复核后，按同一独立入口再次执行一次官方 qualified pull。调用超过 20 分钟仍未返回，包装器当时没有可见进度输出；这不代表确认无下载进度。按父任务要求向该次 session 发送 Ctrl+C，session 随后退出码 1。记录为“受控中断／原因未知”，不是已确认的网络超时；没有重试。中断前唯一一次只读 qualified image inspect 显示 `imagePresent=false`、exit 1，无完整镜像、RepoDigest 或平台证据。可能存在部分 Docker 下载缓存，未检查、删除或清理。

停止 pull 后进行一次只读官方 Registry v2 metadata 检查，时间为 `2026-12-03 00:25:34 +08:00`：匿名 token 与 manifest 请求返回 HTTP 200，endpoint hosts 为 `auth.docker.io` 和 `registry-1.docker.io`；响应内容的 SHA-256 与锁定 manifest digest 相符。manifest 有 21 个 layer descriptor，声明的压缩总字节数为 379,005,648；没有请求任何 layer。此结果证明本机当时可以读取官方 metadata，但不能解释 Docker daemon pull 未返回的原因。

## 剩余验收与已知限制

首次 `init-account` 报告旧 profile ACL 路径缺少 `SeSecurityPrivilege`，但没有保存精确 `ScriptStackTrace`，因此不能断定异常调用点或据此推断没有 state 写入。首次失败后只读确认的历史 state 为与锁匹配的 `credentials-prepared`；保留该 state/bootstrap ID 后，`init-account` exit 0 并进入 `account-initialized`，卷 ownership 匹配；`start-local` exit 0，容器 running/healthy，锁定镜像、卷和 ownership policy 检查通过，loopback health 为 `UP`；`configure-api` exit 0 并进入 `configured`。whoami user/org ID 均为 1，legacy token 关闭回读为 false，bootstrap token 与 bootstrap.env 已删除，PAT 存在。account/state/PAT DACL 均受保护且只含当前用户与 `SYSTEM` 的 FullControl allow ACE。`platforms.json` 已配置 Label Studio，Opik URL `127.0.0.1:5173` 与 `retain: true` 保留；Opik frontend HTTP 200。未记录秘密值、bootstrap ID 或用户 profile 路径。

历史第二次运行（project 1）operation `44cc06f9d4465bdb6d32aec3025f3d5fbf993e28abc8fa4641920baca0bfe3d6`、dataset `3962cbc95b9f429aa10bf079c7139c89c0ba1b847ae88b7f1b13d635e813dc36`；run UUID `cca8291d0f45445a9627a72bc914707f`。project POST一次返回201/projectId=1；GET project返回200，确认task_number=0、owner-target user/org 1/1；tasks第一页GET返回404。未发送task import或annotation POST；TEMP保留30项prepared tasks、无`tasks.claim`。该历史运行本身未执行任务/annotation往返或停服隔离；后续空project404窄处理已通过spec/quality、22项REST测试独立复跑两次及83项D2/full check/build，第四次project 2的数据往返和停服隔离已验，详见下文。当前仍待真实GUI、容器重建、主机重启和断电恢复。Browser TrustedRPC返回`Trusted RPC service is not configured: browser`；未使用被用户停止的Computer Use，也未以API合成标注代替GUI验收。未提权、未弱化ACL、未删除或重置state/bootstrap ID。PowerShell官方`FileSystemSecurity.cs`的SetSecurityDescriptor路径及Microsoft `NullString.Value`说明见上方。ACL helper只操作DACL，不保证`File.Replace`对任意owner/SACL元数据逐位保留。此前按Docker官方Windows WSL2 daemon日志路径 `%LOCALAPPDATA%\Docker\log\vm\init.log` 只筛选近20分钟匹配Label Studio repository或固定digest的错误，没有找到匹配项；没有读取其他Desktop文件、容器日志或用户配置。默认镜像站403与官方qualified daemon pull受控中断是历史诊断，后者原因未知；它们不改变当前host OCI import和服务启动验收结果。

## 第四次真实API运行与独立只读尾验（2026-12-03）

- 运行 UUID `366bcf1608804bc28d82c18a30696877`、dataset `fe5bf25fd4ce14592ba727af422cd95f310e7397335b05d3c563ef239123beab`、operation `8fc8e4d9013e532452c83a377397ea8ca9c55012902c7daf5724fce1ef9cd9b9`在第四个隔离profile创建project 2、tasks 1/2、API annotation 1项。远端读回通过，repeat sync和新`MlIntegration`实例恢复均未增加POST；annotation从0 annotated/2 unlabeled更新到1/1，原reference positive/negative保持。
- Label Studio停机期间faux chat和新session断言通过；finally重新启动后protected status为running/healthy。仅观察到一个native JSONL，含faux user/assistant文本，header `01a23a70-597d-72b1-9238-cb54d9ac2c7e`。新空session `01a23a70-90f5-72b1-9238-cb564c27310f`在不同ID的recovery sidecar中为idle；Pi懒写空session，因此不声称第二个native JSONL已持久化。
- 主TEMP验收脚本因缺少`getCounts`在try内ReferenceError并记录scenarioFailure、跳过末尾adapter复读；try外第二次汇总调用亦ReferenceError，主run exit 1。main-run mapping/blocked汇总未持久化，值未知。PowerShell `noUndeclaredVariables`对旧脚本两处报告RED（754/825），添加helper后GREEN；检查仅针对TEMP配置文件，Node检查结果1 file/0 errors。没有重跑主写入流程，也没有新建第五个project。
- 单独的只读/auth-refresh tail经独立review和guard stub selftest通过后，固定第四profile执行一次、exit 0。它只GET和刷新认证，所有HTTP 200；请求计数为refresh 4、health 3、identity 3、project 6、task 3、annotation 6；remote business writes、blocked requests、non-auth mutation attempts均0。fresh/repeat `MlIntegration`都读回project 2、tasks 1/2、annotation 1、exact payload/marker/owner/identity，annotation version `9cec676b9c4f818f116b3dbdb852eae4bc158af0f39581de3cd5f27a5fb813d5`复用。这些tail的零计数不替代main run未知aggregate。
- 空project404适配spec/quality通过；83项D2定向测试、全仓check与build通过，REST22/22独立运行两次均通过。API数据/恢复/停服隔离子范围已验；同一容器stop/start后独立GET恢复读回也通过。容器重建、主机重启、断电恢复及浏览器GUI/人工标注仍待验；D2整体完成日期保持—。GUI未验不是因为API合成标注未通过；两种验收分别记录。

## 临时诊断文件

早先三个 TEMP PowerShell 文件的精确清理动作曾被自动审查拒绝，原因文本为 “blocked by policy”；没有重试删除，也没有换用其他清理方式。TEMP 目录现还包含部署策略回归使用的 `label-studio-acl-policy-*` 隔离目录与合成文件，用于复现旧 ACL/File.Replace 失败并验证修复；它们只含非秘密测试内容。此前只读日志摘要、镜像 inspect 摘要和 Registry metadata 检查也没有保存账号、PAT、Docker Hub bearer token 或 URL 查询字段。所有 TEMP 文件和目录均保留。
