/**
 * Deliberate graph repairs: move a node, change its privacy (and kind or model class), move its
 * folder, hand past sessions to another node, force a summary refresh, rename a node's slug. Used by bin/pi-one-admin.ts against the live graph.
 *
 * Every repair is one short write transaction that changes rows and records a lifecycle_event
 * (auto = 0) with the data to undo it, so /changes lists it and /undo (or `pi-one-admin undo`)
 * reverts it. Session files are never touched (rename moves the files named by slug: the hub
 * workspace folder and the task view; see renameNode). Nothing here returns summary, brief or session
 * content: results and descriptions carry ids, slugs, paths, flags and counts only. The one reader
 * of session text, classifySessions, matches patterns locally and returns hit counts.
 */
import { existsSync, renameSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { type GraphStore, SLUG_RE } from "../graph/store.ts";
import { BUILTIN_KINDS, type LifecycleEventRow, type ModelClass, type NodeRow, type RepairAction } from "../graph/types.ts";
import { readTranscript } from "../import/sessions.ts";
import { privateByPath, real, within, workspaceOf } from "../policy/access.ts";
import { loadKinds } from "../runtime/kinds.ts";
import { viewFiles } from "../tasks/views.ts";

export class RepairError extends Error {}

export const REPAIR_ACTIONS: readonly RepairAction[] = ["reparent", "privacy", "move_cwd", "reassign", "stale", "rename"];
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
	/** Previous kind and model class, when the change set them (absent in older events). */
	kind?: string;
	modelClass?: ModelClass;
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
export interface RenameUndo {
	from: string;
	to: string;
	/** Files and folders named by slug that moved along (workspace folder, task view, its snapshot). */
	moves: { from: string; to: string }[];
	/** Nodes whose folder was inside the moved workspace. */
	cwds: { id: string; from: string; to: string }[];
	/** Grants (of any node) on paths inside the moved workspace. */
	grants: { id: string; from: string; to: string }[];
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

export const MODEL_CLASSES: readonly ModelClass[] = ["strong", "medium", "cheap"];

/** Kinds a node may have: the built-in ones and the templates in the package and ~/.pi/hub/kinds. */
export function knownKinds(): string[] {
	return [...new Set<string>([...BUILTIN_KINDS, ...loadKinds().keys()])].sort();
}

/**
 * Sets or clears a node's own private flag (descendants inherit it) and/or its kind and model
 * class, in one recorded change. makePrivate null keeps the flag. A private node runs on the
 * `private` class whatever its model class says; the class counts again if it becomes public.
 */
export function setPrivacy(
	graph: GraphStore,
	slug: string,
	makePrivate: boolean | null,
	opts: { force?: boolean; kind?: string; modelClass?: ModelClass } = {},
): LifecycleEventRow {
	if (opts.kind !== undefined && !knownKinds().includes(opts.kind)) throw new RepairError(`Unknown kind "${opts.kind}" (known: ${knownKinds().join(", ")}).`);
	if (opts.modelClass !== undefined && !MODEL_CLASSES.includes(opts.modelClass)) throw new RepairError(`Unknown model class "${opts.modelClass}" (one of ${MODEL_CLASSES.join(", ")}; private nodes use the private class anyway).`);
	return graph.tx(() => {
		const n = liveNode(graph, slug);
		const flag = makePrivate !== null && (n.private === 1) !== makePrivate;
		const kind = opts.kind !== undefined && opts.kind !== n.kind;
		const cls = opts.modelClass !== undefined && opts.modelClass !== n.model_class;
		if (makePrivate === false) {
			const privAncestor = graph.ancestors(n.id).find((a) => a.private === 1);
			if (privAncestor) throw new RepairError(`${n.slug} inherits privacy from ${privAncestor.slug}; change that node, or move ${n.slug} out with reparent.`);
		}
		if (!flag && !kind && !cls) {
			if (makePrivate === null && opts.kind === undefined && opts.modelClass === undefined) throw new RepairError("Nothing to change.");
			throw new RepairError(`${n.slug} is already ${[makePrivate !== null ? (makePrivate ? "private" : "not marked private") : "", opts.kind !== undefined ? `of kind ${n.kind}` : "", opts.modelClass !== undefined ? `on the ${n.model_class} class` : ""].filter(Boolean).join(", ")}.`);
		}
		if (flag && !makePrivate && n.cwd && privateByPath(n.cwd) && !opts.force) {
			throw new RepairError(`${n.slug} works in a private folder (${n.cwd}); making it public would let external models read it. Use --force if that is intended.`);
		}
		const ids = subtree(graph, n);
		const before = snapshotPrivacy(graph, ids);
		graph.updateNode(n.id, { private: flag ? makePrivate! : undefined, kind: kind ? opts.kind : undefined, modelClass: cls ? opts.modelClass : undefined });
		const flipped = privacyFlips(before, graph, ids);
		const stale = markStale(graph, flipped);
		const what = [
			flag ? (makePrivate ? "made private" : "made public") : "",
			kind ? `kind ${n.kind} → ${opts.kind}` : "",
			cls ? `model class ${n.model_class} → ${opts.modelClass}` : "",
			flag ? `summaries of ${flipped.length} node(s) marked stale` : "",
		].filter(Boolean);
		const undo: PrivacyUndo = { from: n.private, stale, ...(kind ? { kind: n.kind } : {}), ...(cls ? { modelClass: n.model_class } : {}) };
		return record(graph, "privacy", n, what.join("; "), undo);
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

export type SessionVerdict = "topic" | "mixed" | "other" | "none" | "unreadable";

export interface SessionClass {
	sessionId: string | null;
	path: string;
	tool: "pi" | "claude";
	/** The node's live session (never moved). */
	live: boolean;
	verdict: SessionVerdict;
	/** Messages that match a topic pattern / an other-topic pattern. Counts only, never text. */
	topicHits: number;
	otherHits: number;
	messages: number;
}

/**
 * Patterns are case-insensitive regular expressions that match whole words: "ETF" matches "etf"
 * but neither "ETFs" (write "ETFs?") nor the inside of "getField".
 */
export function wordPattern(p: string): RegExp {
	try {
		return new RegExp(`(?<![\\p{L}\\p{N}_])(?:${p})(?![\\p{L}\\p{N}_])`, "iu");
	} catch (e) {
		throw new RepairError(`Bad pattern "${p}": ${(e as Error).message}`);
	}
}

/**
 * Sorts a node's sessions by topic, reading the user and assistant text of each session file
 * locally (tool calls, tool output and file metadata such as the folder are left out). A session
 * is "topic" when only topic patterns match, "mixed" when topic and other patterns both match,
 * "other" when only other patterns match. Returns ids, paths and counts; never the matched text.
 */
export function classifySessions(graph: GraphStore, slug: string, match: string[], other: string[] = []): SessionClass[] {
	if (!match.length) throw new RepairError("Give at least one topic pattern (--match).");
	const topic = match.map(wordPattern);
	const rest = other.map(wordPattern);
	const n = liveNode(graph, slug);
	return graph.sessionSources(n.id).map((s) => {
		const live = s.adopted === 1 || s.path === n.session_file;
		const base = { sessionId: s.session_id, path: s.path, tool: s.tool, live };
		if (!existsSync(s.path)) return { ...base, verdict: "unreadable" as const, topicHits: 0, otherHits: 0, messages: 0 };
		const lines = readTranscript(s.path, s.tool);
		let topicHits = 0;
		let otherHits = 0;
		for (const l of lines) {
			if (topic.some((r) => r.test(l.text))) topicHits++;
			if (rest.some((r) => r.test(l.text))) otherHits++;
		}
		const verdict: SessionVerdict = topicHits && otherHits ? "mixed" : topicHits ? "topic" : otherHits ? "other" : "none";
		return { ...base, verdict, topicHits, otherHits, messages: lines.length };
	});
}

/** Renames files in order; on a failure the ones already moved go back and the error is rethrown. */
function moveAll(moves: { from: string; to: string }[]): void {
	const done: { from: string; to: string }[] = [];
	try {
		for (const m of moves) {
			renameSync(m.from, m.to);
			done.push(m);
		}
	} catch (e) {
		for (const m of done.reverse()) renameSync(m.to, m.from);
		throw new RepairError(`Could not move ${moves[done.length]?.from}: ${(e as Error).message}`);
	}
}

const swap = (xs: { from: string; to: string }[]) => xs.map((x) => ({ ...x, from: x.to, to: x.from }));

/** The checks of renameNode without changing anything: the node, the new slug's format and that it is free. */
export function checkRename(graph: GraphStore, slug: string, newSlug: string): NodeRow {
	const n = liveNode(graph, slug);
	if (newSlug === n.slug) throw new RepairError(`${n.slug} already has that slug.`);
	if (!SLUG_RE.test(newSlug)) throw new RepairError(`"${newSlug}" is not a valid slug: lowercase letters, digits and dashes, starting with a letter or digit.`);
	const other = graph.getBySlug(newSlug);
	if (other) throw new RepairError(`The slug "${newSlug}" is taken by ${other.status === "archived" ? "an archived node" : "another node"} (${other.id}).`);
	for (const [from, to] of [[workspaceOf(n.slug), workspaceOf(newSlug)], [viewFiles(graph, n.slug).view, viewFiles(graph, newSlug).view], [viewFiles(graph, n.slug).snapshot, viewFiles(graph, newSlug).snapshot]] as const) {
		if (existsSync(from) && existsSync(to)) throw new RepairError(`${to} exists already; move it away first.`);
	}
	return n;
}

/**
 * Gives a node a new slug; its id, sessions, items and history stay (they are keyed by id or path).
 * What is named by slug moves along in the same change: the hub workspace folder
 * (~/.pi/hub/nodes/<slug>, with every node folder and grant inside it), the task view
 * (<vault>/Tasks/<slug>.md or ~/.pi/hub/views/<slug>.md) and its snapshot. The tasks' owner label
 * (node:<slug> in Beads) is not in this database; the caller renames it (TaskService.renameOwner).
 */
export function renameNode(graph: GraphStore, slug: string, newSlug: string): LifecycleEventRow {
	return graph.tx(() => {
		const n = checkRename(graph, slug, newSlug);
		const oldWs = workspaceOf(n.slug);
		const newWs = workspaceOf(newSlug);
		const moves: { from: string; to: string }[] = [];
		const cwds: RenameUndo["cwds"] = [];
		const grants: RenameUndo["grants"] = [];
		if (existsSync(oldWs)) {
			moves.push({ from: oldWs, to: newWs });
			const inWs = (p: string) => p === oldWs || within(p, oldWs);
			const moved = (p: string) => join(newWs, relative(oldWs, p));
			for (const o of graph.listNodes({})) {
				if (o.cwd && inWs(resolve(o.cwd))) {
					cwds.push({ id: o.id, from: o.cwd, to: moved(resolve(o.cwd)) });
					graph.updateNode(o.id, { cwd: moved(resolve(o.cwd)) });
				}
				for (const g of graph.ownGrants(o.id)) {
					if (!inWs(g.path)) continue;
					graph.moveGrant(o.id, g.path, moved(g.path));
					grants.push({ id: o.id, from: g.path, to: moved(g.path) });
				}
			}
		}
		const [a, b] = [viewFiles(graph, n.slug), viewFiles(graph, newSlug)];
		if (existsSync(a.view)) moves.push({ from: a.view, to: b.view });
		if (existsSync(a.snapshot)) moves.push({ from: a.snapshot, to: b.snapshot });
		graph.setSlug(n.id, newSlug);
		const parts = [`renamed ${n.slug} → ${newSlug}`, existsSync(oldWs) ? "workspace folder moved" : "", cwds.length ? `${cwds.length} node folder(s) updated` : "", existsSync(a.view) ? "task view moved" : ""];
		const e = record(graph, "rename", graph.requireNode(n.id), parts.filter(Boolean).join("; "), { from: n.slug, to: newSlug, moves, cwds, grants } satisfies RenameUndo);
		moveAll(moves); // last: if it fails, the transaction rolls back and nothing moved
		return e;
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
			graph.updateNode(node.id, { private: u.from === 1, kind: u.kind, modelClass: u.modelClass });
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
		case "rename": {
			const u = JSON.parse(e.undo) as RenameUndo;
			if (node.slug !== u.to) throw new RepairError(`${node.slug} is no longer called ${u.to}.`);
			const taken = graph.getBySlug(u.from);
			if (taken) throw new RepairError(`The slug "${u.from}" is used by another node now (${taken.id}).`);
			const back = swap(u.moves).filter((m) => existsSync(m.from));
			for (const m of back) if (existsSync(m.to)) throw new RepairError(`${m.to} exists again; move it away first.`);
			graph.setSlug(node.id, u.from);
			for (const g of u.grants) if (graph.ownGrants(g.id).some((x) => x.path === g.to)) graph.moveGrant(g.id, g.to, g.from);
			for (const c of u.cwds) if (graph.getNode(c.id)?.cwd === c.to) graph.updateNode(c.id, { cwd: c.from });
			moveAll(back.reverse());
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
		case "rename":
			return `${n}: ${e.reason}`;
		default:
			return `${n}: ${e.action}`;
	}
}
