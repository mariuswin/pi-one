import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";

export const VIEW_TYPE = "hub-view";

export interface ViewData {
	title: string;
	lines: string[];
	level?: "info" | "warning" | "error";
}

export function registerRenderers(pi: ExtensionAPI): void {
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
