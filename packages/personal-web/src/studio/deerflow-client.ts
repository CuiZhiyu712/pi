/// <reference lib="dom" />
// Explicit read-only browsing; only an opted-in, viewed run ID can leave this panel.
import type { DeerflowDetail, DeerflowRun } from "./deerflow.ts";

export function association(selected: string, viewed: string, checked: boolean): { externalRunId?: string } {
	return checked && selected && selected === viewed ? { externalRunId: selected } : {};
}

export function verification(detail: DeerflowDetail) {
	return (
		detail.verification
			.map(
				(v) =>
					`尝试 ${v.attempt} · 阶段 ${v.phaseIndex} ${v.phase} · ${v.processOutcome} · 退出码 ${v.exitCode ?? "未知"}\n测试 ${v.tests} · 失败 ${v.failures} · 错误 ${v.errors} · 跳过 ${v.skipped}`,
			)
			.join("\n\n") || "暂无验证记录。"
	);
}

export function patchPreview({ patch, patchInfo }: DeerflowDetail) {
	if (!patchInfo) return "暂无可验证的补丁。";
	const { version, contentBytes, sha256, reason } = patchInfo;
	return `v${version} · ${contentBytes} 字节 · SHA-256 ${sha256}\n\n${reason ? `无法预览补丁，${reason}` : (patch ?? "暂无补丁。")}`;
}

function control<K extends keyof HTMLElementTagNameMap>(tag: K, id: string, text = "") {
	const node = document.createElement(tag);
	node.id = `studio-deerflow-${id}`;
	node.textContent = text;
	return node;
}

export function mountDeerflow(parent: HTMLElement) {
	const panel = control("details", "panel"),
		load = control("button", "load", "读取工程运行"),
		select = control("select", "run"),
		view = control("button", "view", "查看验证与补丁"),
		status = control("p", "status");
	const check = control("input", "link"),
		link = control("label", "label", "为下一次新任务链运行关联此编号。验证记录和补丁不会传给模型。");
	const detail = control("div", "detail"),
		summary = control("p", "summary"),
		tests = control("pre", "tests"),
		patch = control("pre", "patch");
	status.setAttribute("role", "status");
	select.setAttribute("aria-label", "DeerFlow Java 工程运行");
	check.type = "checkbox";
	link.prepend(check);
	load.className = view.className = "secondary-button";
	detail.append(summary, tests, control("strong", "title", "最终补丁"), patch, link);
	panel.append(control("summary", "heading", "DeerFlow Java · 只读查看工程运行"), load, status, select, view, detail);
	parent.append(panel);
	let pending: AbortController | undefined,
		viewed = "";

	function clear() {
		pending?.abort();
		pending = undefined;
		check.checked = false;
		viewed = summary.textContent = tests.textContent = patch.textContent = status.textContent = "";
		detail.hidden = true;
		select.hidden = view.hidden = !select.options.length;
		load.disabled = view.disabled = select.disabled = false;
	}
	function reset() {
		panel.open = false;
		select.replaceChildren();
		clear();
	}

	async function read(id?: string) {
		clear();
		const request = new AbortController();
		pending = request;
		status.textContent = "正在读取…";
		load.disabled = view.disabled = select.disabled = true;
		try {
			const response = await fetch(`/api/studio/deerflow${id ? `?id=${encodeURIComponent(id)}` : ""}`, {
				signal: request.signal,
				cache: "no-store",
			});
			const body: unknown = await response.json();
			if (request.signal.aborted) return;
			if (!response.ok) throw new Error();
			// The same-origin API chooses a list or detail by the supplied run ID.
			if (!id) {
				const result = body as { enabled: boolean; runs: DeerflowRun[] };
				select.replaceChildren(
					...result.runs.map((r) => new Option(`${r.repositoryId} · ${r.status} · ${r.runId}`, r.runId)),
				);
				select.hidden = view.hidden = !result.enabled || !result.runs.length;
				status.textContent = !result.enabled
					? "尚未配置 DeerFlow Java。"
					: result.runs.length
						? "选择一条运行记录，再点击查看。"
						: "暂无工程运行。";
			} else {
				const r = body as DeerflowDetail;
				if (r.runId !== id || select.value !== id) throw new Error();
				summary.textContent = `${r.repositoryId} · ${r.runId} · ${r.status} · ${r.stage} · ${r.mode} · ${r.startedAt ?? "时间未知"}`;
				tests.textContent = verification(r);
				patch.textContent = patchPreview(r);
				viewed = id;
				detail.hidden = false;
				status.textContent = "";
			}
		} catch {
			if (!request.signal.aborted) status.textContent = "读取失败，请核对 DeerFlow Java 配置和运行状态。";
		} finally {
			if (pending === request) {
				pending = undefined;
				load.disabled = view.disabled = select.disabled = false;
			}
		}
	}

	reset();
	load.onclick = () => {
		select.replaceChildren();
		void read();
	};
	select.onchange = clear;
	view.onclick = () => void read(select.value);
	return {
		reset,
		take() {
			const result = association(select.value, viewed, check.checked);
			check.checked = false;
			return result;
		},
	};
}
