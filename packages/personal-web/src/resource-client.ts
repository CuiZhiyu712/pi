/// <reference lib="dom" />
// Browse the host's trusted catalog and request one explicit change per action.
import type { ResourceInfo, ResourcePage } from "./resource-types.ts";

const kinds = { skill: "技能", extension: "扩展", mcp: "MCP 服务" };
const risks = {
	skill: "使用技能时，指令将发送给模型并影响模型行为。",
	extension: "扩展会在本机执行代码，可能读写文件、访问凭证和网络。",
	mcp: "启用会启动本机服务进程，可能读写文件、访问凭证和网络。",
};
const scope = "变更影响本工作台的所有会话，服务重启后全部停用。";

export class ResourcePanelController {
	page?: ResourcePage;
	error = "";
	pending = "";
	private active = false;
	private epoch?: string;
	private busy = false;
	private generation = 0;
	private readonly changed: () => void;
	private readonly transport: typeof fetch;

	constructor(changed: () => void, transport: typeof fetch = globalThis.fetch.bind(globalThis)) {
		this.changed = changed;
		this.transport = transport;
	}

	activate(): void {
		this.active = true;
		void this.reload();
		this.changed();
	}

	deactivate(): void {
		this.active = false;
	}

	get online(): boolean {
		return !!this.epoch;
	}

	get locked(): boolean {
		return !this.active || !this.online || this.busy || !!this.pending;
	}

	update(epoch: string | undefined, busy: boolean): void {
		if (epoch === this.epoch && busy === this.busy) return;
		this.busy = busy;
		if (epoch !== this.epoch) {
			// A POST may already have reached the old host. Reconnect reads state only.
			this.generation++;
			this.epoch = epoch;
			this.page = undefined;
			this.pending = "";
			this.error = "";
			if (this.active && epoch) void this.reload();
		}
		if (this.active) this.changed();
	}

	async reload(): Promise<void> {
		if (!this.active || !this.online || this.pending) return;
		await this.request();
	}

	async toggle(item: ResourceInfo, confirm: (message: string) => boolean): Promise<void> {
		if (this.locked || !this.page?.resources.includes(item)) return;
		if (
			!item.enabled &&
			!confirm(
				[
					`确认启用${kinds[item.kind]}「${item.id}」？`,
					`来源　${item.source}`,
					`权限　${item.permissions}`,
					risks[item.kind],
					scope,
				].join("\n"),
			)
		)
			return;
		await this.request({ id: item.id, enabled: !item.enabled, revision: this.page.revision });
	}

	private async request(change?: { id: string; enabled: boolean; revision: string }): Promise<void> {
		const generation = this.generation;
		this.pending = change ? `正在${change.enabled ? "启用" : "停用"} ${change.id}…` : "正在读取资源…";
		this.error = "";
		this.changed();
		try {
			const response = await this.transport(
				"/api/resources",
				change
					? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(change) }
					: { method: "GET", cache: "no-store" },
			);
			const data: unknown = await response.json();
			if (generation !== this.generation) return;
			if (!response.ok) {
				this.page = undefined;
				this.error =
					response.status === 409
						? "资源或工作台状态已更改，请刷新资源。"
						: data && typeof data === "object" && "error" in data && typeof data.error === "string" && data.error
							? data.error
							: "操作失败，请刷新资源。";
				return;
			}
			if (!isPage(data)) throw new Error("Invalid resource response");
			this.page = data;
		} catch {
			if (generation !== this.generation) return;
			this.page = undefined;
			this.error = change ? "无法确认变更结果，请刷新资源核对状态。" : "无法读取资源，请检查连接后刷新。";
		} finally {
			if (generation === this.generation) {
				this.pending = "";
				this.changed();
			}
		}
	}
}

function isPage(data: unknown): data is ResourcePage {
	if (
		!data ||
		typeof data !== "object" ||
		!("revision" in data) ||
		typeof data.revision !== "string" ||
		!data.revision ||
		!("resources" in data) ||
		!Array.isArray(data.resources) ||
		("warning" in data && typeof data.warning !== "string")
	)
		return false;
	return data.resources.every(
		(item: unknown) =>
			!!item &&
			typeof item === "object" &&
			"id" in item &&
			typeof item.id === "string" &&
			!!item.id &&
			"kind" in item &&
			(item.kind === "skill" || item.kind === "extension" || item.kind === "mcp") &&
			"source" in item &&
			typeof item.source === "string" &&
			"permissions" in item &&
			typeof item.permissions === "string" &&
			"enabled" in item &&
			typeof item.enabled === "boolean" &&
			"status" in item &&
			(item.status === "disabled" || item.status === "active" || item.status === "error") &&
			"tools" in item &&
			Array.isArray(item.tools) &&
			item.tools.every((tool: unknown) => typeof tool === "string") &&
			(!("error" in item) || typeof item.error === "string"),
	);
}

export function mountResourcePanel(form: HTMLFormElement): ResourcePanelController {
	const project = form.closest("section");
	if (!project) throw new Error("Missing project section");
	const panel = element("section", "", "project-panel");
	panel.id = "resources-panel";
	const title = element("h3", "受信任资源");
	title.id = "resources-title";
	panel.setAttribute("aria-labelledby", title.id);
	const reload = element("button", "刷新资源", "secondary-button");
	reload.type = "button";
	reload.id = "resources-reload";
	const status = element("p", "", "path-value");
	status.id = "resources-status";
	status.setAttribute("role", "status");
	const list = element("div", "");
	panel.append(
		title,
		element("p", scope),
		element("p", "使用已启用的扩展或 MCP 工具前，在「本轮权限」中选择逐项审批或完全访问。"),
		reload,
		status,
		list,
	);
	project.after(panel);
	const controller = new ResourcePanelController(render);
	reload.addEventListener("click", () => void controller.reload());
	let displayed: ResourcePage | undefined;

	function render(): void {
		const { page } = controller;
		reload.disabled = !controller.online || !!controller.pending;
		status.textContent = !controller.online
			? "连接断开，重连后将读取最新状态。"
			: controller.pending ||
				controller.error ||
				page?.warning ||
				(page?.resources.length
					? `已启用 ${page.resources.filter((item) => item.enabled).length} / ${page.resources.length} 项`
					: "暂无资源。请在 <agent-dir>/trusted-resources.json 配置可信来源。");
		if (displayed !== page) {
			const focused = document.activeElement;
			const id =
				focused instanceof HTMLButtonElement && list.contains(focused) ? focused.dataset.resourceId : undefined;
			displayed = page;
			list.replaceChildren();
			for (const item of page?.resources ?? []) {
				const row = element("article", "", "path-value");
				const state =
					item.status === "error"
						? "异常"
						: item.status === "disabled"
							? "已停用"
							: item.kind === "mcp"
								? "已连接"
								: "已启用";
				const toggle = element("button", item.enabled ? "停用" : "启用", "secondary-button");
				toggle.type = "button";
				toggle.dataset.resourceId = item.id;
				toggle.setAttribute("aria-label", `${toggle.textContent} ${item.id}`);
				toggle.addEventListener("click", () => void controller.toggle(item, (message) => window.confirm(message)));
				row.append(
					element("strong", `${kinds[item.kind]} · ${item.id} · ${state}`),
					element("p", `来源　${item.source}`),
					element("p", `权限　${item.permissions}`),
				);
				if (item.tools.length) row.append(element("p", `工具　${item.tools.join("、")}`));
				if (item.enabled && item.kind === "skill") row.append(element("code", `/skill:${item.id} 任务描述`));
				if (item.error) row.append(element("p", item.error, "status failed"));
				row.append(toggle);
				list.append(row);
				if (id === item.id) toggle.focus({ preventScroll: true });
			}
		}
		for (const button of list.querySelectorAll("button")) button.disabled = controller.locked;
	}
	return controller;
}

function element<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	text: string,
	className = "",
): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	node.className = className;
	node.textContent = text;
	return node;
}
