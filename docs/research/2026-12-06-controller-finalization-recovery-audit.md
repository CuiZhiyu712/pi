# Controller 终结恢复入口：只读审计

日期：2026-12-06，Asia/Shanghai。来源：`luna_max_finalization_hook_resume_audit`的完整只读报告，root整理；没有修改实现或运行测试。前置[0027](../knowledge/0027-experiment-finalization.md)已完成source-only验收，controller挂接尚未实现。

## 问题与具体轨迹

`executeOpik()`当前先保存本地最终aggregate，再释放lease。接入finalizer时，若本地completed已保存、终结intent尚未创建就崩溃，人工清理精确lease后仍不能收尾：`start(completed)`在取lease前直接返回，`resume(completed)`在取lease前后均拒绝。存在intent后，也必须先终结reconcile，避免重新prepare遇到远端终态并留下lease。

源码定位均相对仓库根：`packages/personal-web/src/evaluation/run-controller.ts:189`、`:195`、`:209`、`:551`；`experiment-finalization.ts:87`、`:204`。位置以本次审计冻结版本为准。

## 已确认的挂接规则

- lifecycle的Opik变体可增加必需`finalizer: Pick<EvaluationExperimentFinalizer, "finalize" | "reconcile">`，沿用preparer/publisher注入模式，local变体不需要该依赖。
- 先持有lease并重新readOwned，已有终结intent优先reconcile；只GET/本地marker，不再prepare/publish/runner，不重发PATCH。已有intent且主aggregate为remote_results_unresolved时不能改用finalize，它要求当前aggregate可映射为terminal。
- 无intent且本地terminal、无pending/running时，首次finalize仍受原deadline及有效signal约束。它仅用既有preparer/publisher.reconcile确认结果，然后才可能保存intent/claim/PATCH；不得把只读reconcile改成隐式首次写。
- cancelled/failed含pending保留现有resume，同一run只处理pending，不重跑旧item。过期有intent可GET，过期无intent不创建新intent/PATCH，不续deadline；已abort的slot不发起新PATCH。
- 空snapshot首次hook前取消可经`finalRunState([], "cancelled")`归约为completed，同时没有remote-run intent。终结返回preparation_unconfirmed后，应成功保存unresolved才正常释放；后续显式resume可走原prepare（空集零runner），仍受原deadline限制。不能伪造远端准备。
- finalizer或本地持久化失败时保lease、清process gate；只有必要aggregate成功落盘才置finalWriteCompleted。initialize终结恢复也需在可能失败前置preserveLeaseOnFailure。
- confirmed status为failed时，不从status猜错误码；用`finalRunState(items)`的首个infrastructure_failed.code重建，再与目标status核一致。`run-store.ts`的validRunSemantics要求相同归约；不一致即冲突并保lease。

## 入口选择（尚未实施）

审计建议允许Opik的显式start/resume对terminal run做仅终结恢复，并保留local guard；但它同时指出，改动completed的旧快速返回/拒绝行为是可见触发语义变化，不能悄悄改变为首次PATCH。

root补充一个供下一片设计审查的选择：保持原start/resume的completed guard，新增明确的controller终结恢复方法，复用同一gate/lease与既有finalizer；正常执行结束直接在原lease内调用终结步骤。新方法为intent前崩溃提供明确许可，已有intent仍只读恢复；它不要求新增产品按钮，也不在本片承诺HTTP/UI路由。该选择可以保留已验入口行为，不引入generation、放弃按钮、后台重试或过期写入。最终API及流程以之后的具体实施计划为准，本研究记录不授权代码变更。

## 必要验证建议

local completed start/resume原契约；正常Opik结束至多一次PATCH；completed已落盘但无intent的崩溃恢复；已有intent+remote running/404/目标终态的GET-only恢复；空snapshot未准备时零PATCH及后续显式恢复；pending取消继续原run；过期/abort零新写；failed.code精确还原；finalizer异常及aggregate写失败保lease并清gate。

后续顺序：root完成入口设计与计划审查，再由Luna max实现/定向验证/完整check及独立spec→quality，最后知识卡同步。当前没有产品接入、comparison或完整E1验收。
