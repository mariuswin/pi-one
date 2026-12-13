import { type ExtensionAPI, getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Box, Markdown, Text } from "@earendil-works/pi-tui";
import type { JobInfo } from "../core/claude/jobs.ts";
import { CLAUDE_RESULT_TYPE, NODE_REPLY_TYPE } from "../core/hub-context.ts";

export const VIEW_TYPE = "hub-view";

export interface NodeReplyDetails {
	slug: string;
	title: string;
	kind: string;
	prompt: string;
	aborted: boolean;
	error?: string;
	toolCalls: number;
	tools: string[];
	model?: string;
	modelNote?: string;
}

export interface ViewData {
	title: string;
	lines: string[];
	level?: "info" | "warning" | "error";
}

function firstLine(s: string, max = 100): string {
	const l = s.split("\n")[0] ?? "";
	return l.length > max ? `${l.slice(0, max)}…` : l;
}

export function registerRenderers(pi: ExtensionAPI): void {
	pi.registerMessageRenderer(NODE_REPLY_TYPE, (message, { expanded, outputPad }, theme) => {
		const d = message.details as NodeReplyDetails | undefined;
		const box = new Box(outputPad, 1, (t) => theme.bg("customMessageBg", t));
		const head = d
			? `${theme.fg("accent", theme.bold(`◆ ${d.title}`))} ${theme.fg("dim", `${d.slug} · ${d.kind}${d.model ? ` · ${d.model}` : ""}`)}`
			: theme.fg("accent", "◆ node");
		box.addChild(new Text(head, 0, 0));
		if (d?.prompt) box.addChild(new Text(theme.fg("dim", `› ${expanded ? d.prompt : firstLine(d.prompt)}`), 0, 0));
		const body = typeof message.content === "string" ? message.content : "";
		if (body.trim()) box.addChild(new Markdown(body, 0, 0, getMarkdownTheme()));
		const foot: string[] = [];
		if (d?.toolCalls) {
			const uniq = [...new Set(d.tools)];
			foot.push(`${d.toolCalls} tool call${d.toolCalls === 1 ? "" : "s"}${uniq.length ? ` (${uniq.join(", ")})` : ""}`);
		}
		if (d?.aborted) foot.push(theme.fg("warning", "aborted"));
		if (d?.error) foot.push(theme.fg("error", `error: ${d.error}`));
		if (d?.modelNote) foot.push(theme.fg("warning", `model fallback: ${d.modelNote}`));
		if (foot.length) box.addChild(new Text(theme.fg("dim", foot.join(" · ")), 0, 0));
		return box;
	});

	pi.registerMessageRenderer(CLAUDE_RESULT_TYPE, (message, { expanded, outputPad }, theme) => {
		const d = message.details as JobInfo | undefined;
		const box = new Box(outputPad, 1, (t) => theme.bg("customMessageBg", t));
		const state = d?.state ?? "done";
		const color = state === "done" ? "accent" : state === "aborted" ? "warning" : "error";
		box.addChild(new Text(`${theme.fg(color, theme.bold(`◆ Claude Code ${d?.id ?? ""} · ${d?.node ?? ""} · ${state}`))}`, 0, 0));
		const body = typeof message.content === "string" ? message.content.split("\n").slice(1).join("\n").trim() : "";
		if (body) box.addChild(new Markdown(expanded ? body : body.split("\n").slice(0, 14).join("\n"), 0, 0, getMarkdownTheme()));
		return box;
	});

	pi.registerEntryRenderer(VIEW_TYPE, (entry, _opts, theme) => {
		const d = entry.data as ViewData;
		const color = d.level === "error" ? "error" : d.level === "warning" ? "warning" : "accent";
		const box = new Box(1, 1, (t) => theme.bg("customMessageBg", t));
		box.addChild(new Text(theme.fg(color, theme.bold(d.title)), 0, 0));
		box.addChild(new Text(d.lines.join("\n"), 0, 0));
		return box;
	});
}

/** Shows a TUI-only block in the transcript (not sent to the model). */
/** Set outside the TUI: ACP front ends (agent-shell via pi-acp) cannot render session entries, so views also go there as notifications. */
let viewSink: ((v: ViewData) => void) | undefined;
export function setViewSink(sink: ((v: ViewData) => void) | undefined): void {
	viewSink = sink;
}

export function showView(pi: ExtensionAPI, title: string, lines: string[], level?: ViewData["level"]): void {
	const v = { title, lines: lines.length ? lines : ["(empty)"], level } satisfies ViewData;
	pi.appendEntry(VIEW_TYPE, v);
	viewSink?.(v);
}
