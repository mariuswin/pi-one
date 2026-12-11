/**
 * Automatic session management: keeps the graph of node sessions small and current without the
 * user managing sessions by hand.
 *
 * - summaries: refreshed after every node turn that is not part of an ongoing focus (node_send,
 *   delegations), and when the user leaves a focused node;
 * - split: a session that mixes clearly separate projects gets one child node per project;
 * - compact: a session that grew past a size limit is rotated: a handover brief starts a fresh
 *   session, the old one stays readable through past_sessions;
 * - dormant / archive: nodes without activity get these statuses;
 * - merge: two nodes for the same folder, or topic nodes that cover the same work, become one.
 *
 * Invariants: session files are never written, moved or deleted here (only graph rows change);
 * private and non-private nodes are never merged and private content goes only to the `private`
 * model class; every action is recorded in lifecycle_event with what is needed to undo it.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { GraphStore } from "../graph/store.ts";
import type { LifecycleEventRow, NodeRow, NodeStatus } from "../graph/types.ts";
import type { Hub } from "../hub.ts";
import { readPiSession } from "../import/sessions.ts";
import { describeRepair, isRepair, undoRepair } from "./repair.ts";
import { logEvent } from "../log.ts";
import { hubDir } from "../paths.ts";
import { tooBroad, within } from "../policy/access.ts";
import { type Topic, writeBrief } from "../runtime/summaries.ts";
import { BdMissingError } from "../tasks/bd.ts";

export interface LifecycleConfig {
	/** false: only summaries are refreshed; nothing is split, compacted, merged or archived. */
	auto: boolean;
	dormantDays: number;
	archiveDays: number;
	/** Rotate a node session when its context reaches this many tokens … */
	compactTokens: number;
	/** … or this share (percent) of the model's context window. */
	compactPercent: number;
	split: boolean;
	/** A session must have at least this many messages before a split is considered. */
	splitMinMessages: number;
	merge: boolean;
	/** Ask a model which topic nodes cover the same work (at most every `semanticMergeHours`). */
	semanticMerge: boolean;
	semanticMergeHours: number;
	sweepMinutes: number;
	/** The sweep leaves nodes alone that were active in the last `idleMinutes`. */
	idleMinutes: number;
}

export const DEFAULT_LIFECYCLE: LifecycleConfig = {
	auto: true,
	dormantDays: 14,
	archiveDays: 90,
	compactTokens: 100_000,
	compactPercent: 60,
	split: true,
	splitMinMessages: 30,
	merge: true,
	semanticMerge: true,
	semanticMergeHours: 24,
	sweepMinutes: 30,
	idleMinutes: 10,
};

export const lifecyclePath = () => join(hubDir(), "lifecycle.json");

/** ~/.pi/hub/lifecycle.json overrides the defaults key by key. */
export function loadLifecycleConfig(path = lifecyclePath()): LifecycleConfig {
	if (!existsSync(path)) return { ...DEFAULT_LIFECYCLE };
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<LifecycleConfig>;
		const out = { ...DEFAULT_LIFECYCLE };
		for (const k of Object.keys(DEFAULT_LIFECYCLE) as (keyof LifecycleConfig)[]) {
			if (raw[k] !== undefined && typeof raw[k] === typeof DEFAULT_LIFECYCLE[k]) (out as Record<string, unknown>)[k] = raw[k];
		}
		return out;
	} catch {
		return { ...DEFAULT_LIFECYCLE };
	}
}

const DAY = 86_400_000;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const firstSentence = (s: string) => clip((/^.*?[.!?](\s|$)/.exec(s)?.[0] ?? s).trim(), 160);

/** How a session file became a readable source of a node, so that undo can restore the row. */
interface RetiredSession {
	path: string;
	created: boolean;
	prevNode?: string;
	prevAdopted?: number;
}

interface MergeUndo {
	loserStatus: NodeStatus;
	loserSessionFile: string | null;
	retired?: RetiredSession;
	sources: { path: string; adopted: number }[];
	children: string[];
	items: string[];
	grants: string[];
	briefAdded: string;
}

interface SplitUndo {
	children: string[];
	sessionFile: string | null;
}

interface CompactUndo {
	sessionFile: string;
	retired?: RetiredSession;
	prevBrief: string | null;
	prevTokens: number;
}

export class Lifecycle {
	/** Node ids that automatic actions must not touch right now (the focused node). Set by the UI. */
	protect: () => (string | undefined)[] = () => [];
	private queue: Promise<unknown> = Promise.resolve();

	constructor(private readonly hub: Hub) {}

	private get graph() {
		return this.hub.graph;
	}

	config(): LifecycleConfig {
		return loadLifecycleConfig();
	}

	isProtected(id: string): boolean {
		return this.protect().includes(id) || this.hub.runtime?.activeNodeId === id;
	}

	/** The summary is older than the node's last turn. */
	isStale(n: NodeRow): boolean {
		return !!n.last_active && (!n.summary_at || n.summary_at < n.last_active);
	}

	/** Last sign of life: own turns, imported sessions, creation. */
	lastSeen(n: NodeRow): number {
		const times = [n.last_active, n.created_at, ...this.graph.sessionSources(n.id).map((s) => s.updated_at)]
			.filter((t): t is string => !!t)
			.map((t) => Date.parse(t))
			.filter((t) => !Number.isNaN(t));
		return Math.max(0, ...times);
	}

	/** Runs background work one at a time; errors are logged, never thrown. */
	enqueue<T>(label: string, fn: () => Promise<T>): Promise<T | undefined> {
		const run = () =>
			fn().catch((e: Error) => {
				logEvent("lifecycle", { action: "failed", task: label, error: e.message });
				return undefined;
			});
		const p = this.queue.then(run, run);
		this.queue = p;
		return p;
	}

	/** Resolves when all queued background work is done (tests, shutdown). */
	async idle(): Promise<void> {
		let q: Promise<unknown>;
		do {
			q = this.queue;
			await q;
		} while (q !== this.queue);
	}

	/** Hook after a node turn. A focused node is maintained when the user leaves it. */
	afterTurn(node: NodeRow): void {
		if (this.protect().includes(node.id)) return;
		// Let the runtime settle first; the turn's promise resolves before this runs.
		setTimeout(() => void this.enqueue(`maintain ${node.slug}`, () => this.maintainNode(node.id)), 0);
	}

	/** Refreshes a stale summary (and looks for separate projects), then compacts an oversized session. */
	async maintainNode(id: string, opts: { report?: boolean } = {}): Promise<LifecycleEventRow[]> {
		const out: LifecycleEventRow[] = [];
		let node = this.graph.getNode(id);
		if (!node || node.status === "archived" || !this.hub.runtime) return out;
		const cfg = this.config();
		if (this.isStale(node)) {
			const askTopics = cfg.auto && cfg.split && this.canSplit(node) ? cfg.splitMinMessages : undefined;
			const r = await this.hub.summarizeDetailed(id, { topicsMinMessages: askTopics });
			node = r.node;
			if (r.topics && askTopics !== undefined && this.canSplit(node)) out.push(this.split(node, r.topics, "the session mixes separate projects"));
		}
		if (cfg.auto && this.needsCompaction(node, cfg) && !this.isProtected(id)) {
			const e = await this.compact(node);
			if (e) out.push(e);
		}
		if (opts.report !== false) this.report(out);
		return out;
	}

	/** Periodic pass over the whole graph. */
	async sweep(now = Date.now()): Promise<LifecycleEventRow[]> {
		const cfg = this.config();
		const out: LifecycleEventRow[] = [];
		const live = () => this.graph.listNodes({ status: ["active", "dormant"] });
		if (cfg.auto) {
			for (const n of live()) {
				if (this.isProtected(n.id)) continue;
				const age = now - this.lastSeen(n);
				if (n.status === "active" && age > cfg.dormantDays * DAY) {
					out.push(this.setStatus(n, "dormant", `no activity for ${Math.floor(age / DAY)} days`));
				} else if (n.status === "dormant" && age > cfg.archiveDays * DAY && (await this.canArchive(n))) {
					out.push(this.setStatus(n, "archived", `no activity for ${Math.floor(age / DAY)} days`));
				}
			}
			if (cfg.merge) out.push(...this.mergeDuplicates());
			if (cfg.merge && cfg.semanticMerge) out.push(...(await this.semanticMerge(cfg, now)));
		}
		// Summaries of idle nodes (e.g. after a crash) and oversized sessions.
		for (const n of live()) {
			if (this.isProtected(n.id) || (n.last_active && now - Date.parse(n.last_active) < cfg.idleMinutes * 60_000)) continue;
			if (!this.isStale(n) && !(cfg.auto && this.needsCompaction(n, cfg))) continue;
			// One failing model call must not stop the pass or hide what it already changed.
			try {
				out.push(...(await this.maintainNode(n.id, { report: false })));
			} catch (e) {
				logEvent("lifecycle", { action: "failed", task: `maintain ${n.slug}`, error: (e as Error).message });
			}
		}
		this.report(out);
		return out;
	}

	// ------------------------------------------------------------------ status

	setStatus(n: NodeRow, status: NodeStatus, reason: string, auto = true): LifecycleEventRow {
		const action = status === "archived" ? "archive" : status === "dormant" ? "dormant" : "restore";
		this.graph.updateNode(n.id, { status });
		if (status === "archived") this.hub.runtime?.dispose(n.id);
		return this.graph.addLifecycleEvent({ action, nodeId: n.id, reason, undo: { from: n.status }, auto });
	}

	private async canArchive(n: NodeRow): Promise<boolean> {
		if (this.graph.vaultForNode(n.id)) return false;
		if (this.graph.children(n.id).some((c) => c.status !== "archived")) return false;
		try {
			return (await (await this.hub.tasks()).list({ owner: n.slug })).length === 0;
		} catch (e) {
			return e instanceof BdMissingError;
		}
	}

	/** Brings an archived or dormant node back, undoing the action that put it there when possible. */
	restore(n: NodeRow): string {
		if (n.status === "active") return `${n.slug} is active.`;
		const last = this.graph.lifecycleEvents({ nodeId: n.id }).find((e) => e.node_id === n.id && ["archive", "dormant", "merge"].includes(e.action));
		if (last) return this.undo(last.id);
		const e = this.setStatus(n, "active", "restored", false);
		this.graph.updateNode(n.id, { lastActive: new Date().toISOString() });
		this.report([e]);
		return `Restored ${n.slug}.`;
	}

	// ------------------------------------------------------------------ split

	canSplit(n: NodeRow): boolean {
		if (n.kind === "notes" || this.graph.vaultForNode(n.id) || n.merged_into || !n.session_file) return false;
		// One split per session: a split that was undone is not proposed again for the same session.
		return !this.graph
			.lifecycleEvents({ nodeId: n.id, includeUndone: true, limit: 200 })
			.some((e) => e.action === "split" && e.node_id === n.id && (JSON.parse(e.undo) as SplitUndo).sessionFile === n.session_file);
	}

	/** One child node per separate project. The parent keeps its session; children start with a brief. */
	split(n: NodeRow, topics: Topic[], reason: string, auto = true): LifecycleEventRow {
		const now = new Date().toISOString();
		// Not in one transaction: createNode runs its own.
		const children = topics.map((t) => {
			const c = this.hub.createNode({ kind: n.kind, title: t.title, parentId: n.id, cwd: n.cwd });
			this.graph.updateNode(c.id, {
				brief: `This node was split off from "${n.title}" (${n.slug}) on ${now.slice(0, 10)}, whose session covered several projects. Your project:\n${t.summary}`,
				summaryL0: firstSentence(t.summary),
				summaryL1: t.summary,
				summaryAt: now,
			});
			return c.id;
		});
		const undo: SplitUndo = { children, sessionFile: n.session_file };
		const titles = topics.map((t) => t.title).join(", ");
		return this.graph.addLifecycleEvent({ action: "split", nodeId: n.id, reason: `${reason}: ${titles}`, undo, auto });
	}

	// ------------------------------------------------------------------ compact

	needsCompaction(n: NodeRow, cfg = this.config()): boolean {
		if (!n.session_file || !existsSync(n.session_file)) return false;
		if (n.tokens >= cfg.compactTokens) return true;
		const u = this.hub.runtime?.usage(n.id);
		return !!u?.percent && u.percent >= cfg.compactPercent;
	}

	/** Rotates the node's session: brief → fresh session; the old file becomes a past session. */
	async compact(n: NodeRow, auto = true): Promise<LifecycleEventRow | undefined> {
		const rt = this.hub.runtime;
		if (!rt || !n.session_file) return undefined;
		const old = n.session_file;
		const session = await rt.openNode(n.id);
		const cls = this.graph.isPrivate(n.id) ? "private" : "cheap";
		const { model, fallback } = await this.hub.resolveModel(cls);
		if (!model) throw new Error(`No model for class "${cls}"${fallback ? ` (${fallback})` : ""}.`);
		const brief = await writeBrief(await this.hub.modelRuntime(), model, n, session.messages);
		if (!brief) return undefined;
		// A turn that ran meanwhile is not in the brief: try again later.
		const cur = this.graph.getNode(n.id);
		if (!cur || cur.last_active !== n.last_active || cur.session_file !== old || this.isProtected(n.id)) return undefined;
		const tokens = cur.tokens;
		const e = this.graph.tx(() => {
			const retired = this.retire(old, cur, cur.id, `until ${new Date().toISOString().slice(0, 10)}`);
			this.graph.updateNode(cur.id, { sessionFile: null, brief, summaryL2: brief, tokens: 0 });
			const undo: CompactUndo = { sessionFile: old, retired, prevBrief: cur.brief, prevTokens: tokens };
			return this.graph.addLifecycleEvent({ action: "compact", nodeId: cur.id, reason: `context reached ${tokens} tokens`, undo, auto });
		});
		rt.dispose(n.id);
		return e;
	}

	// ------------------------------------------------------------------ merge

	/** Nodes of the same folder (not counting split children, which share their parent's folder). */
	mergeDuplicates(): LifecycleEventRow[] {
		const out: LifecycleEventRow[] = [];
		const byCwd = new Map<string, NodeRow[]>();
		for (const n of this.graph.listNodes({ status: ["active", "dormant"] })) {
			if (!n.cwd || n.kind === "notes" || this.graph.vaultForNode(n.id)) continue;
			const p = n.parent_id ? this.graph.getNode(n.parent_id) : undefined;
			if (p && p.cwd === n.cwd) continue;
			byCwd.set(n.cwd, [...(byCwd.get(n.cwd) ?? []), n]);
		}
		for (const [cwd, group] of byCwd) {
			for (const priv of [false, true]) {
				const same = group.filter((n) => this.graph.isPrivate(n.id) === priv);
				if (same.length < 2) continue;
				const winner = this.best(same);
				for (const loser of same) {
					if (loser.id === winner.id || !this.mergeable(loser, winner)) continue;
					out.push(this.merge(loser, winner, `same folder ${cwd}`));
				}
			}
		}
		return out;
	}

	/** Asks a model (per privacy class) which topic nodes cover the same work. */
	async semanticMerge(cfg: LifecycleConfig, now = Date.now()): Promise<LifecycleEventRow[]> {
		const last = this.graph.getMeta("semantic_merge_at");
		if (last && now - Date.parse(last) < cfg.semanticMergeHours * 3_600_000) return [];
		const ws = join(hubDir(), "nodes");
		const topicNodes = this.graph.listNodes({ status: ["active", "dormant"] }).filter((n) => {
			if (n.kind === "notes" || !n.summary_l0 || !n.cwd || !within(n.cwd, ws)) return false;
			const p = n.parent_id ? this.graph.getNode(n.parent_id) : undefined;
			return !(p && p.cwd === n.cwd);
		});
		const out: LifecycleEventRow[] = [];
		for (const priv of [false, true]) {
			const group = topicNodes.filter((n) => this.graph.isPrivate(n.id) === priv);
			if (group.length < 2) continue;
			const sig = createHash("sha1").update(group.map((n) => `${n.slug}:${n.summary_l0}`).join("\n")).digest("hex");
			const key = `semantic_merge_sig_${priv ? "private" : "normal"}`;
			if (this.graph.getMeta(key) === sig) continue;
			const pairs = await this.askSameWork(group, priv ? "private" : "cheap");
			this.graph.setMeta(key, sig);
			for (const [a, b] of pairs.slice(0, 3)) {
				const na = this.graph.getBySlug(a);
				const nb = this.graph.getBySlug(b);
				if (!na || !nb || !group.some((g) => g.id === na.id) || !group.some((g) => g.id === nb.id)) continue;
				const winner = this.best([na, nb]);
				const loser = winner.id === na.id ? nb : na;
				const cur = [this.graph.getNode(loser.id)!, this.graph.getNode(winner.id)!];
				if (cur.some((c) => c.status === "archived") || !this.mergeable(cur[0]!, cur[1]!)) continue;
				out.push(this.merge(cur[0]!, cur[1]!, "same work (model check)"));
			}
		}
		this.graph.setMeta("semantic_merge_at", new Date(now).toISOString());
		return out;
	}

	private async askSameWork(nodes: NodeRow[], cls: "cheap" | "private"): Promise<[string, string][]> {
		const { model } = await this.hub.resolveModel(cls);
		if (!model) return [];
		const list = nodes.map((n) => `- ${n.slug}: ${n.title} — ${n.summary_l0}`).join("\n");
		const res = await (await this.hub.modelRuntime()).completeSimple(model, {
			systemPrompt:
				'You maintain an index of work sessions. Find pairs of sessions that are about the same piece of work, so that one session would serve both. Different projects that only share a theme are NOT the same work. Reply with JSON only: {"same": [["slug-a", "slug-b"]]}; an empty list when there are none.',
			messages: [{ role: "user", content: list, timestamp: Date.now() }],
		});
		const text = res.content.map((c) => (c.type === "text" ? c.text : "")).join("");
		try {
			const j = JSON.parse(/\{[\s\S]*\}/.exec(text)?.[0] ?? "{}") as { same?: unknown };
			return Array.isArray(j.same) ? j.same.filter((p): p is [string, string] => Array.isArray(p) && p.length === 2 && p.every((x) => typeof x === "string") && p[0] !== p[1]) : [];
		} catch {
			return [];
		}
	}

	/** The node that survives a merge: has a session, was active last, is older. */
	private best(nodes: NodeRow[]): NodeRow {
		return [...nodes].sort(
			(a, b) => Number(!!b.session_file) - Number(!!a.session_file) || this.lastSeen(b) - this.lastSeen(a) || a.created_at.localeCompare(b.created_at),
		)[0]!;
	}

	mergeable(loser: NodeRow, winner: NodeRow): boolean {
		if (loser.id === winner.id || loser.status === "archived" || winner.status === "archived") return false;
		if (this.isProtected(loser.id) || this.graph.vaultForNode(loser.id) || this.graph.vaultForNode(winner.id)) return false;
		if (this.graph.isPrivate(loser.id) !== this.graph.isPrivate(winner.id)) return false;
		if (this.graph.ancestors(loser.id).some((a) => a.id === winner.id) || this.graph.ancestors(winner.id).some((a) => a.id === loser.id)) return false;
		// A merge the user undid is not done again.
		return !this.graph
			.lifecycleEvents({ nodeId: loser.id, includeUndone: true, limit: 200 })
			.some((e) => e.action === "merge" && e.undone_at && [e.node_id, e.other_id].includes(winner.id));
	}

	/**
	 * Merges `loser` into `winner`: its sessions become past sessions of the winner, its child nodes,
	 * items and folder grants move over, the winner's next session gets a note with its summary, and
	 * the loser is archived with merged_into set. Nothing is deleted.
	 */
	merge(loser: NodeRow, winner: NodeRow, reason: string, auto = true): LifecycleEventRow {
		const e = this.graph.tx(() => {
			const retired = loser.session_file ? this.retire(loser.session_file, loser, winner.id, `merged from ${loser.slug}`) : undefined;
			const sources = this.graph
				.sessionSources(loser.id)
				.filter((s) => s.path !== retired?.path)
				.map((s) => ({ path: s.path, adopted: s.adopted }));
			for (const s of sources) this.graph.setSessionSourceNode(s.path, winner.id, 0);
			const children = this.graph.children(loser.id).map((c) => c.id);
			const setParent = this.graph.db.prepare("UPDATE node SET parent_id = ? WHERE id = ?");
			for (const c of children) setParent.run(winner.id, c);
			const items = this.graph.moveItems(loser.id, winner.id);
			const have = new Set(this.graph.effectiveGrants(winner.id).map((g) => g.path));
			const grants: string[] = [];
			const add = (path: string, mode: "ro" | "rw") => {
				if (have.has(path) || path === winner.cwd || tooBroad(path)) return;
				this.graph.grantPath(winner.id, path, mode);
				have.add(path);
				grants.push(path);
			};
			for (const g of this.graph.effectiveGrants(loser.id).filter((g) => g.node_id === loser.id)) add(g.path, g.mode);
			if (loser.cwd && existsSync(loser.cwd)) add(loser.cwd, "rw");
			const briefAdded = `Merged in from "${loser.title}" (${loser.slug}) on ${new Date().toISOString().slice(0, 10)}: ${loser.summary_l1 || loser.summary_l0 || "no summary"}${retired || sources.length ? " Its sessions are listed by past_sessions." : ""}${loser.cwd && loser.cwd !== winner.cwd ? ` Its folder: ${loser.cwd}.` : ""}`;
			this.graph.updateNode(winner.id, { brief: [winner.brief, briefAdded].filter(Boolean).join("\n\n") });
			this.graph.updateNode(loser.id, { status: "archived", mergedInto: winner.id, sessionFile: null });
			const undo: MergeUndo = { loserStatus: loser.status, loserSessionFile: loser.session_file, retired, sources, children, items, grants, briefAdded };
			return this.graph.addLifecycleEvent({ action: "merge", nodeId: loser.id, otherId: winner.id, reason, undo, auto });
		});
		this.hub.runtime?.dispose(loser.id);
		this.hub.runtime?.dispose(winner.id);
		return e;
	}

	/** Registers a session file as a past (not live) session of `toNodeId`. The file is only read. */
	private retire(path: string, owner: NodeRow, toNodeId: string, note: string): RetiredSession | undefined {
		const existing = this.graph.getSessionSource(path);
		if (existing) {
			this.graph.setSessionSourceNode(path, toNodeId, 0);
			return { path, created: false, prevNode: existing.node_id, prevAdopted: existing.adopted };
		}
		// pi writes a session file only once it has a conversation; nothing to keep otherwise.
		const s = existsSync(path) ? readPiSession(path) : undefined;
		if (!s) return undefined;
		this.graph.addSessionSource({
			path,
			tool: "pi",
			session_id: s.info.sessionId ?? null,
			node_id: toNodeId,
			cwd: owner.cwd ?? s.info.cwd,
			title: `${owner.title} (${note})`,
			first_prompt: s.info.firstPrompt ?? null,
			started_at: s.info.startedAt ?? null,
			updated_at: s.info.updatedAt ?? null,
			messages: s.info.messages,
			adopted: 0,
		});
		return { path, created: true };
	}

	private unretire(r: RetiredSession | undefined): void {
		if (!r) return;
		if (r.created) this.graph.removeSessionSource(r.path);
		else this.graph.setSessionSourceNode(r.path, r.prevNode!, r.prevAdopted);
	}

	// ------------------------------------------------------------------ undo and reporting

	/** Undoes one recorded action. Later actions on the same nodes must be undone first. */
	undo(id: string): string {
		const e = this.graph.getLifecycleEvent(id);
		if (!e) throw new Error(`Unknown change ${id}.`);
		if (e.undone_at) throw new Error(`Change ${id} was already undone.`);
		// The node's tasks carry its slug in Beads; pi-one-admin renames that label back first.
		if (e.action === "rename") throw new Error(`Undo a rename with: pi-one-admin undo ${id} (it also hands the node's tasks back).`);
		const later = this.graph.lifecycleEventsAfter(e.id, [e.node_id, e.other_id].filter((x): x is string => !!x))[0];
		if (later) throw new Error(`Undo the later change ${later.id} (${this.describe(later)}) first.`);
		const node = this.graph.requireNode(e.node_id);
		const now = new Date().toISOString();
		this.graph.tx(() => {
			switch (e.action) {
				case "dormant":
				case "archive":
				case "restore": {
					const u = JSON.parse(e.undo) as { from: NodeStatus };
					// Fresh activity, so that the next sweep does not repeat the change at once.
					this.graph.updateNode(node.id, { status: u.from, lastActive: e.action === "restore" ? undefined : now });
					break;
				}
				case "merge": {
					const u = JSON.parse(e.undo) as MergeUndo;
					const winner = this.graph.requireNode(e.other_id!);
					this.unretire(u.retired);
					for (const s of u.sources) this.graph.setSessionSourceNode(s.path, node.id, s.adopted);
					const setParent = this.graph.db.prepare("UPDATE node SET parent_id = ? WHERE id = ?");
					for (const c of u.children) setParent.run(node.id, c);
					this.graph.setItemsNode(u.items, node.id);
					for (const g of u.grants) this.graph.revokePath(winner.id, g);
					const brief = (winner.brief ?? "").replace(u.briefAdded, "").replace(/\n{3,}/g, "\n\n").trim();
					this.graph.updateNode(winner.id, { brief: brief || null });
					this.graph.updateNode(node.id, { status: u.loserStatus, mergedInto: null, sessionFile: u.loserSessionFile, lastActive: now });
					break;
				}
				case "split": {
					const u = JSON.parse(e.undo) as SplitUndo;
					// The children go back into the parent; whatever they did stays readable there.
					for (const cid of u.children) {
						const c = this.graph.getNode(cid);
						if (!c || c.status === "archived") continue;
						if (c.session_file) this.retire(c.session_file, c, node.id, `split child ${c.slug}`);
						for (const s of this.graph.sessionSources(c.id)) this.graph.setSessionSourceNode(s.path, node.id, 0);
						for (const k of this.graph.children(c.id)) this.graph.db.prepare("UPDATE node SET parent_id = ? WHERE id = ?").run(node.id, k.id);
						this.graph.moveItems(c.id, node.id);
						this.graph.updateNode(c.id, { status: "archived", mergedInto: node.id, sessionFile: null });
					}
					break;
				}
				case "compact": {
					const u = JSON.parse(e.undo) as CompactUndo;
					if (node.session_file && node.session_file !== u.sessionFile) this.retire(node.session_file, node, node.id, "after undo of a compaction");
					this.unretire(u.retired);
					this.graph.updateNode(node.id, { sessionFile: u.sessionFile, brief: u.prevBrief, tokens: u.prevTokens });
					break;
				}
				default:
					// Deliberate repairs (bin/pi-one-admin.ts); unknown actions throw instead of being marked undone.
					undoRepair(this.graph, e);
			}
			this.graph.markUndone(e.id);
		});
		this.hub.runtime?.dispose(node.id);
		if (e.other_id) this.hub.runtime?.dispose(e.other_id);
		const text = `Undone: ${this.describe(e)}.`;
		logEvent("lifecycle", { action: "undo", event: e.id, text });
		this.hub.events.emit("graph_changed", { events: [], text });
		return text;
	}

	describe(e: LifecycleEventRow): string {
		return describeEvent(this.graph, e);
	}

	/** Recent changes as lines with ids, newest first. */
	recent(opts: { since?: string; limit?: number; includeUndone?: boolean } = {}): string[] {
		return this.graph
			.lifecycleEvents({ since: opts.since, limit: opts.limit ?? 20, includeUndone: opts.includeUndone })
			.map((e) => `${e.id} · ${e.at.slice(0, 16).replace("T", " ")} · ${this.describe(e)}${e.auto ? "" : " · by command"}${e.undone_at ? " · undone" : ""}`);
	}

	private report(events: LifecycleEventRow[]): void {
		if (!events.length) return;
		for (const e of events) logEvent("lifecycle", { action: e.action, event: e.id, node: this.graph.getNode(e.node_id)?.slug, other: e.other_id ? this.graph.getNode(e.other_id)?.slug : null, reason: e.reason });
		this.hub.events.emit("graph_changed", { events, text: events.map((e) => this.describe(e)).join("; ") });
	}

	/** Records a command-driven action (e.g. /archive) so that it shows up and can be undone too. */
	recordManual(events: LifecycleEventRow[]): void {
		this.report(events);
	}
}

/** One line for a recorded change (used by the hub, /changes and the GUI). */
export function describeEvent(graph: GraphStore, e: LifecycleEventRow): string {
	const slug = (id: string | null) => (id ? (graph.getNode(id)?.slug ?? id) : "?");
	const n = slug(e.node_id);
	switch (e.action) {
		case "dormant":
			return `${n} set to dormant (${e.reason})`;
		case "archive":
			return `${n} archived (${e.reason})`;
		case "restore":
			return `${n} restored`;
		case "merge":
			return `${n} merged into ${slug(e.other_id)} (${e.reason})`;
		case "split": {
			const kids = (JSON.parse(e.undo) as SplitUndo).children.map((c) => slug(c)).join(", ");
			return `${n} split into ${kids}`;
		}
		case "compact":
			return `${n} compacted: fresh session with a brief (${e.reason})`;
		default:
			return isRepair(e.action) ? `${describeRepair(graph, e)} · repair` : `${n}: ${e.action}`;
	}
}
