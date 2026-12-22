/// <reference lib="dom" />
// Keep module help and the history pane independent of the active session.
import type { WorkspacePage } from "./workspace-navigation.ts";

const guides: Record<WorkspacePage, { name: string; steps: string[]; icon: string }> = {
	conversation: {
		name: "对话",
		icon: "M21 11a9 9 0 0 1-13 8L3 21l1-5a9 9 0 1 1 17-5Z M8 10h8 M8 14h5",
		steps: [
			"先核对工程目录和模型。输入任务后按 Enter 发送，Shift + Enter 换行。左上角可折叠历史会话。",
			"只读适合分析。逐项审批会依次展示写入、命令或外部工具请求。完全访问会让本轮已启用工具直接执行，可能影响工程外的文件和网络。",
			"在轨迹中核对工具输入和输出，在交付报告中查看差异和检查结果。要保留不同方案，可打开分支与派生。",
		],
	},
	studio: {
		name: "智能体",
		icon: "M5 6h14a2 2 0 0 1 2 2v10H3V8a2 2 0 0 1 2-2Z M12 3v3 M8 11v2 M16 11v2 M8 21h8",
		steps: [
			"先到 Agent 数据保存样本。复制工单分类模板，选择数据版本，勾选允许读取的字段，保存草稿并试跑。",
			"核对输入与输出，发布固定版本。用批量评测选择答案列和评分规则，比较同一数据上的不同版本。",
			"点击任务链，选择同一数据版本的智能体，设置上一步输出映射与审批点。发布后可逐行执行或评测全部样本。",
			"在评测报告中复核错例并保存回归集。选择原链和回归集，发布复测版本后再启动评测。",
		],
	},
	"agent-data": {
		name: "Agent 数据",
		icon: "M4 6a8 3 0 1 0 16 0a8 3 0 1 0-16 0 M4 6v12a8 3 0 0 0 16 0V6 M4 12a8 3 0 0 0 16 0",
		steps: [
			"载入示例或导入 JSON。每行使用相同的字段名和字符串值，将参考答案指定为评分答案。",
			"保存数据版本后到智能体页面授权字段。答案只用于评分，同名保存会生成新版本。",
			"需要导出对话时检查 Opik 连接，预览当前分支的完整内容，核对后确认发送。",
		],
	},
	"ml-data": {
		name: "ML 数据",
		icon: "M3 4h18v16H3Z M3 10h18 M3 15h18 M10 4v16",
		steps: [
			"导入样本并保存版本，在预览中核对样本编号、类别和数据划分。",
			"检查 Label Studio 连接，预览请求并确认同步。在标注端完成标注，再回到这里读取标注快照。",
			"记录数据和固定标注版本，到 ML 评测选择同一版本。",
		],
	},
	"agent-evaluation": {
		name: "Agent 评测",
		icon: "M4 4v16h16 M8 15l4-5 3 2 5-7",
		steps: [
			"填写任务输入与人工参考答案，保存本地任务集。选择数据集及版本，读取并固定快照。",
			"核对模型与运行配置，启动评测。展开历史记录查看输入、输出和失败原因。",
			"选择同一快照的两次运行比较。若要测试工作台发布的智能体或任务链，进入智能体页面的批量评测。",
		],
	},
	"ml-evaluation": {
		name: "ML 评测",
		icon: "M4 20V10h4v10Z M10 20V4h4v16Z M16 20v-7h4v7Z",
		steps: [
			"读取本地数据集与标注版本，选择含测试样本的固定版本。",
			"上传对应预测 JSON，开始新评测并记录运行编号。用编号可重新读取结果。",
			"需要发布时核对 MLflow 目标。若结果未知，先读取待核对操作，避免重复发布。",
		],
	},
	roadmap: {
		name: "路线图",
		icon: "M3 5l6-2 6 2 6-2v16l-6 2-6-2-6 2Z M9 3v16 M15 5v16",
		steps: [
			"按阶段查看已有能力和验收项目。对照实际目标选择工作台模块。",
			"从 Agent 数据导入示例，再到智能体试跑、发布和评测，即可体验本地流程。",
		],
	},
	settings: {
		name: "设置",
		icon: "M4 7h5 M15 7h5 M4 17h10 M20 17h-1 M9 7a3 3 0 1 0 6 0a3 3 0 1 0-6 0 M13 17a3 3 0 1 0 6 0a3 3 0 1 0-6 0",
		steps: [
			"保存编辑后切换工程，核对当前目录。为工程设置默认模型和编码约定，保存后新建会话。",
			"每行填写一条检查命令。点击运行检查并逐条批准，结果可在对话的交付报告中查看。",
			"按需启用受信任的技能、扩展和 MCP 服务。在外观中切换深浅主题。",
		],
	},
};

function icon(path: string) {
	const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
	svg.setAttribute("viewBox", "0 0 24 24");
	svg.setAttribute("aria-hidden", "true");
	const line = document.createElementNS(svg.namespaceURI, "path");
	line.setAttribute("d", path);
	svg.append(line);
	return svg;
}

export function mountWorkbenchLayout() {
	const css = document.createElement("link");
	css.rel = "stylesheet";
	css.href = "/workbench.css";
	document.head.append(css);
	const sidebar = document.querySelector<HTMLElement>("#sidebar")!;
	const history = document.querySelector<HTMLElement>("#session-sidebar")!;
	const close = document.querySelector<HTMLButtonElement>("#close-sidebar")!;
	const brand = close.parentElement!;
	const rename = document.querySelector<HTMLButtonElement>("#session-rename")!;
	const title = document.createElement("strong");
	title.className = "module-name";
	const toggle = document.createElement("button");
	toggle.id = "history-toggle";
	toggle.setAttribute("aria-controls", history.id);
	toggle.append(icon("M3 4h18v16H3Z M10 4v16 M16 9l-3 3 3 3"));
	rename.parentElement!.prepend(toggle);
	rename.after(title);
	const help = document.createElement("button");
	help.id = "module-help";
	help.setAttribute("aria-haspopup", "dialog");
	help.append(icon("M3 5q5-2 9 1 4-3 9-1v14q-5-2-9 1-4-3-9-1Z M12 6v14"), "使用说明");
	document.querySelector(".header-status")!.prepend(help);
	const dialog = document.createElement("dialog");
	dialog.className = "modal module-guide";
	dialog.setAttribute("aria-labelledby", "guide-title");
	const header = document.createElement("div");
	header.className = "modal-header";
	const heading = document.createElement("h2");
	heading.id = "guide-title";
	const dismiss = document.createElement("button");
	dismiss.className = "icon-button";
	dismiss.textContent = "×";
	dismiss.setAttribute("aria-label", "关闭说明");
	dismiss.onclick = () => dialog.close();
	header.append(heading, dismiss);
	const list = document.createElement("ol");
	dialog.append(header, list);
	document.body.append(dialog);
	let current: WorkspacePage = "conversation";
	help.onclick = () => {
		heading.textContent = `${guides[current].name}使用说明`;
		list.replaceChildren(
			...guides[current].steps.map((text) => {
				const li = document.createElement("li");
				li.textContent = text;
				return li;
			}),
		);
		dialog.showModal();
	};
	for (const [page, guide] of Object.entries(guides)) {
		document.querySelector(`[data-page="${page}"] .feature-icon`)?.replaceChildren(icon(guide.icon));
	}
	const narrow = matchMedia("(max-width: 900px)");
	let collapsed = false;
	try {
		collapsed = localStorage.getItem("personal-agent-history") === "collapsed";
	} catch {
		/* Session-only preference. */
	}
	function render() {
		const chat = current === "conversation";
		history.hidden = !chat || (collapsed && !narrow.matches);
		sidebar.classList.toggle("rail-only", history.hidden);
		if (history.hidden) sidebar.querySelector(".feature-rail")!.prepend(close);
		else brand.append(close);
		toggle.hidden = !chat || narrow.matches;
		toggle.setAttribute("aria-expanded", String(!history.hidden));
		toggle.title = collapsed ? "展开历史会话" : "向左折叠历史会话";
		toggle.setAttribute("aria-label", toggle.title);
		rename.hidden = !chat;
		title.hidden = chat;
		title.textContent = guides[current].name;
		help.title = `${guides[current].name}使用说明`;
		help.setAttribute("aria-label", help.title);
	}
	toggle.onclick = () => {
		collapsed = !collapsed;
		render();
		try {
			localStorage.setItem("personal-agent-history", collapsed ? "collapsed" : "expanded");
		} catch {
			/* Storage disabled. */
		}
	};
	narrow.addEventListener("change", render);
	return (page: WorkspacePage) => {
		current = page;
		render();
	};
}
