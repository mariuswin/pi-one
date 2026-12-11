import { fileURLToPath } from "node:url";
import type { GraphStore } from "./graph/store.ts";
import type { NodeRow, VaultRow } from "./graph/types.ts";
import type { ReadyTaskInfo } from "./hub.ts";

/** How the hub runs the repair CLI: with the node binary pi itself runs on. */
const ADMIN = `${process.execPath} --experimental-transform-types --no-warnings ${fileURLToPath(new URL("../bin/pi-one-admin.ts", import.meta.url))}`;

export const NODE_REPLY_TYPE = "hub-node-reply";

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
	vaults: VaultRow[];
	tasksNote?: string;
	/** Recent changes of the automatic session management, one line each (newest first). */
	changes?: string[];
}

/** The hub's system-prompt section: map of all active nodes (L0), focus, ready tasks, vaults. */
export function buildHubMap({ graph, focus, ready, vaults, tasksNote, changes = [] }: HubMapInput): string {
	const tree = renderTree(graph, { focusId: focus?.id });
	const archived = graph.listNodes({ status: "archived" }).filter((n) => !n.merged_into);
	const out: string[] = [
		"You are the hub of a graph of work sessions (nodes). Each node is its own pi session with its own context:",
		"coding repos, planning, notes vaults, life areas. You see only this map, not the nodes' conversations.",
		"Answer overview questions yourself. Act instead of telling the user to type commands:",
		"- a question or a short task for a node: node_send (you get its reply and can combine replies of several nodes;",
		"  only one node works at a time, so send to several nodes one after another, never in parallel);",
		"- the user wants to work in a node for a while: node_focus (their next messages go there; /hub brings them back);",
		"- work that fits no node: node_create first (with the project folder as cwd);",
		"- substantial coding in a non-private node's folder: claude_code, briefed as the delegate-to-claude-code skill describes.",
		"Never pass content of private nodes to a non-private node or to claude_code. Do not pretend to have done work inside a node.",
		"Sessions are managed automatically: nodes are merged, split, compacted into a fresh session, set dormant or archived",
		"without asking. Nothing is deleted. Mention recent changes when they matter to the user; graph_changes lists them,",
		"graph_undo reverts one when the user asks, node_restore brings an archived node back.",
		"Deliberate repairs the automatic management does not make (move a node to another parent, change its privacy,",
		"point it at another folder, hand past sessions to another node, force a summary refresh) go through",
		`\`${ADMIN} help\` in the shell; each change is recorded and undoable like the automatic ones.`,
		"",
		"## Nodes",
		...(tree.length ? tree : ["(no nodes yet)"]),
		...(archived.length ? [`Archived: ${archived.slice(0, 40).map((n) => n.slug).join(", ")}${archived.length > 40 ? ` … (${archived.length - 40} more)` : ""}`] : []),
		...(changes.length ? ["", "## Recent graph changes", ...changes.map((c) => `- ${c}`)] : []),
		"",
		`## Focus\n${focus ? `${focus.slug} (${focus.kind})` : "none (you, the hub, are answering)"}`,
		"",
		"## Ready tasks",
		...(ready.length ? ready.slice(0, 30).map((t) => `- ${t.id} ${t.title}${t.owner ? ` @${t.owner}` : ""}${t.due ? ` due ${t.due}` : ""}`) : [tasksNote ?? "(none)"]),
		...(ready.length > 30 ? [`… and ${ready.length - 30} more (/ready)`] : []),
		"",
		"## Vaults",
		...(vaults.length
			? vaults.map((v) => {
					const n = graph.getNode(v.node_id);
					return `- ${n?.slug ?? v.node_id}: ${v.path} (${v.kind}${v.is_default ? ", default" : ""})`;
				})
			: ["(none yet; /vault scan <dir> or /vault new <dir>)"]),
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
 * A "turn" starts at a user message or a node reply. Returns the input array unchanged when nothing changes.
 */
export function trimHubContext<M extends MsgLike>(messages: M[], keepTurns = 6, replyChars = 600): M[] {
	let starts = 0;
	let cut = 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i]!;
		if (m.role === "user" || (m.role === "custom" && m.customType === NODE_REPLY_TYPE)) {
			starts++;
			if (starts === keepTurns) {
				cut = i;
				break;
			}
		}
	}
	let changed = cut > 0;
	const kept = messages.slice(cut).map((m) => {
		if (m.role === "custom" && m.customType === NODE_REPLY_TYPE && typeof m.content === "string" && m.content.length > replyChars) {
			changed = true;
			return { ...m, content: shorten(m.content, replyChars) };
		}
		return m;
	});
	return changed ? kept : messages;
}
