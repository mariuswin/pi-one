/**
 * Deliberate graph repairs: move a node, change its privacy, move its folder, hand past sessions
 * to another node, force a summary refresh. Used by bin/pi-one-admin.ts against the live graph.
 *
 * Every repair is one short write transaction that changes rows and records a lifecycle_event
 * (auto = 0) with the data to undo it, so /changes lists it and /undo (or `pi-one-admin undo`)
 * reverts it. Session files are never touched. Nothing here reads or returns summary, brief or
 * session content: results and descriptions carry ids, slugs, paths and flags only.
 */
import { existsSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { GraphStore } from "../graph/store.ts";
import type { LifecycleEventRow, NodeRow, RepairAction } from "../graph/types.ts";
import { privateByPath, real, within } from "../policy/access.ts";

export class RepairError extends Error {}

export const REPAIR_ACTIONS: readonly RepairAction[] = ["reparent", "privacy", "move_cwd", "reassign", "stale"];
export const isRepair = (a: string): a is RepairAction => (REPAIR_ACTIONS as readonly string[]).includes(a);

/** Summary timestamps of a node before it was marked stale. */
interface StaleMark {
	id: string;
	summaryAt: string | null;
	lastActive: string | null;
}

interface ReparentUndo {
	from: string | null;
	stale: StaleMark[];
}
interface PrivacyUndo {
	from: number;
	stale: StaleMark[];
}
interface MoveCwdUndo {
	from: string | null;
	grants: { from: string; to: string }[];
}
interface ReassignUndo {
	sessions: { path: string; adopted: number }[];
}
interface StaleUndo {
	stale: StaleMark[];
}

/**
 * Marks summaries stale so the next lifecycle pass rewrites them, with the model class the node
 * has now (a node that became private gets summaries from the private model, and summaries written
 * while it was private are not kept once it is public). A node without activity gets its creation
 * time as last activity, so the staleness check (summary_at < last_active) sees it.
 */
function markStale(graph: GraphStore, nodes: NodeRow[]): StaleMark[] {
	return nodes.map((n) => {
		graph.updateNode(n.id, { summaryAt: null, lastActive: n.last_active ?? n.created_at });
		return { id: n.id, summaryAt: n.summary_at, lastActive: n.last_active };
	});
}

function unmarkStale(graph: GraphStore, marks: StaleMark[]): void {
	for (const m of marks) {
		if (!graph.getNode(m.id)) continue;
		graph.db.prepare("UPDATE node SET summary_at = ?, last_active = ? WHERE id = ?").run(m.summaryAt, m.lastActive, m.id);
	}
}

/** The node and its descendants whose effective privacy differs between two snapshots. */
function privacyFlips(before: Map<string, boolean>, graph: GraphStore, ids: string[]): NodeRow[] {
	return ids.filter((id) => before.get(id) !== graph.isPrivate(id)).map((id) => graph.requireNode(id));
}

const subtree = (graph: GraphStore, n: NodeRow) => [n.id, ...graph.descendants(n.id).map((d) => d.id)];
const snapshotPrivacy = (graph: GraphStore, ids: string[]) => new Map(ids.map((id) => [id, graph.isPrivate(id)]));

function record(graph: GraphStore, action: RepairAction, node: NodeRow, reason: string, undo: unknown, other?: NodeRow | null): LifecycleEventRow {
	return graph.addLifecycleEvent({ action, nodeId: node.id, otherId: other?.id ?? null, reason, undo, auto: false });
}

function liveNode(graph: GraphStore, slug: string): NodeRow {
	const n = graph.getBySlug(slug);
	if (!n) throw new RepairError(`No node with slug "${slug}".`);
	return n;
}

/** Moves a node (with its subtree) under another parent; null = top level. */
export function reparent(graph: GraphStore, slug: string, parentSlug: string | null): LifecycleEventRow {
	return graph.tx(() => {
		const n = liveNode(graph, slug);
		const parent = parentSlug ? liveNode(graph, parentSlug) : null;
		if ((parent?.id ?? null) === n.parent_id) throw new RepairError(`${n.slug} already is ${parent ? `under ${parent.slug}` : "at the top level"}.`);
		if (parent?.status === "archived") throw new RepairError(`${parent.slug} is archived; restore it first.`);
		const ids = subtree(graph, n);
		const before = snapshotPrivacy(graph, ids);
		const from = n.parent_id;
		graph.setParent(n.id, parent?.id ?? null); // checks for cycles
		const flipped = privacyFlips(before, graph, ids);
		const stale = markStale(graph, flipped);
		const reason = `moved ${from ? `from ${graph.getNode(from)?.slug ?? from}` : "from the top level"}${flipped.length ? `; privacy changed for ${flipped.length} node(s)` : ""}`;
		return record(graph, "reparent", n, reason, { from, stale } satisfies ReparentUndo, parent);
	});
}

/** Sets or clears a node's own private flag. Descendants inherit it. */
export function setPrivacy(graph: GraphStore, slug: string, makePrivate: boolean, opts: { force?: boolean } = {}): LifecycleEventRow {
	return graph.tx(() => {
		const n = liveNode(graph, slug);
		const privAncestor = graph.ancestors(n.id).find((a) => a.private === 1);
		if (!makePrivate && privAncestor) throw new RepairError(`${n.slug} inherits privacy from ${privAncestor.slug}; change that node, or move ${n.slug} out with reparent.`);
		if ((n.private === 1) === makePrivate) throw new RepairError(`${n.slug} is already ${makePrivate ? "private" : "not marked private"}.`);
		if (!makePrivate) {
			if (n.cwd && privateByPath(n.cwd) && !opts.force) {
				throw new RepairError(`${n.slug} works in a private folder (${n.cwd}); making it public would let external models read it. Use --force if that is intended.`);
			}
		}
		const ids = subtree(graph, n);
		const before = snapshotPrivacy(graph, ids);
		graph.updateNode(n.id, { private: makePrivate });
		const flipped = privacyFlips(before, graph, ids);
		const stale = markStale(graph, flipped);
		return record(graph, "privacy", n, `${makePrivate ? "made private" : "made public"}; summaries of ${flipped.length} node(s) marked stale`, { from: n.private, stale } satisfies PrivacyUndo);
	});
}

/** Points a node at another folder; its own grants inside the old folder move along. */
export function moveCwd(graph: GraphStore, slug: string, dir: string, opts: { force?: boolean } = {}): LifecycleEventRow {
	const target = resolve(dir);
	if (!existsSync(target) || !statSync(target).isDirectory()) throw new RepairError(`${target} is not an existing folder.`);
	const to = real(target);
	return graph.tx(() => {
		const n = liveNode(graph, slug);
		if (n.cwd && real(n.cwd) === to) throw new RepairError(`${n.slug} already works in ${to}.`);
		const other = graph.nodeByCwd(to);
		if (other && other.id !== n.id) throw new RepairError(`${other.slug} already works in ${to}; the session management would merge the two. Move or archive ${other.slug} first.`);
		if (!graph.isPrivate(n.id) && privateByPath(to) && !opts.force) {
			throw new RepairError(`${to} is a private folder and ${n.slug} is not private. Run privacy ${n.slug} --private first (or use --force).`);
		}
		const grants: { from: string; to: string }[] = [];
		if (n.cwd) {
			const old = resolve(n.cwd);
			for (const g of graph.ownGrants(n.id)) {
				if (g.path !== old && !within(g.path, old)) continue;
				const moved = join(to, relative(old, g.path));
				if (graph.ownGrants(n.id).some((x) => x.path === moved)) continue;
				graph.moveGrant(n.id, g.path, moved);
				grants.push({ from: g.path, to: moved });
			}
		}
		graph.updateNode(n.id, { cwd: to });
		return record(graph, "move_cwd", n, `folder ${n.cwd ?? "(none)"} → ${to}${grants.length ? `; ${grants.length} grant(s) moved` : ""}`, { from: n.cwd, grants } satisfies MoveCwdUndo);
	});
}

/**
 * Hands past sessions (session_source rows, by session id or path) from one node to another. They
 * arrive as readable past sessions, never as the live session. The live session of the source node
 * cannot be moved, and sessions of a private node never go to a non-private one.
 */
export function reassignSessions(graph: GraphStore, fromSlug: string, toSlug: string, sessions: string[]): LifecycleEventRow {
	if (!sessions.length) throw new RepairError("Name at least one session (--session <id or path>).");
	return graph.tx(() => {
		const from = liveNode(graph, fromSlug);
		const to = liveNode(graph, toSlug);
		if (from.id === to.id) throw new RepairError("Source and target are the same node.");
		if (graph.isPrivate(from.id) && !graph.isPrivate(to.id)) throw new RepairError(`${from.slug} is private and ${to.slug} is not; its sessions cannot move there.`);
		const own = graph.sessionSources(from.id);
		const moved: { path: string; adopted: number }[] = [];
		for (const s of sessions) {
			const rows = own.filter((r) => r.session_id === s || r.path === s);
			if (rows.length !== 1) throw new RepairError(rows.length ? `"${s}" matches ${rows.length} sessions of ${from.slug}; use the path.` : `${from.slug} has no past session "${s}".`);
			const row = rows[0]!;
			if (row.adopted === 1 || row.path === from.session_file) throw new RepairError(`"${s}" is the live session of ${from.slug}; it cannot be moved.`);
			if (moved.some((m) => m.path === row.path)) continue;
			graph.setSessionSourceNode(row.path, to.id, 0);
			moved.push({ path: row.path, adopted: row.adopted });
		}
		return record(graph, "reassign", to, `${moved.length} past session(s) from ${from.slug}`, { sessions: moved } satisfies ReassignUndo, from);
	});
}

/** Forces a summary refresh of one node on the next lifecycle pass. */
export function staleSummaries(graph: GraphStore, slug: string): LifecycleEventRow {
	return graph.tx(() => {
		const n = liveNode(graph, slug);
		const stale = markStale(graph, [n]);
		return record(graph, "stale", n, "summary refresh requested", { stale } satisfies StaleUndo);
	});
}

/** Reverts the row changes of a repair event (inside the caller's transaction). */
export function undoRepair(graph: GraphStore, e: LifecycleEventRow): void {
	const node = graph.requireNode(e.node_id);
	switch (e.action) {
		case "reparent": {
			const u = JSON.parse(e.undo) as ReparentUndo;
			graph.setParent(node.id, u.from && graph.getNode(u.from) ? u.from : null);
			unmarkStale(graph, u.stale);
			break;
		}
		case "privacy": {
			const u = JSON.parse(e.undo) as PrivacyUndo;
			graph.updateNode(node.id, { private: u.from === 1 });
			unmarkStale(graph, u.stale);
			break;
		}
		case "move_cwd": {
			const u = JSON.parse(e.undo) as MoveCwdUndo;
			for (const g of u.grants) graph.moveGrant(node.id, g.to, g.from);
			graph.updateNode(node.id, { cwd: u.from });
			break;
		}
		case "reassign": {
			const u = JSON.parse(e.undo) as ReassignUndo;
			if (!e.other_id) throw new RepairError(`Change ${e.id} has no source node.`);
			for (const s of u.sessions) graph.setSessionSourceNode(s.path, e.other_id, s.adopted);
			break;
		}
		case "stale": {
			unmarkStale(graph, (JSON.parse(e.undo) as StaleUndo).stale);
			break;
		}
		default:
			throw new RepairError(`${e.action} is not a repair.`);
	}
}

/** Undoes one repair on its own (no running hub needed). Later changes on the same nodes go first. */
export function undoRepairById(graph: GraphStore, id: string): LifecycleEventRow {
	return graph.tx(() => {
		const e = graph.getLifecycleEvent(id);
		if (!e) throw new RepairError(`Unknown change ${id}.`);
		if (!isRepair(e.action)) throw new RepairError(`${id} is an automatic ${e.action}; undo it with /undo ${id} in the hub.`);
		if (e.undone_at) throw new RepairError(`Change ${id} was already undone.`);
		const later = graph.lifecycleEventsAfter(e.id, [e.node_id, e.other_id].filter((x): x is string => !!x))[0];
		if (later) throw new RepairError(`Undo the later change ${later.id} (${later.action}) first.`);
		undoRepair(graph, e);
		graph.markUndone(e.id);
		return graph.getLifecycleEvent(id)!;
	});
}

/** One line for a repair event: slugs and the recorded reason only. */
export function describeRepair(graph: GraphStore, e: LifecycleEventRow): string {
	const slug = (id: string | null) => (id ? (graph.getNode(id)?.slug ?? id) : "?");
	const n = slug(e.node_id);
	switch (e.action) {
		case "reparent":
			return `${n} moved under ${e.other_id ? slug(e.other_id) : "the top level"} (${e.reason})`;
		case "privacy":
			return `${n}: ${e.reason}`;
		case "move_cwd":
			return `${n}: ${e.reason}`;
		case "reassign":
			return `${n} took over ${e.reason}`;
		case "stale":
			return `${n}: ${e.reason}`;
		default:
			return `${n}: ${e.action}`;
	}
}
