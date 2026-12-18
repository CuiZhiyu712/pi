# MLflow Tracking 客户端后续边界

日期：2026-12-07。最新状态：本研究已形成冻结合同和独立source客户端，最终SOURCE SPEC→QUALITY、作者23项及完整check33000通过，见[0040](../knowledge/0040-mlflow-tracking-client.md)。没有真实部署、业务请求或完整E2验收。下文保留研究时的候选范围与未冻结表述，当前确切API以上述知识卡及[正式合同](../superpowers/specs/2026-12-07-mlflow-tracking-client-design.md)为准；单页客户端不代表持久claim/恢复或全量分页已实现。

固定版本仍为v3.18.0 / `ba41106d110b67096384da12b6b85473457598db`，不跟随latest。已有完整来源、许可与远端写入研究见[2026-12-03契约](2026-12-03-mlflow-evaluation-contract.md)。本轮没有checkout、安装、创建fork、镜像或真实业务写入。

## 下一片建议范围（尚未冻结API）

候选独占文件：`packages/personal-web/src/ml/evaluation/mlflow-tracking-client.ts`与专属faux HTTP测试。它只负责受限传输和wire校验，持久claim、身份关联及恢复编排属于后续独立模块，不在机械客户端里藏自动重试。

候选Tracking表面为：按名字查/创建/读取experiment，创建/读取run，逐页SearchRuns，LogBatch，逐页GetMetricHistory，UpdateRun。CreateRun由服务端给run ID；丢响应后由编排按稳定eval tag搜索核对，不能再次盲建。LogBatch与恢复所需的history读取应一起设计；GetRun的最新metric值不足以证明历史没有重复。这些请求/响应定义来自固定[service.proto](https://github.com/mlflow/mlflow/blob/ba41106d110b67096384da12b6b85473457598db/mlflow/protos/service.proto)。

LogInputs与工件上传/下载/list仍是批准的完整E2后续内容，另定窄合同；registry、删除、训练和GPU不进入本片。不能只完成Tracking客户端就宣称完整E2已接通。

## 协议易错点

- experiment查找和创建不构成原子get-or-create。重复名字返回平台typed错误；客户端不按服务端message猜状态，也不因暂时查不到就无限重建。
- SearchRuns使用POST执行只读查询，不能按HTTP方法一概当成mutation。CreateRun和LogBatch等写入timeout/断连保持结果未知，客户端不自动重放。FileStore与SQL store的部分写入/metric history差异以原研究固定来源为准。
- 不假定标准ProtoJSON把所有int64写成字符串。固定版本[proto_json_utils.py](https://github.com/mlflow/mlflow/blob/ba41106d110b67096384da12b6b85473457598db/mlflow/utils/proto_json_utils.py)启用数字printer；选定run/metric时间与step须在本地wire边界验证有限安全整数，不得默许任意精度丢失。Sol本轮已只读复核该printer及proto的CreateRun/LogBatch字段。

## 正式合同必须决定的内容

服务端base URL与凭据边界、transport注入签名、单请求timeout/abort、流式响应字节限额、SearchRuns/history每页与总页数、token循环判定、未知字段投影、错误JSON/非JSON处理与安全错误DTO。达到上限应明确未完成，不得把截断结果当“没有匹配”。具体值仍待Sol正式设计，研究中的候选小页不是当前运行配置。

faux HTTP测试需验证确切method/path/query/body、蛇形wire字段与数值边界、404/重复名字错误、CreateRun未知结果不重放、分页零/一/多匹配与循环/上限、LogBatch部分结果和无自动重试、history读取、UpdateRun丢响应、非JSON/超限/timeout/abort。恢复策略属于后续编排测试，客户端测试不能冒称durable claim已实现。

先完成0039本地组件双审及知识交接，再形成此客户端正式合同和独立发包。真实MLflow服务、固定镜像digest、真实写入/读回与平台端到端继续保持未验。
