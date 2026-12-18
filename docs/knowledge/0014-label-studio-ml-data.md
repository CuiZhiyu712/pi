# 0014：Label Studio 数据流前的本地 ML 数据集

记录日期：2026-12-02；状态更新：2026-12-03。**本地数据集模块已实现并独立验收**：8/8定向测试、包TypeScript检查及独立规格/质量审查通过。D2同步后端和UI/HTTP也已实现，见[0015](0015-label-studio-sync-backend.md)和[0016](0016-ml-workbench-http.md)。最新空项目task分页修复通过spec/quality review；83项D2定向测试（integration 32、client 21、REST 22、HTTP 8）、完整`npm run check`和personal-web build均通过，REST测试另独立复跑两次均22/22。Label Studio固定镜像、真实服务、账号/PAT与API身份已验。第四次真实合成运行创建project 2及tasks 1/2，annotation写入并读回1项；重复sync和新adapter实例恢复均未增加写入，reference labels保持不变。服务停机期间faux chat与new session断言通过，随后服务恢复healthy。主TEMP验收脚本因缺失`getCounts` helper以exit 1结束，aggregate status/blocked counts未最终持久化；此为临时验收脚本问题，不否定已记录的API断言，也不将整套D2标完成。独立只读/auth-refresh tail随后exit 0且HTTP全200，无远端写入/blocked/non-auth mutation；读回数据与绑定一致，但不替代主run的未知计数。GUI待验，D2完成日期：—。前置：0009 Web工作台与TypeScript、0012开源来源与fork、CSV/JSON、SHA-256和Node文件系统。

## 问题与核心概念

如果用户以CSV导入一批带标签文本，再把相同样本改成JSON导入，仅按文件字节取数据集ID会得到两份数据；若把名字放进ID，改名也会复制同一内容。本地模块将CSV/JSON校验和归一化成共同的样本结构，再按归一化的 `classes` 与 `samples` 计算内容ID；相同数据复用第一次保存的manifest。

**数据模型**：`MlSample` 必须有唯一非空 `sample_id` 和非空 `text`，`label`、`split` 可选。split仅允许 `train`、`validation`、`test`；未分配的样本计入manifest的 `unassigned`。`MlDataset` 由 `manifest` 与 `samples` 组成；manifest含schema版本、内容ID、名称、来源格式/字节数/SHA-256、创建时间、样本数量、类别和split计数。

**数据集ID与源文件摘要是两回事**：数据集 `id` 是 SHA-256(`JSON.stringify({ schemaVersion, classes, samples })`)；它不包含名称、CSV/JSON格式或原始文件摘要。`manifest.source.sha256` 与 `bytes` 则记录第一次导入的原始文本（按UTF-8编码）的SHA-256和字节数。因而CSV与JSON归一化为同样的样本及类别时可复用同一个manifest；复用后会保留首次导入的名称、来源格式、原始字节数和源摘要。样本顺序与类别顺序属于ID输入，顺序变化会改变ID。

**边界限制**：`DatasetStore.create()` 接收已经解码成JavaScript字符串的 `content`。代码拒绝孤立UTF-16 surrogate，并按UTF-8计算字符串长度；它不能据此检测浏览器读取的原始File是否包含非法UTF-8字节，因为损坏字节可能在进入此函数前已被替换。当前文件入口在 `packages/personal-web/src/ml-client.ts` 对 `File.arrayBuffer()` 使用fatal UTF-8 decoder；这项UI边界由[0016](0016-ml-workbench-http.md)记录。读取本地保存的JSON文件时，`read()` 也使用 `TextDecoder("utf-8", { fatal: true })`。

## 输入规则与数据流

1. 调用 `DatasetStore.create(input)` 后，`normalizeInput()` 在服务信任边界校验对象字段；只接受 `name`、`format`、`content`、可选 `classes`，格式为 `csv` 或 `json`。名称先trim，最长200个Unicode scalar。
2. 输入文本最多1 MiB；归一化样本最多2,000条。JSON必须是样本数组。CSV解析支持BOM、引号转义、逗号及多行文本；CSV列仅允许 `sample_id`、`text`、`label`、`split`，前两列必需。未知列/字段、重复列头或ID、无效split都会拒绝。
3. 样本ID与label会trim，text原样保留但不得全为空白。可选类别由标签首次出现顺序推导，或由调用者显式给出；最多100类、每类最长100个Unicode scalar、不能重复，且必须包含所有样本label。类别数为0可用于未标注样本。
4. `contentId()` 用schema版本、类别与归一化样本计算ID。manifest另记录首次原始来源摘要、输入格式、字节数、创建时间和split计数。
5. `DatasetStore.create()` 先检查同一store实例的 `pending` map，再由 `createOnce()` 尝试读取现有ID。新数据写入同目录的随机临时文件，使用独占创建与受限权限，再以hard link原子占用最终ID文件名；若另一个store先占用该ID，则读取并复用已落盘的首份manifest。操作结束清理临时文件。
6. `list()` 忽略不匹配内容ID命名规则的文件（包括临时文件），逐一读取并按创建时间排序。`read()` 拒绝路径外ID、非普通文件和超8 MiB的manifest；校验schema、字段、样本、类别、split统计及重算后的内容ID。损坏记录返回不泄露文件内容/路径的通用500错误。

`MlDataError`将输入校验错误映射到400、未知数据集/非法ID映射到404、输入大小或样本数量超限映射到413、存储或损坏记录映射到500。

## 设计取舍

- **内容去重优先于导入记录去重**：name、源格式、源字节不影响数据身份；同内容CSV/JSON共享首份manifest。若后续需要保留每次导入记录，应新增导入事件/来源记录，不应把这些元数据悄悄塞进内容ID。
- **本地、有限规模、与远端适配分层**：`DatasetStore`只存profile中的小型文本数据集、不访问远端；用户通过单独的ML工作台显式预览和确认同步。同步与标注快照由[0015](0015-label-studio-sync-backend.md)记录，界面由[0016](0016-ml-workbench-http.md)记录。
- **原子首写与只读验证**：先读后写、`pending` map与同目录hard link覆盖同进程并发、跨store实例竞争。首次成功链接的manifest成为该内容ID的记录；后续同内容导入不改写其名称/来源信息。
- **输入验证与存储验证分开**：外部输入只接受窄schema，错误不回显用户内容；读取磁盘数据还会按存储schema复验并重算内容ID，避免静默使用被改写的数据。
- **UTF-8语义要看数据边界**：JavaScript字符串的scalar检查不能倒推原始上传字节是否合法；当前浏览器File入口已在字节解码阶段使用fatal UTF-8 decoder，磁盘JSON reader也有fatal解码。
- CSV使用`csv-parse` 7.0.3，精确版本固定；MIT许可证，没有安装lifecycle脚本，安装使用 `--ignore-scripts`。锁文件保留与本变更无关的既有metadata。

## 真实源码路径与关键符号

- `packages/personal-web/src/ml/types.ts`：`MlSample`、`MlDatasetSource`、`MlDatasetManifest`、`MlDataset` 定义传输/存储结构；`MlDataError`携带安全HTTP状态码。
- `packages/personal-web/src/ml/datasets.ts`：`DatasetStore.create/list/read()` 是本地数据集入口；`normalizeInput()`、`parseCsv()`、`parseJson()` 校验并归一化输入；`contentId()`区分内容身份与原始来源摘要；`createOnce()`实现首写原子持久化；`isStoredDataset()`和相关验证器负责读取时复验。
- `packages/personal-web/test/ml-datasets.test.ts`：8项定向测试覆盖CSV/JSON归一化、split/class规则、跨格式及重启去重、错误边界、字节和行数限制、并发首写、损坏文件与路径拒绝。
- 依赖使用`csv-parse/sync`，版本7.0.3精确固定；CSV解析不运行安装lifecycle脚本，安装使用 `--ignore-scripts`。REST适配和UI代码现已实现并通过独立复审，但这不代表Label Studio服务或真实API已验收。

## 已执行验证与当前限制

- 本地数据集定向测试8/8、personal-web包TypeScript检查和该模块独立规格/质量审查通过。
- 最新D2定向测试83/83（integration 32、client 21、REST 22、HTTP 8）、全仓`npm run check`与personal-web build均通过；空project404适配spec/quality均通过，REST 22项独立复跑两次。Biome和旧75项结果不替代本轮，但本轮最终检查已有记录。
- Label Studio官方镜像已通过host OCI导入，真实服务已配置并健康；whoami user/org均为1，legacy token已关闭，PAT和账号/state/PAT DACL已核验。旧project 1首次tasks页404后没有task/annotation写入，TEMP保留30项prepared tasks且无`tasks.claim`。第四次独立运行project 2、tasks 1/2和API annotation 1项写入并远端读回通过；repeat sync和新adapter实例恢复无新增写入，reference labels保持。停Label Studio期间faux chat和新session断言通过，finally恢复running/healthy。主TEMP脚本缺少`getCounts`导致exit 1、末尾复读跳过，mapping/blocked聚合计数未知；只在TEMP修复，未重跑全scenario。独立只读/auth-refresh tail exit0，HTTP全200、remote writes/blocked/non-auth mutations均0，读回project/tasks/annotation和绑定信息匹配；该tail不能补写主run aggregate。GUI仍待验。

## 常见失败模式

- 把原始文件SHA当作数据集ID，导致格式转换后重复；或把数据集名称并入ID，改名就复制数据。
- 误以为source摘要能从已归一化的样本重算。跨格式去重后manifest保留首个输入的源格式和source hash。
- 把CSV空白split与JSON显式空split混为一谈：CSV空白split按未分配处理，JSON空split无效。
- 显式提供类别却漏掉某个样本label；数据会被拒绝，避免manifest类别表与样本标签不一致。
- 把scalar验证误报成原始File字节校验。当前浏览器入口会fatal解码原始File字节，但DatasetStore.create()收到的仍是JS字符串，不能再次核验原始byte stream。
- 把硬链接的原子首写误认为跨设备通用锁；临时文件与最终文件必须在同一目录/文件系统中。操作系统文件系统不支持硬链接时，存储会报通用错误，不会静默覆盖已有ID。
- 因本地数据层测试或服务健康就宣称数据已同步。project 1首次空project的tasks GET 404确实没有写task/annotation；但后续project 2运行已通过真实task与annotation写入/读回、重复sync及新adapter恢复核验。仍需分别报告人工GUI和TEMP汇总尾部状态，不能将API annotation说成GUI标注，也不能把主TEMP脚本exit 1抹掉。

## 可学习点与可选练习

追踪样本归一化、内容地址、源文件摘要和首份manifest之间的区别；理解“先读、临时文件写入、原子链接、冲突后读回”怎样处理并发与重启；比较字符串合法性检查与原始字节解码。

可选练习：导入内容等价的CSV和JSON，比较数据集ID与首次manifest的source字段；仅修改名称后观察ID不变；修改一个sample字段或类别顺序后观察ID改变；构造一个损坏manifest，确认读失败不包含样本内容。练习不是后续工程推进条件。
