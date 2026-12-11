import type { Api, AssistantMessage, Context, Model } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { NodeRow } from "../graph/types.ts";

export interface Completer {
	completeSimple(model: Model<Api>, context: Context, options?: { signal?: AbortSignal }): Promise<AssistantMessage>;
}

export interface Summary {
	l0: string;
	l1: string;
	/** Clearly separate projects mixed in this session (only when asked for and found). */
	topics?: Topic[];
}

export interface Topic {
	title: string;
	summary: string;
}

const SPLIT = `
Also decide whether the session mixes clearly separate projects: different goals that have nothing to do with
each other and would each deserve their own session. Only then add "topics": [{"title": "...", "summary": "..."}],
one entry per separate project (2 to 4 entries; title max 6 words; summary about 80 words with goal, state and
next steps of that project). Steps, sub-tasks or digressions of one project are NOT separate projects; when in
doubt, leave "topics" out.`;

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
		const j = JSON.parse(m[0]) as { l0?: unknown; l1?: unknown; topics?: unknown };
		if (typeof j.l0 === "string" && typeof j.l1 === "string" && j.l0.trim()) {
			const out: Summary = { l0: j.l0.trim(), l1: j.l1.trim() };
			if (Array.isArray(j.topics)) {
				const topics = j.topics
					.filter((t): t is Topic => !!t && typeof t.title === "string" && typeof t.summary === "string" && !!t.title.trim())
					.map((t) => ({ title: t.title.trim().slice(0, 80), summary: t.summary.trim() }));
				if (topics.length >= 2) out.topics = topics.slice(0, 4);
			}
			return out;
		}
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
	opts: { askTopics?: boolean } = {},
): Promise<Summary> {
	const transcript = transcriptText(messages);
	if (!transcript) return { l0: `${node.title}: no conversation yet.`, l1: "" };
	const res = await completer.completeSimple(
		model,
		{
			systemPrompt: opts.askTopics ? SYSTEM + SPLIT : SYSTEM,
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
