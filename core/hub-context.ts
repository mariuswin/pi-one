import { fileURLToPath } from "node:url";
import type { GraphStore } from "./graph/store.ts";
import type { NodeRow } from "./graph/types.ts";
import type { ReadyTaskInfo } from "./hub.ts";

/** How the hub runs the repair CLI: with the node binary pi itself runs on. */
const ADMIN = `${process.execPath} --experimental-transform-types --no-warnings ${fileURLToPath(new URL("../bin/pi-one-admin.ts", import.meta.url))}`;

export const NODE_REPLY_TYPE = "hub-node-reply";
/** A finished Claude Code job, fed back into the hub conversation (core/claude/jobs.ts). */
export const CLAUDE_RESULT_TYPE = "hub-claude-result";

/** Indented tree of nodes with their L0 lines. */
export function renderTree(graph: GraphStore, opts: { includeArchived?: boolean; focusId?: string } = {}): string[] {
	const lines: string[] = [];
	const walk = (parentId: string | null, depth: number) => {
		for (const n of graph.children(parentId)) {
			if (n.status === "archived" && !opts.includeArchived) continue;
			const mark = n.id === opts.focusId ? "▶ " : "- ";
			const status = n.status === "active" ? "" : ` (${n.status})`;
			const l0 = n.summary_l0 ? ` — ${n.summary_l0}` : "";
			lines.push(`${"  ".repeat(depth)}${mark}${n.slug} [${n.kind}${n.private ? ", private" : ""}]${status}: ${n.title}${l0}`);
			walk(n.id, depth + 1);
		}
	};
	walk(null, 0);
	return lines;
}

export interface HubMapInput {
	graph: GraphStore;
	focus?: NodeRow;
	ready: ReadyTaskInfo[];
	tasksNote?: string;
	/** Recent changes of the automatic session management, one line each (newest first). */
	changes?: string[];
	/** Queued and running Claude Code jobs, one line each. */
	jobs?: string[];
	/** Folders with sessions the user started outside any node (lifecycle discover). */
	untracked?: { cwd: string; paths: string[]; tools: string[] }[];
}

/** The hub's system-prompt section: map of all active nodes (L0), focus, ready tasks. */
export function buildHubMap({ graph, focus, ready, tasksNote, changes = [], jobs = [], untracked = [] }: HubMapInput): string {
	const tree = renderTree(graph, { focusId: focus?.id });
	const archived = graph.listNodes({ status: "archived" }).filter((n) => !n.merged_into);
	const out: string[] = [
		"You are the hub of a graph of work sessions (nodes). Each node is its own pi session with its own context:",
		"coding repos, planning, life areas. You see only this map, not the nodes' conversations.",
		"Answer overview questions yourself. Act instead of telling the user to type commands:",
		"- a question or a short task for a node: node_send (you get its reply and can combine replies of several nodes;",
		"  only one node works at a time, so send to several nodes one after another, never in parallel);",
		"- the user wants to work in a node for a while: node_focus (their next messages go there; /hub brings them back);",
		"- work that fits no node: node_create first (with the project folder as cwd);",
		"- substantial coding in a non-private node's folder: claude_code, briefed as the delegate-to-claude-code skill describes.",
		"Claude Code jobs run in the background: claude_code returns at once with a job id (running, or queued behind the",
		"session's current job). Answer the user right away and stay available; you can dispatch more jobs while others run.",
		"Follow-ups for the same work go to the same session (they queue and keep its context); independent work may use",
		'session "new" to run in parallel. A finished job arrives as a message "[Claude Code result · cc-N …]": read it',
		"critically and report to the user in a few lines. claude_jobs lists jobs and aborts one when the user asks.",
		"Never pass content of private nodes to a non-private node or to claude_code. Do not pretend to have done work inside a node.",
		"Sessions are kept small without asking: a session that grows too long is compacted into a fresh one with a handover",
		"brief, and two nodes of the same folder are merged. Nothing is deleted. graph_changes lists such changes, graph_undo",
		"reverts one when the user asks, node_restore brings an archived node back.",
		"The user can jump into any node's own session (pi or Claude Code) from Emacs: `M-m J` in agent-shell, or",
		`\`${ADMIN} sessions\` in a shell lists them. When work in one node turns into a long back-and-forth, suggest jumping in`,
		"instead of relaying every message.",
		"Deliberate repairs the automatic management does not make (move a node to another parent, change its privacy,",
		"point it at another folder, hand past sessions to another node, force a summary refresh) go through",
		`\`${ADMIN} help\` in the shell; each change is recorded and undoable like the automatic ones.`,
		"",
		"## Nodes",
		...(tree.length ? tree : ["(no nodes yet)"]),
		...(archived.length ? [`Archived: ${archived.slice(0, 40).map((n) => n.slug).join(", ")}${archived.length > 40 ? ` … (${archived.length - 40} more)` : ""}`] : []),
		...(changes.length ? ["", "## Recent graph changes", ...changes.map((c) => `- ${c}`)] : []),
		...(jobs.length ? ["", "## Claude Code jobs", ...jobs.map((j) => `- ${j}`)] : []),
		...(untracked.length
			? [
					"",
					"## Sessions outside any node",
					"The user started these in folders the graph does not know. Mention them when relevant; /onboard adds them as nodes.",
					...untracked.slice(0, 10).map((u) => `- ${u.cwd}: ${u.paths.length} session(s), ${u.tools.map((t) => (t === "claude" ? "Claude Code" : t)).join(", ")}`),
				]
			: []),
		"",
		`## Focus\n${focus ? `${focus.slug} (${focus.kind})` : "none (you, the hub, are answering)"}`,
		"",
		"## Ready tasks",
		...(ready.length ? ready.slice(0, 30).map((t) => `- ${t.id} ${t.title}${t.owner ? ` @${t.owner}` : ""}${t.due ? ` due ${t.due}` : ""}${t.draft ? " (draft)" : ""}`) : [tasksNote ?? "(none)"]),
		...(ready.length > 30 ? [`… and ${ready.length - 30} more (/ready)`] : []),
	];
	return out.join("\n");
}

interface MsgLike {
	role: string;
	customType?: string;
	content?: unknown;
}

function shorten(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, max)}… [shortened; full reply lives in the node]`;
}

/**
 * Keeps the hub's model context small: only the last `keepTurns` user turns, and node replies shortened.
 * A "turn" starts at a user message, a node reply or a Claude Code result. A Claude Code result stays
 * whole until the hub has answered it (an assistant message follows), then it is shortened too.
 * Returns the input array unchanged when nothing changes.
 */
export function trimHubContext<M extends MsgLike>(messages: M[], keepTurns = 6, replyChars = 600, resultChars = 1500): M[] {
	const starts = (m: M) => m.role === "user" || (m.role === "custom" && (m.customType === NODE_REPLY_TYPE || m.customType === CLAUDE_RESULT_TYPE));
	let seen = 0;
	let cut = 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (starts(messages[i]!)) {
			seen++;
			if (seen === keepTurns) {
				cut = i;
				break;
			}
		}
	}
	const lastAssistant = messages.findLastIndex((m) => m.role === "assistant");
	let changed = cut > 0;
	const kept = messages.slice(cut).map((m, j) => {
		if (m.role !== "custom" || typeof m.content !== "string") return m;
		if (m.customType === NODE_REPLY_TYPE && m.content.length > replyChars) {
			changed = true;
			return { ...m, content: shorten(m.content, replyChars) };
		}
		if (m.customType === CLAUDE_RESULT_TYPE && cut + j < lastAssistant && m.content.length > resultChars) {
			changed = true;
			return { ...m, content: `${m.content.slice(0, resultChars)}… [shortened; the full answer is in the node's Claude Code session]` };
		}
		return m;
	});
	return changed ? kept : messages;
}
