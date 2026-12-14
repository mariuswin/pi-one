import type { Api, AssistantMessage, Context, Model } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { NodeRow } from "../graph/types.ts";

export interface Completer {
	completeSimple(model: Model<Api>, context: Context, options?: { signal?: AbortSignal }): Promise<AssistantMessage>;
}

export interface Summary {
	l0: string;
	l1: string;
}

const BRIEF = `You hand a long work session over to a fresh session of the same assistant. The old conversation
stays readable, but the new session starts only with your briefing. Write it in plain text, at most 400 words:
goal, current state, decisions and their reasons, files or places involved, open next steps, preferences of the
user you noticed. Only facts from the transcript. No secrets, keys or credentials.`;

const SYSTEM = `You write summaries of a work session for an index of many sessions.
Reply with JSON only: {"l0": "...", "l1": "..."}.
l0: one sentence (max 25 words) saying what this session is about and its current state.
l1: about 150 tokens: goal, current state, key decisions, open next steps. No secrets, no credentials.`;

/** Renders the session as compact plain text, newest content kept when it is too long. */
export function transcriptText(messages: AgentSession["messages"], maxChars = 24_000): string {
	const parts: string[] = [];
	for (const m of messages) {
		const msg = m as { role: string; content?: unknown; toolName?: string };
		if (msg.role === "user" || msg.role === "assistant") {
			const content = msg.content;
			const text = typeof content === "string"
				? content
				: Array.isArray(content)
					? content
							.map((c: { type: string; text?: string; name?: string }) =>
								c.type === "text" ? c.text : c.type === "toolCall" ? `[tool ${c.name}]` : "")
							.filter(Boolean)
							.join("\n")
					: "";
			if (text.trim()) parts.push(`${msg.role.toUpperCase()}: ${text.trim()}`);
		} else if (msg.role === "toolResult") {
			parts.push(`[result of ${msg.toolName ?? "tool"}]`);
		}
	}
	const all = parts.join("\n\n");
	return all.length > maxChars ? `…${all.slice(-maxChars)}` : all;
}

export function parseSummary(text: string): Summary | undefined {
	const m = /\{[\s\S]*\}/.exec(text);
	if (!m) return undefined;
	try {
		const j = JSON.parse(m[0]) as { l0?: unknown; l1?: unknown };
		if (typeof j.l0 === "string" && typeof j.l1 === "string" && j.l0.trim()) return { l0: j.l0.trim(), l1: j.l1.trim() };
	} catch {
		return undefined;
	}
	return undefined;
}

export async function summarizeNode(
	completer: Completer,
	model: Model<Api>,
	node: NodeRow,
	messages: AgentSession["messages"],
	signal?: AbortSignal,
): Promise<Summary> {
	const transcript = transcriptText(messages);
	if (!transcript) return { l0: `${node.title}: no conversation yet.`, l1: "" };
	const res = await completer.completeSimple(
		model,
		{
			systemPrompt: SYSTEM,
			messages: [
				{
					role: "user",
					content: `Session "${node.title}" (kind ${node.kind}).\n\n<transcript>\n${transcript}\n</transcript>`,
					timestamp: Date.now(),
				},
			],
		},
		{ signal },
	);
	if (res.stopReason === "error") throw new Error(res.errorMessage ?? "summary model failed");
	const text = res.content.map((c) => (c.type === "text" ? c.text : "")).join("");
	const s = parseSummary(text);
	if (!s) throw new Error("summary model did not return the expected JSON");
	return s;
}

/** A handover briefing for a fresh session of the node (used when a long session is rotated). */
const MERGE_BRIEF = `Several work sessions of one project (pi and Claude Code conversations, newest first, each
possibly cut at its start) are merged into one fresh session of the same assistant. The old conversations stay
readable, but the new session starts only with your briefing. Write it in plain text, at most 600 words: the
project's goal, its current state, decisions and their reasons, files or places involved, open next steps per
topic, preferences of the user you noticed. Where sessions disagree, the newer one wins; say so. Only facts from
the transcripts. No secrets, keys or credentials.`;

/** A briefing from several sessions at once (lifecycle mergeSessions); `transcripts` is already rendered. */
export async function writeMergeBrief(completer: Completer, model: Model<Api>, node: NodeRow, transcripts: string, signal?: AbortSignal): Promise<string> {
	if (!transcripts.trim()) return "";
	const res = await completer.completeSimple(
		model,
		{
			systemPrompt: MERGE_BRIEF,
			messages: [{ role: "user", content: `Project "${node.title}" (kind ${node.kind}).\n\n${transcripts}`, timestamp: Date.now() }],
		},
		{ signal },
	);
	if (res.stopReason === "error") throw new Error(res.errorMessage ?? "brief model failed");
	const text = res.content.map((c) => (c.type === "text" ? c.text : "")).join("").trim();
	if (!text) throw new Error("brief model returned no text");
	return text.slice(0, 8000);
}

export async function writeBrief(
	completer: Completer,
	model: Model<Api>,
	node: NodeRow,
	messages: AgentSession["messages"],
	signal?: AbortSignal,
): Promise<string> {
	const transcript = transcriptText(messages, 60_000);
	if (!transcript) return "";
	const res = await completer.completeSimple(
		model,
		{
			systemPrompt: BRIEF,
			messages: [{ role: "user", content: `Session "${node.title}" (kind ${node.kind}).\n\n<transcript>\n${transcript}\n</transcript>`, timestamp: Date.now() }],
		},
		{ signal },
	);
	if (res.stopReason === "error") throw new Error(res.errorMessage ?? "brief model failed");
	const text = res.content.map((c) => (c.type === "text" ? c.text : "")).join("").trim();
	if (!text) throw new Error("brief model returned no text");
	return text.slice(0, 6000);
}
