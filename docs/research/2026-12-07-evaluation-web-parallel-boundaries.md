# E1 Web交付的并行边界

日期：2026-12-07。Sol根据已批准Slice4、现有server及D1/D2面板模式整理；这是后续实施计划的输入，不是已存在接口。facade已完成初始化取消修复、never穷尽性修复及check/SOURCE SPEC/QUALITY，知识交接正在进行；交接后按正式计划冻结HTTP/UI实施包，本记录中的路由候选不提前称可调用。

## 可以并行的两包

| 包 | 唯一写入范围 | 职责 | 不共改的文件 |
| --- | --- | --- | --- |
| A：同源HTTP与宿主生命周期 | `packages/personal-web/src/evaluation-http.ts`、`src/server.ts`、`test/evaluation-http.test.ts` | 严格query/body、委托facade、安全错误、main创建与启动失败/close清理 | 不写client/index/styles或facade核心 |
| B：浏览器controller与面板 | `packages/personal-web/src/evaluation-client.ts`、`test/evaluation-client.test.ts` | 独立状态、显式dataset/version/preflight/start、发布确认、历史/比较、安全DOM、轮询生命周期 | 不写server/facade/client.ts/index/styles |
| C：两包验收后的串行挂接 | `src/client.ts`、`public/index.html`、`public/styles.css`及必要针对性验证 | 挂载入口、DSH布局/响应式与交互、浏览器fixture、build | 仅一位Luna max作者写共享页面 |

以上路径均属于packages/personal-web；表中简写相对此包。A/B不能在HTTP/DTO合同未冻结时各自发明字段；C不能在面板还不能运行时只加可点击占位。Sol统一发包、check窗口与整合，各包原作者修各自问题；不让Biome全局write与其他writer并发。

## 拟冻结的路由表

路径统一以`/api/evaluations`为前缀。以下为待实施合同候选，正式计划审查前不创建源码或称可调用。

| 方法与后缀 | 唯一输入 | facade方法 |
| --- | --- | --- |
| GET `/status` | 无query | status |
| GET `/catalog` | 无query | catalog |
| GET `/versions` | query datasetId | versions |
| POST `/preflight` | datasetId、versionId | preflight |
| POST `/task-sets` | 原手工taskset schema | createTaskSet |
| POST `/task-sets/preview` | taskSetId | previewPublication |
| POST `/task-sets/publish` | taskSetId、consentId | publishTaskSet |
| POST `/task-sets/reconcile` | taskSetId | reconcilePublication |
| GET `/runs` | 无query | list |
| GET `/runs/{id}` | 路径runId、无query | get |
| POST `/runs` | snapshotId、clientRequestId | start |
| POST `/runs/{id}/cancel` | 路径runId、空JSON对象 | cancel |
| POST `/runs/{id}/resume` | 路径runId、空JSON对象 | resume |
| POST `/runs/{id}/finalize` | 路径runId、空JSON对象 | finalize |
| GET `/compare` | kind=single及runId；或kind=pair及leftRunId/rightRunId | compare |

重复query、额外query/body键、畸形ID、浏览器提供URL/凭证/provider/tool参数都应在委托前拒绝。POST只有task-sets可读8MiB，其余64KiB；沿现有server严格UTF-8、JSON对象及Content-Type边界，不以任意对象cast冒充schema验证。

## 已核实的宿主约束

`server.ts`当前在所有业务路由前检查loopback Host、Origin、Sec-Fetch-Site及解码路径；新E1分派应在这些检查后，保留原聊天/D1/D2行为。原代码按pathname分派会丢query，因此E1需显式取得并严格解析query，不能只加path switch。

原server.close及main启动失败catch会等待platform、ML和聊天资源；E1必须进入两个清理路径。main只创建固定Pi SDK faux runner；不提供真实provider入口、不读取用户评测凭证或复用聊天session。配置错误由facade隔离，不影响聊天。

`safeError()`只脱敏密钥，不能保证清除磁盘路径。E1未知基础设施异常应返回通用500及固定消息；已知typed状态/校验错误可返回安全消息，不向页面传Error或leasePath。不得为E1接入而无关修改所有旧API错误策略。

## 面板与验证约束

浏览器使用独立controller，不依赖聊天SSE/snapshot或聊天busy；保留D1/D2 transport的局部fetch调用方式，避免浏览器Illegal invocation。服务状态configured只表示已读配置，远端失败由实际catalog/操作反映，不能画成健康检查已通过。

选择固定dataset/version后显式preflight，禁止自动latest。启动重试保持同一clientRequestId和snapshotId，不能因响应丢失换ID；新run、取消、resume和finalize为不同按钮。关闭面板只停止自己的轮询，不暗中取消服务器任务。页面显示faux执行链基线而非LLM能力得分，缺少usage不能造零。

发布前渲染server返回的确切taskset与target/project，确认只发送taskSetId/consentId；更改草稿、目标或选择应使旧确认失效。比较仅相同snapshot/version分组，明确本地分数与远端association_only/not_asserted。内容通过textContent呈现；不构造未经核实的Opik experiment深链接，可先显示已确认的平台入口与真实实验ID，精确深链接需固定来源核实后再实现。

A先验证真实loopback HTTP的边界、纯faux/自有临时配置与关闭等待；B先验证请求序列、迟到响应、稳定重试身份、手工expected、状态禁用、轮询释放及DOM安全。C再检查实际浏览器fixture的布局/交互和构建。真实Pi/Opik/Label Studio浏览器端到端、真实模型、断电恢复继续单列未验；不得重放已有平台写入或把合成fixture当真实平台完成。

## 下一正式计划需冻结的实现细节

- A的HTTP port可用Pick<EvaluationIntegration,公开路由方法与settle>声明，生产接真实facade，边界测试可用类型完整的faux port记录委托；另用真实disabled facade验证聊天隔离和关闭。不要为HTTP测试重写整套Opik业务测试，也不要通过any或对象cast绕过private字段。Host/Origin、UTF-8、body上限在真实startServer fixture中验证，不能只测纯函数就称HTTP验收。
- E1错误边界独立：handler捕获自己的typed schema/route/facade错误，unknown统一500固定消息。server在E1分支中对Content-Type/body/closing产生的已知ServiceError返回安全状态，其他unknown不走旧全局Error.message回传。旧聊天/D1/D2错误策略保持其既有责任。
- Browser mount沿已有mountMlPanel模式。共享页面C只需添加导航入口、dialog与panel根容器，具体DOM由独立evaluation-client构造，所有内容用textContent；B应先提供其容器ID与mount签名，C不猜字段或重复实现controller。
- 新run在POST前生成clientRequestId，并先把最小的schemaVersion/snapshotId/clientRequestId记录写入当前tab的sessionStorage；不保存input/gold/凭证。请求响应丢失保留该身份，提供显式同ID查询/重试；“新运行”才生成新ID。恢复保存值须按浏览器存储信任边界校验，不将损坏内容直接cast；实际存储失败应在启动前明确报错，不静默丢失恢复保证。该持久方式尚未写入源码，须进入正式计划及验证。
- taskset表单应区分“未填写expected”与“用户有意提供空字符串”，不把默认空框或Agent输出自动当gold。可以显式允许空答案操作；保存只提交用户确认的字段。编辑后清除旧preview/consent，再显式请求新预览，避免浏览器自己计算或假造服务端确认hash。
- 局部fetch调用避免receiver问题；transport在controller构造时注入，与D1/D2一致。JSON响应与sessionStorage是unknown信任边界，关键tag/ID/字段通过验证后才进入state；不能在已typed state每次render再做typeof/shape防御。
- 轮询采用每次await完成后再安排下一次setTimeout，避免重叠；关闭/切换generation使迟到响应失效并释放定时器/读取请求。关闭面板不发cancel，未知POST结果继续保留原启动身份，不能以浏览器AbortError推断服务器任务已停。
- run summary.kind是controller读取视角，ready不是远端健康或永远无lease；recovery_required禁止前端自动删除/接管。取消仅按当前已接受run提供独立请求，不因record.state猜测已被取消。completed resume与finalize按钮保持不同语义。
