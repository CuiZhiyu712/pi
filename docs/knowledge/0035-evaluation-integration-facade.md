# 0035：E1 source-only integration facade 与安全 DTO

记录日期：2026-12-07。**状态：完成（source-only facade；产品HTTP/UI、真实E1平台流程与完整E1未完成）**。本片将已验收的E1本地stores、controller、publication service和comparison reader组合为一个可供未来宿主调用的typed API，并定义不泄漏原始数据或lease路径的浏览器DTO。

后续接入（2026-12-07）：[0036](0036-evaluation-http-host.md)已将本facade通过固定faux runner接入`server.ts`的main、E1 HTTP路由及启动失败/close清理；[0037](0037-evaluation-browser-panel.md)完成独立浏览器controller/mount；[0038](0038-evaluation-workbench-ui.md)随后完成共享导航/dialog/CSS挂载、build和隔离Chrome合成fixture验收，包括颜色收口后的独立SPEC/QUALITY。facade四文件SHA未因此改变。本卡“未来宿主/HTTP/UI”的叙述保留本片初验时点；真实产品服务未被本次启停，真实平台/模型及完整E1仍未完成。

前置知识：[0018 固定snapshot](0018-opik-evaluation-snapshot.md)、[0019 本地run与恢复](0019-isolated-pi-faux-runner.md)、[0024 preparation](0024-experiment-preparation.md)、[0026 controller生命周期](0026-evaluation-controller-lifecycle.md)、[0028 controller finalization](0028-controller-finalization-hooks.md)、[0029 comparison projection](0029-evaluation-comparison-projection.md)、[0031 comparison reader](0031-evaluation-comparison-read-service.md)、[0033 请求身份](0033-evaluation-run-request-identity.md)、[0034 发布确认](0034-evaluation-publication-consent.md)。实现计划：[E1 integration facade](../superpowers/plans/2026-12-06-evaluation-integration-facade.md)。

## 解决的问题

已有E1模块分别能固定snapshot、持久化run、执行样本、发布远端结果和读取comparison；但宿主缺少一个稳定的组合入口，也缺少能安全交给浏览器的数据类型。直接回传完整snapshot、内部run inspection或Error会把rawdata、lease路径或错误详情带到外层；在路由里零散创建controller还会让配置、运行、取消和关闭的竞态规则各自漂移。

一个已复现的具体竞态发生在启动后立即取消：controller已把run登记为本进程的active owner，`EvaluationRunStore.acquireLease()`写出真实lease文件后暂停，尚未返回给controller把lease句柄写入活动slot。此时普通`get()`从另一个观察视角暂时读到`recovery_required`。旧facade据此抢先返回409，但core controller已经知道这是本实例owner，应当取消并等待收敛。修复后，facade先保留明确missing的404，其余取消所有权判断交给controller；未知lease和非owner仍由core typed错误及facade映射拒绝。

另一条关闭竞态是controller启动入口返回run handle后，completion可能立即reject。如果等到HTTP响应后才安装拒绝handler，Node可能先报告unhandled rejection；若settle只等待controller而不drain已接受的catalog或comparison读取，关闭也可能在这些操作完成前返回。

## 核心概念与数据流

### 固定配置与runner依赖注入

`EvaluationIntegration.create(agentDir, runner)`只读取一次Opik config；读取失败进入`unavailable`状态，不阻止本地对象构造。状态只有`configured`、`disabled`、`unavailable`，它是配置状态，不是远端health检查。runner是必需的factory依赖；未来生产宿主仅注入`createPiSdkEvaluationRunner()`的固定本机faux runner，不提供真实provider选项。测试同时使用直接faux runner和真实Pi SDK加本机faux provider，不涉及真实模型费用。

facade持有一组固定的snapshot、run和task-set stores、preparer/publisher/finalizer、comparison reader及一个`LocalRunController`。无有效远端配置时，本地task-set创建和run历史读取仍可用；要求远端的catalog、preflight、publication、start/resume/finalize/compare返回安全503，不回退为local执行。`cancel`仍能停止这个controller中的活动run。

### 请求身份与启动规则

`start({ snapshotId, clientRequestId })`使用0033持久身份规则。相同ID与同一snapshot会找回同一条run；同ID绑定不同snapshot会拒绝并保留赢家。facade只对`ready + pending`显式调用controller start；已有completed、failed、cancelled或interrupted事实直接返回，不自动resume/finalize；带未知lease的记录不会被自动接管。

catalog、versions、preflight和其他有限异步入口通过统一登记加入in-flight集合。closing标志同步设置；初始化或预检await之后会再次检查closing，并在检查与同步调用launch之间不插入await，避免close开始后启动新run。publication和comparison使用宿主AbortSignal；controller管理其run signal。

三个dataset公共wrapper尚不接收caller signal，沿原60秒/80请求预算读取；settle等待这些已接受操作完成，不能声称立即中止catalog/versions/preflight。publication与comparison的signal取消和这些有限读的drain是不同机制。

### summary与detail的白名单

| 投影 | 数据 | 不含内容 |
| --- | --- | --- |
| `EvaluationRunSummary` | run/snapshot身份、target、数据集与版本身份、runner/evaluator、时间、run状态、七类item计数、accuracy | item数组、output/rawdata、lease路径、Error、Promise、凭据 |
| `EvaluationRunDetail` | summary以及按snapshot顺序排列的每个sample ID、validation和local item state/output | 原始snapshot数据、lease路径、凭据和原始Error |
| `EvaluationSnapshotView` | 固定snapshot身份、dataset/version元数据、item总数与每项validation | 输入的rawdata和未经投影的record |

`accuracy`只在scored item上计算；没有scored样本时为`null`，真实0保持为0。task failure和infrastructure failure不进入分母。summary/detail均由明确列出的字段构造，不对底层record或snapshot整体spread。`countItems()`穷尽当前七个tag；default把state赋给`never`，以后新增union状态会先触发编译错误，运行时不可达分支也会显式抛错。

### owner取消的acquisition窗口

cancel路径的实际时序如下：

```text
controller登记active owner
  → acquireLease创建真实lease文件
  → faux gate暂停，acquireLease尚未返回，slot.lease尚未设置
  → facade.cancel调用controller.cancel
  → controller按active owner识别本实例并等待初始化/取消收敛
  → gate释放；取消持久化，runner不启动，lease清理
```

普通读取可能在这段窗口显示`recovery_required`，但它只是非owner观察视角，不能覆盖core controller已持有的owner事实。正式回归以prototype wrapper调用真实`acquireLease()`，只在原方法取得真实lease后暂停返回。旧facade确实提前settle，回归先RED；修复后cancel保持pending直到gate释放。未知lease和非owner仍由既有controller状态判定拒绝，不自动删lease或接管。

### completion观察与关闭drain

每个start/resume/finalize取得handle后立即给completion挂成功与拒绝两个observer，并把归一为`void`的观察promise登记。拒绝observer消费异常但不伪造成功状态、不写永久错误缓存；durable record和lease继续表达恢复事实。

`settle()`同步切换closing、abort宿主有限操作signal、调用controller settle，再循环等待所有已接受的有限operation和completion observer收敛。controller settle拒绝时仍先drain，最后才向调用方传播。close开始后拒绝新入口；重复settle安全。

### 错误边界

controller使用`EvaluationRunBusyError`与`EvaluationRunNotActiveError`区分明确busy和cancel非active状态；facade将其转换成带status的`EvaluationIntegrationError`。值域错误为400、明确缺失为404、已知状态/绑定冲突或busy为409、disabled/unavailable/closing为503。没有按普通Error.message猜状态，也不把lease绝对路径塞进DTO。普通文件系统或远端错误仍作为未知失败传播；未来HTTP route负责把它映射为不含原始`Error.message`的通用500，不能靠`safeError`消除路径。

## 设计取舍与边界

- 用单一source facade固定组件组合和配置快照，未来HTTP层可按同一合同调用；本片不改共享server、client或页面。
- 让runner由factory注入可以在测试中使用Pi faux，但不增加生产dev/test模式或模型配置UI。
- 区分configuration status与health，避免一次本地读取暗中发网络探测。
- 将请求身份固定在既有run记录中，复用0033原子binding语义，不新增mapping sidecar或第二运行锁。
- cancel不凭磁盘快照判断当前进程的所有权，交由controller已有active slot；未知lease保护保持不变。
- completion observer只负责消费并记录生命周期，不将拒绝翻译成伪造run state。关闭必须等待accepted operations，而不能以超时race脱离仍在运行的副作用。
- 本模块只交付source composition和DTO合同；HTTP route、实际browser消费、服务启动和真实平台调用属于后续片。

## 真实源码路径与关键符号

- [api-types.ts](../../packages/personal-web/src/evaluation/api-types.ts)：`EvaluationConfigurationStatus`、`EvaluationItemCounts`、`EvaluationSnapshotView`、`EvaluationRunSummary`、`EvaluationRunDetail`、`EvaluationStartRequest`及publication/comparison DTO引用。
- [integration.ts](../../packages/personal-web/src/evaluation/integration.ts)：`EvaluationIntegration`、`EvaluationIntegrationError`、`create()`、`status()`、`catalog()`、`versions()`、`preflight()`、task-set和publication入口、`start()`、`get()`、`list()`、`cancel()`、`resume()`、`finalize()`、`compare()`、`settle()`；内部有`countItems()`、投影、operation登记、completion观察和drain逻辑。
- [run-controller.ts](../../packages/personal-web/src/evaluation/run-controller.ts)：`LocalRunController.initialize()/launch()/get()/cancel()`、`EvaluationRunBusyError`、`EvaluationRunNotActiveError`、导出的既有`assertSnapshotBinding()`。绑定比较本身未改；controller的run gate/lease/deadline调度未因facade取消修复而重构。
- [run-store.ts](../../packages/personal-web/src/evaluation/run-store.ts)：`EvaluationRunStore.acquireLease()`及lease持久化、读取行为。取消回归包裹真实原方法以制造确定窗口。
- [comparison-service.ts](../../packages/personal-web/src/evaluation/comparison-service.ts)：被facade委托的comparison读取服务。
- [evaluation-integration.test.ts](../../packages/personal-web/test/evaluation-integration.test.ts)：14个facade定向case，使用自有mkdtemp、真实本地stores/controller、runner faux和loopback faux endpoint；覆盖配置、safe DTO、启动身份、cancel竞态、close/drain、completion reject及publication/comparison委托。
- [evaluation-run-requests.test.ts](../../packages/personal-web/test/evaluation-run-requests.test.ts)：0033旧请求身份回归10项，保护创建/读取、绑定和未知lease行为。

## 验证记录与证据来源

以下是实现与审查留下的记录；不是本知识卡编写时重跑的验证。

- 取消acquisition窗口在旧facade上有正式RED证据：新回归用真实store完成lease文件创建后暂停返回，旧facade在gate释放前错误settle（断言观察到`true !== false`）。移除`recovery_required`抢先拒绝后，owner cancel等待gate、run终结为cancelled、runner未执行、lease清理；未知lease/非owner仍拒绝。随后独立SOURCE SPEC通过。
- 作者最终定向命令：`node --test --test-timeout=30000 packages/personal-web/test/evaluation-integration.test.ts` 为14/14；`node --test --test-timeout=30000 packages/personal-web/test/evaluation-run-requests.test.ts` 为10/10。作者最终完整`npm run check` session `99709`，exit 0；Biome 2,895 files、35s、No fixes，后续依赖/imports/entry/install-lock/TypeScript/examples/browser smoke步骤通过。
- root在最终穷尽性guard之前曾跑24/24和完整check session `35840`，exit 0；Biome安全格式化newtest一个文件后，root重跑受影响的14项。该check不是最终`integration.ts` SHA状态的root验证。之后`countItems`加了`never`穷尽guard，作者唯一完整check窗口是session `99709`；独立QUALITY确认唯一P2关闭。
- 失败修复历史：check session `30444` exit 1，两个runner stub因`noCommaOperator` warning阻断；改成block body后，session `89261` exit 1，TypeScript发现catalog read仍为`unknown`；用`ReturnType<EvaluationIntegration['catalog']> | undefined`标注真实返回类型后通过。未把这些历史失败写成当前失败。
- 完整plan经过独立PLAN SPEC；源代码经过独立SOURCE SPEC与QUALITY最终PASS。最终文件哈希如下。`run-controller.ts` 的SHA是本片最终状态，不是0033旧卡中的历史冻结值。

| 文件 | SHA-256 |
| --- | --- |
| `packages/personal-web/src/evaluation/api-types.ts` | `91A198DAE0D524F2ACAF9324E93F7C1E095FD79CD64D58A284CC9640B9932350` |
| `packages/personal-web/src/evaluation/integration.ts` | `A6F58529C72E6E78C688AE7C3DAF90B57E45FDDD2893A874CA27A4EC6CEAB169` |
| `packages/personal-web/src/evaluation/run-controller.ts` | `69E964F05E05FB5704F0FA1F54074F26BBA84D47EBC9EEAD9E3A718159E04843` |
| `packages/personal-web/test/evaluation-integration.test.ts` | `EB8F399F9EB57FE048F25E093D7057F5F70A8DAC19C8C0BF94319C1362D4BD2F` |

本片没有改依赖或schema，没有读取真实profile/key/env，没有访问真实Opik、Label Studio或付费provider，没有build/new dist，没有启动产品server，也未验证浏览器UI、主机断电、进程崩溃或真实模型行为。

## 常见失败模式

- 把`recovery_required`当成cancel的所有权结论：这只是一次读取视角，active owner仍应由controller判断。
- 通过删掉lease或忽略recovery状态“修好”取消：这会破坏未知owner保护。应保留core对unknown/non-owner的拒绝，只移除facade抢先误判。
- `createForRequest()`后自动start/resume：请求重试只负责持久身份找回；只有`ready + pending`进入显式start。
- DTO整体spread底层run/snapshot：会将rawdata、内部路径或以后新增字段意外暴露。显式白名单字段并按tag投影。
- 用Error文本映射400/409：普通磁盘错误可能含路径，消息文案也不是稳定类型。只映射typed错误；未来HTTP对未知基础设施错误用通用500。
- 只观察completion成功分支或在await响应后挂handler：立即reject会变成unhandled rejection。
- settle只等待controller，或只等一次快照式Promise集合：accepted有限读取仍可能未收敛。closing同步打开后，循环drain所有已登记操作与completion。
- 将faux loopback和定向check描述成真实Opik、浏览器或断电验证；本片没有覆盖这些边界。

## 可学习点与可选练习

可沿`EvaluationIntegration.start()` → `createForRequest()` → `LocalRunController.launch()/initialize()` → `EvaluationRunStore.acquireLease()`跟踪一次启动，再对照cancel初始化窗口中“owner表”和“磁盘lease视角”的短暂差异。随后读`observeStarted()`与`settle()/drain()`，区分任务completion、已接受查询和宿主关闭。

可选练习（未执行、不是工程验收条件）：

1. 画出acquireLease写文件前、写文件后await暂停、controller登记slot.lease后三个时点的owner/磁盘观察矩阵。
2. 给summary/detail各列一份允许字段清单，解释为什么rawdata和leasePath不能靠“页面目前不显示”来保护。
3. 为catalog read、立即reject的completion和close写一个Promise时序图，标出inFlight何时增加、删除和再次drain。
4. 假设`EvaluationRunItemState`新增tag，说明`countItems()`的`never` guard如何把遗漏从运行时静默错误变为编译期失败。

这些练习不要求先完成HTTP/UI或模型调用，也不是日课。
