import { fileURLToPath } from "node:url";
import type { GraphStore } from "./graph/store.ts";
import { type ReadyTask, taskFile } from "./org-tasks.ts";
import { hubPaths } from "./paths.ts";

/** How the hub runs the repair CLI: with the node binary pi itself runs on. */
const ADMIN = `${process.execPath} --experimental-transform-types --no-warnings ${fileURLToPath(new URL("../bin/pi-one-admin.ts", import.meta.url))}`;

/** Indented tree of nodes with their L0 lines. */
export function renderTree(graph: GraphStore, opts: { includeArchived?: boolean; open?: Set<string> } = {}): string[] {
	const lines: string[] = [];
	const walk = (parentId: string | null, depth: number) => {
		for (const n of graph.children(parentId)) {
			if (n.status === "archived" && !opts.includeArchived) continue;
			const mark = opts.open?.has(n.id) ? "▶ " : "- ";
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
	ready: ReadyTask[];
	tasksNote?: string;
	/** Recent changes of the automatic session management, one line each (newest first). */
	changes?: string[];
	/** Folders with sessions the user started outside any node (lifecycle discover). */
	untracked?: { cwd: string; paths: string[]; tools: string[] }[];
	/** Node ids whose session is running in herdr right now (undefined: unknown, herdr not reachable). */
	open?: Set<string>;
}

/** The hub's system-prompt section: map of all active nodes (L0), what runs, ready tasks. */
export function buildHubMap({ graph, ready, tasksNote, changes = [], untracked = [], open }: HubMapInput): string {
	const tree = renderTree(graph, { open });
	const archived = graph.listNodes({ status: "archived" }).filter((n) => !n.merged_into);
	const out: string[] = [
		"You are the hub of a graph of work sessions (nodes). Each node is its own pi session in its own folder, with its",
		"own context: coding repos, writing, planning, life areas. You keep the overview and move information between",
		"them; you see only this map and what nodes tell you, not their conversations.",
		"Answer overview questions yourself. Act instead of telling the user to type commands:",
		"- a question or a task for a node: node_send (its session runs in herdr and answers; the message stays in that",
		"  session, so the user sees it there). A node that is busy or where the user is typing is not interrupted.",
		"- knowledge a node should have, for later (a study, a decision, results from elsewhere): node_note; the node",
		"  gets it at its next turn. Point to files and say what they mean for that node.",
		"- the user wants to work in a node themselves: session_open (it opens in herdr; the user picks it in the herdr",
		"  app, on the desktop or the phone). When a back-and-forth with one node gets long, suggest that.",
		"- work that fits no node: node_create first (with the project folder as cwd).",
		"Never pass content of private nodes to a non-private node. Do not pretend to have done work inside a node.",
		"Sessions are kept tidy without asking: two nodes of the same folder are merged, a node's several sessions are",
		"merged into one with a briefing once they have been quiet for a while, and sessions started outside the hub are",
		"noticed. Nothing is deleted. graph_changes lists such changes, graph_undo reverts one when the user asks,",
		"node_restore brings an archived node back.",
		"Deliberate repairs (move a node to another parent, change its privacy, point it at another folder, hand past",
		`sessions to another node, force a summary refresh) go through \`${ADMIN} help\` in the shell; each change is`,
		"recorded and undoable.",
		"",
		"## Nodes" + (open ? " (▶ = session running in herdr)" : ""),
		...(tree.length ? tree : ["(no nodes yet)"]),
		...(archived.length ? [`Archived: ${archived.slice(0, 40).map((n) => n.slug).join(", ")}${archived.length > 40 ? ` … (${archived.length - 40} more)` : ""}`] : []),
		...(changes.length ? ["", "## Recent graph changes", ...changes.map((c) => `- ${c}`)] : []),
		...(untracked.length
			? [
					"",
					"## Sessions outside any node",
					"The user started these in folders the graph does not know. Mention them when relevant; node_create adds one.",
					...untracked.slice(0, 10).map((u) => `- ${u.cwd}: ${u.paths.length} session(s), ${u.tools.map((t) => (t === "claude" ? "Claude Code" : t)).join(", ")}`),
				]
			: []),
		"",
		"## Tasks",
		`Org files, one per node: ${hubPaths.tasks()}/<slug>.org (e.g. ${taskFile("<slug>")}); the user edits them in Emacs.`,
		"Read and change them with your file tools; a node reads its own. One task = a heading with TODO/NEXT/WAITING/DONE/CANCELLED,",
		"a :PROPERTIES: drawer with a unique :ID: and :CREATED:, optional :BLOCKED_BY: ids (also from other nodes' files), and a body:",
		"Goal (one paragraph), Done when (checkboxes someone else can verify), optional Context. Without goal or checks it is a draft",
		"(tag :draft:): complete it with the user, never replace their words. Change only the lines you mean to change.",
		"Cross-project work: put the task in the file of the node that does it and say so in node_send or node_note.",
		"",
		"Ready (TODO/NEXT, no open blockers or child tasks):",
		...(ready.length ? ready.slice(0, 30).map((t) => `- ${t.id ?? "(no id)"} ${t.title} @${t.owner}${t.due ? ` due ${t.due}` : ""}${t.draft ? " (draft)" : ""}`) : [tasksNote ?? "(none)"]),
		...(ready.length > 30 ? [`… and ${ready.length - 30} more (/ready)`] : []),
	];
	return out.join("\n");
}
