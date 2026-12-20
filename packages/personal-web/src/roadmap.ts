// Roadmap displayed by the workbench; keep aligned with docs/ROADMAP.md.
import type { RoadmapStage } from "./shared.ts";

export const roadmap: RoadmapStage[] = [
	{
		id: "M1",
		title: "个人启动与配置",
		status: "complete",
		description: "自己的入口、品牌 TUI 与独立 profile。",
		acceptance: ["干净安装与构建", "启动器回归测试", "Windows TUI 启动与退出"],
	},
	{
		id: "W1",
		title: "Web 工作台与轨迹",
		status: "complete",
		description: "已通过隔离浏览器验收，覆盖模型选择、流式消息、工具轨迹和跨页恢复。",
		acceptance: ["真实 Pi 数据接入", "新建与恢复会话", "发送与取消", "搜索、历史、详情与跟随"],
	},
	{
		id: "M2",
		title: "会话与恢复可靠性",
		status: "in_progress",
		description: "已验证进程重启、分支派生、压缩与取消后继续对话。断电恢复尚未验证。",
		acceptance: ["faux provider 成功/失败/取消", "重启与压缩后回放一致", "连续取消后可继续发送"],
	},
	{
		id: "D",
		title: "数据中台：Agent 与机器学习独立模块",
		status: "in_progress",
		description: "已用本机模拟服务验证 Opik 导出、任务集发布、Label Studio 两步导入与标注回读。",
		acceptance: ["来源、版本与会话关联", "两模块独立启停", "脱敏与平台故障隔离"],
	},
	{
		id: "E",
		title: "评测中台：Agent 与机器学习独立模块",
		status: "in_progress",
		description: "已验证本地分类评测，并用模拟服务验证 Opik 实验恢复及 MLflow 发布、断连核对和目标变更。",
		acceptance: ["固定数据与配置可重跑", "业务失败与基础设施错误区分", "真实模型调用须显式启动"],
	},
	{
		id: "P",
		title: "项目配置",
		status: "complete",
		description: "按工作目录保存默认模型、编码约定和检查命令。新会话采用项目默认值，保存不会运行命令。",
		acceptance: ["项目间配置隔离", "凭证不入仓库", "保存命令不等于执行授权"],
	},
	{
		id: "M3",
		title: "工具执行与审批",
		status: "complete",
		description: "默认只读，按轮开启申请。写入和本机命令需逐项批准，拒绝、过期或取消后不能复用审批。",
		acceptance: ["workspace 路径与链接边界", "写入和命令审批", "超时、中断和错误验证"],
	},
	{
		id: "W2",
		title: "diff 与交付报告",
		status: "complete",
		description: "查看本轮文件差异、工具调用、检查结果和未完成项。单独运行项目检查后仍可查看上一次文件变更。",
		acceptance: [
			"工作区内文件预览",
			"真实 Git diff 与工具调用关联",
			"真实检查结果与失败依据",
			"报告标明未运行检查和未完成项",
		],
	},
	{
		id: "M4/M5",
		title: "轨迹深化与 TUI 查看器",
		status: "complete",
		description: "交付报告按分支分页查看运行、审批和用量来源。终端使用 /trace [页码] 查看当前分支记录。",
		acceptance: ["已有时间和 usage 来源可追溯", "旧会话和分支正确降级", "翻页与跟随状态保持"],
	},
	{
		id: "W3",
		title: "技能与 MCP 接入",
		status: "complete",
		description:
			"在设置中逐项启用本机 Markdown 技能、CommonJS 工具扩展与 stdio MCP 服务。外部工具逐次审批，重启后停用。",
		acceptance: ["资源来源和信任提示", "权限一致覆盖", "生命周期清理"],
	},
	{
		id: "M6",
		title: "首版交付与回归",
		status: "complete",
		description: "提供本地启动诊断、数据备份和校验恢复，附隔离安装、升级回退和浏览器回归步骤。",
		acceptance: ["完整用户流程", "回归任务与结果记录", "知识卡和安装文档完整"],
	},
	{
		id: "4",
		title: "阶段 4 · 智能体创建与数据调用",
		status: "complete",
		description: "从工单模板创建智能体，绑定数据版本和授权字段，试跑草稿或已发布版本，支持回退。",
		acceptance: ["保存智能体版本", "按授权读取指定数据", "试跑记录可追溯"],
	},
	{
		id: "5",
		title: "阶段 5 · 智能体版本评测",
		status: "complete",
		description: "对已发布版本批量评分，比较相同数据和规则下的逐行结果，复核失败样本后保存回归集。",
		acceptance: ["固定任务与输入", "逐项比较结果", "失败样本加入回归集"],
	},
	{
		id: "6",
		title: "阶段 6 · 可复用任务链",
		status: "complete",
		description: "串联已发布的智能体，在确认点恢复，保存并评测最终输出。可选关联 DeerFlow Java 运行编号。",
		acceptance: ["检查步骤输入输出", "中断后按步骤恢复", "整链评测与追溯"],
	},
];
