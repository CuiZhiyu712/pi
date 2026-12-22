/// <reference lib="dom" />
// Build the transcript from Markdown tokens. Never insert model output as HTML.
import { Marked, type MarkedToken, type Token } from "marked";
import markedCjkFriendly from "marked-cjk-friendly";

const markdown = new Marked({ breaks: true }, markedCjkFriendly());

export function renderMarkdown(text: string): HTMLElement {
	const body = document.createElement("div");
	body.className = "markdown";
	try {
		appendTokens(body, markdown.lexer(text));
	} catch {
		// Even pathological nesting in a single answer must leave the rest of the chat usable.
		body.textContent = text;
	}
	return body;
}

function child<K extends keyof HTMLElementTagNameMap>(parent: HTMLElement, tag: K) {
	const node = document.createElement(tag);
	parent.append(node);
	return node;
}

function appendTokens(parent: HTMLElement, tokens: Token[]) {
	// Our private lexer only adjusts CJK emphasis; no extension defines custom token types.
	for (const token of tokens as MarkedToken[]) {
		switch (token.type) {
			case "def":
			case "space":
				break;
			case "heading":
				appendTokens(child(parent, `h${token.depth}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6"), token.tokens);
				break;
			case "paragraph":
				appendTokens(child(parent, "p"), token.tokens);
				break;
			case "blockquote":
			case "strong":
			case "em":
			case "del":
				appendTokens(child(parent, token.type), token.tokens);
				break;
			case "br":
			case "hr":
				child(parent, token.type);
				break;
			case "code":
				child(child(parent, "pre"), "code").textContent = token.text;
				break;
			case "codespan":
				child(parent, "code").textContent = token.text;
				break;
			case "list": {
				const list = child(parent, token.ordered ? "ol" : "ul");
				if (token.start !== "") list.setAttribute("start", String(token.start));
				appendTokens(list, token.items);
				break;
			}
			case "list_item":
				appendTokens(child(parent, "li"), token.tokens);
				break;
			case "checkbox": {
				const input = child(parent, "input");
				input.type = "checkbox";
				input.disabled = true;
				input.checked = token.checked;
				break;
			}
			case "table": {
				const scroll = child(parent, "div");
				scroll.className = "markdown-table";
				const table = child(scroll, "table");
				const header = child(child(table, "thead"), "tr");
				for (const cell of token.header) appendTokens(child(header, "th"), cell.tokens);
				const body = child(table, "tbody");
				for (const row of token.rows) {
					const tr = child(body, "tr");
					for (const cell of row) appendTokens(child(tr, "td"), cell.tokens);
				}
				break;
			}
			case "link": {
				const url = URL.parse(token.href);
				if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) {
					appendTokens(parent, token.tokens);
					break;
				}
				const link = child(parent, "a");
				link.href = url.href;
				link.target = "_blank";
				link.rel = "noopener noreferrer";
				appendTokens(link, token.tokens);
				break;
			}
			case "text":
				if (token.tokens) appendTokens(parent, token.tokens);
				else parent.append(token.text);
				break;
			case "image":
			case "html":
			case "escape":
				parent.append(token.text);
				break;
		}
	}
}
