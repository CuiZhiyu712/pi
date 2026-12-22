/// <reference lib="dom" />
// Navigate to a separate project host so other tabs keep their own project and session.
export function mountWorkspaceSwitcher(current: () => string | undefined) {
	const styles = document.createElement("link");
	styles.rel = "stylesheet";
	styles.href = "/workspace-switcher.css";
	document.head.append(styles);
	const dialog = document.createElement("dialog");
	dialog.id = "workspace-dialog";
	dialog.className = "modal";
	dialog.setAttribute("aria-labelledby", "workspace-title");
	dialog.innerHTML = `
	<header class="modal-header"><div><h2 id="workspace-title">切换工程空间</h2>
	<p class="path-value"></p></div><button class="icon-button" type="button" aria-label="关闭工程切换">×</button></header>
	<form class="settings-body">
	<p>切换会重新打开工作台，请先保存编辑。各工程独立保留会话、项目配置和智能体。</p>
	<label for="workspace-input">本机工程目录的绝对路径</label>
	<input id="workspace-input" class="workspace-input" required maxlength="4096" autocomplete="off" placeholder="D:\\Projects\\example">
	<p role="alert"></p>
	<div class="dialog-actions"><button type="submit" class="send-button">打开工程</button></div>
	<h3 hidden>本次已打开</h3><div class="workspace-list"></div>
	</form>`;
	document.body.append(dialog);
	const form = dialog.querySelector("form")!;
	const input = dialog.querySelector("input")!;
	const status = dialog.querySelector<HTMLElement>("[role=alert]")!;
	const list = dialog.querySelector<HTMLElement>(".workspace-list")!;
	const submit = dialog.querySelector<HTMLButtonElement>("[type=submit]")!;
	const close = dialog.querySelector("button")!;
	close.onclick = () => dialog.close();
	let pending = false;
	dialog.oncancel = (event) => {
		if (pending) event.preventDefault();
	};
	async function open() {
		const path = current();
		dialog.querySelector(".path-value")!.textContent = path ?? "正在连接工作台";
		input.value = "";
		status.textContent = "";
		list.replaceChildren();
		const heading = dialog.querySelector("h3")!;
		heading.hidden = true;
		dialog.showModal();
		input.focus();
		try {
			const response = await fetch("/api/workspaces", { cache: "no-store" });
			if (!response.ok) throw new Error();
			const data: { paths: string[] } = await response.json();
			for (const entry of data.paths) {
				if (entry === path) continue;
				const option = document.createElement("button");
				option.type = "button";
				option.className = "secondary-button";
				option.textContent = entry;
				option.onclick = () => {
					input.value = entry;
					input.focus();
				};
				list.append(option);
			}
			heading.hidden = !list.childElementCount;
		} catch {
			status.textContent = "暂时无法读取已打开的工程。";
		}
	}
	form.onsubmit = async (event) => {
		event.preventDefault();
		const path = input.value.trim();
		if (!path || pending) return;
		if (path === current()) {
			dialog.close();
			return;
		}
		pending = submit.disabled = input.disabled = close.disabled = true;
		list.inert = true;
		status.textContent = "正在打开工程…";
		try {
			const response = await fetch("/api/workspaces", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ path }),
			});
			const result: { error?: string; url?: string } = await response.json();
			if (!response.ok || !result.url || !/^http:\/\/127\.0\.0\.1:\d+$/.test(result.url)) {
				status.textContent = result.error ?? "无法打开工程。";
				return;
			}
			// Keep localhost and 127.0.0.1 visits same-site across project ports.
			const destination = new URL(result.url);
			destination.hostname = location.hostname;
			location.assign(destination.href);
		} catch {
			status.textContent = "连接失败，请检查工作台服务。";
		} finally {
			pending = submit.disabled = input.disabled = close.disabled = false;
			list.inert = false;
		}
	};
	for (const id of ["workspace-path", "settings-workspace"]) {
		const button = document.createElement("button");
		button.type = "button";
		button.id = id === "workspace-path" ? "workspace-open" : "settings-workspace-open";
		button.className = "secondary-button";
		button.textContent = "切换工程";
		button.setAttribute("aria-haspopup", "dialog");
		button.onclick = open;
		const anchor = document.getElementById(id);
		if (id === "workspace-path" && anchor?.parentElement) {
			const content = anchor.parentElement;
			button.className = "";
			button.setAttribute("aria-label", "切换工程");
			button.title = "切换工程";
			button.replaceChildren(...content.childNodes);
			content.replaceWith(button);
		} else anchor?.after(button);
	}
}
