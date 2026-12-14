/**
 * Automatic session management: keeps the graph of node sessions small and current without the
 * user managing sessions by hand.
 *
 * - summaries: refreshed after every node turn that is not part of an ongoing focus (node_send,
 *   delegations), and when the user leaves a focused node;
 * - compact: a session that grew past a size limit is rotated: a handover brief starts a fresh
 *   session, the old one stays readable through past_sessions;
 * - merge: two nodes for the same folder become one;
 * - merge sessions: a node's open conversations (its pi session and Claude Code sessions) become
 *   one fresh pi session with a briefing from all of them, once they have been quiet for a while;
 * - discover: sessions you started outside the hub (pi or Claude Code) are attached to their node.
 *
 * Archiving and restoring are commands (/archive, /restore); nothing is archived automatically.
 *
 * Invariants: existing session files are never written, moved or deleted here (only graph rows
 * change; merging sessions writes one new pi session file);
 * private and non-private nodes are never merged and private content goes only to the `private`
 * model class; every action is recorded in lifecycle_event with what is needed to undo it.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { GraphStore } from "../graph/store.ts";
import type { LifecycleEventRow, NodeRow, NodeStatus } from "../graph/types.ts";
import type { Hub } from "../hub.ts";
import { isGitRepo, planImport, readPiSession, scanClaudeSessions, scanPiSessions } from "../import/sessions.ts";
import { conversationsText, openConversations, seedNodeSession } from "./conversations.ts";
import { describeRepair, isRepair, undoRepair } from "./repair.ts";
import { lockHolder, nodeLockName } from "../lock.ts";
import { logEvent } from "../log.ts";
import { hubDir } from "../paths.ts";
import { tooBroad } from "../policy/access.ts";
import { writeBrief, writeMergeBrief } from "../runtime/summaries.ts";

export interface LifecycleConfig {
	/** false: only summaries are refreshed; nothing is compacted or merged. */
	auto: boolean;
	/** Rotate a node session when its context reaches this many tokens … */
	compactTokens: number;
	/** … or this share (percent) of the model's context window. */
	compactPercent: number;
	merge: boolean;
	/** Merge a node's open conversations into one once all of them were quiet this long (hours). */
	mergeSessionsHours: number;
	sweepMinutes: number;
	/** The sweep leaves nodes alone that were active in the last `idleMinutes`. */
	idleMinutes: number;
}

export const DEFAULT_LIFECYCLE: LifecycleConfig = {
	auto: true,
	compactTokens: 100_000,
	compactPercent: 60,
	merge: true,
	mergeSessionsHours: 12,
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
	sessionFile: string | null;
	retired?: RetiredSession;
	prevBrief: string | null;
	prevTokens: number;
	/** mergeSessions: the Claude Code sessions marked as merged in. */
	folded?: string[];
}

/** Sessions started outside the hub in folders without a node (they wait for /onboard). */
export interface Untracked {
	cwd: string;
	/** Session files (unique), so a file read twice is counted once. */
	paths: string[];
	tools: string[];
}

export interface DiscoverResult {
	attached: number;
	created: NodeRow[];
	touched: number;
	untracked: Untracked[];
}

const MAX_SESSION_MERGES_PER_SWEEP = 3;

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
		// Also a node the user is working in directly (its own session open, see core/lock.ts).
		return this.protect().includes(id) || this.hub.runtime?.activeNodeId === id || !!lockHolder(nodeLockName(id));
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

	/** Refreshes a stale summary, then compacts an oversized session. */
	async maintainNode(id: string, opts: { report?: boolean } = {}): Promise<LifecycleEventRow[]> {
		const out: LifecycleEventRow[] = [];
		let node = this.graph.getNode(id);
		if (!node || node.status === "archived" || !this.hub.runtime) return out;
		const cfg = this.config();
		if (this.isStale(node)) node = await this.hub.summarize(id);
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
		try {
			this.discover();
		} catch (e) {
			logEvent("lifecycle", { action: "failed", task: "discover", error: (e as Error).message });
		}
		if (cfg.auto && cfg.merge) out.push(...this.mergeDuplicates());
		if (cfg.auto && cfg.merge) {
			let merges = 0;
			for (const n of live()) {
				if (merges >= MAX_SESSION_MERGES_PER_SWEEP) break;
				if (!this.sessionsToMerge(n, now)) continue;
				try {
					const e = await this.mergeSessions(n);
					if (e) {
						out.push(e);
						merges++;
					}
				} catch (e) {
					logEvent("lifecycle", { action: "failed", task: `merge sessions ${n.slug}`, error: (e as Error).message });
				}
			}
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

	// ------------------------------------------------------------------ merge sessions

	/** True when the node has two or more open conversations and all of them were quiet long enough. */
	sessionsToMerge(n: NodeRow, now = Date.now()): boolean {
		if (this.isProtected(n.id)) return false;
		const convs = openConversations(this.graph, n);
		const quiet = this.config().mergeSessionsHours * 3_600_000;
		return convs.length >= 2 && convs.every((c) => !c.updated || now - Date.parse(c.updated) >= quiet);
	}

	/**
	 * Merges the node's open conversations (its pi session and the Claude Code sessions not merged
	 * yet) into one fresh pi session that starts with a briefing written from all of them. The old
	 * sessions stay readable (past_sessions) and are no longer offered by M-m J. Undo restores the
	 * old pi session and offers the Claude Code sessions again; the new session stays readable.
	 */
	async mergeSessions(n: NodeRow, auto = true): Promise<LifecycleEventRow | undefined> {
		if (this.isProtected(n.id)) {
			if (auto) return undefined;
			throw new Error(`${n.slug} is in use right now (a hub turn, a job, or its own open session).`);
		}
		const convs = openConversations(this.graph, n);
		if (convs.length < (auto ? 2 : 1) || (convs.length === 1 && convs[0]!.live)) {
			if (auto) return undefined;
			throw new Error(`${n.slug} has ${convs.length ? "only its own pi session" : "no conversations"}; nothing to merge.`);
		}
		// Claude Code has no lock: a session written in the last minutes may be open right now.
		const busy = convs.find((c) => c.updated && Date.now() - Date.parse(c.updated) < this.config().idleMinutes * 60_000);
		if (busy) {
			if (auto) return undefined;
			throw new Error(`The ${busy.tool === "pi" ? "pi" : "Claude Code"} session ${busy.id.slice(0, 8)} was written in the last ${this.config().idleMinutes} minutes; it may be open. Close it, then try again.`);
		}
		const cls = this.graph.isPrivate(n.id) ? "private" : "cheap";
		const { model, fallback } = await this.hub.resolveModel(cls);
		if (!model) throw new Error(`No model for class "${cls}"${fallback ? ` (${fallback})` : ""}.`);
		const earlier = n.brief ? `<earlier_briefing>\n${n.brief}\n</earlier_briefing>\n\n` : "";
		const brief = await writeMergeBrief(await this.hub.modelRuntime(), model, n, earlier + conversationsText(convs));
		if (!brief) return undefined;
		// Something written meanwhile is not in the briefing: try again later.
		const cur = this.graph.getNode(n.id);
		const again = cur ? openConversations(this.graph, cur) : [];
		const same = again.length === convs.length && again.every((c, i) => c.path === convs[i]!.path && c.updated === convs[i]!.updated);
		if (!cur || !same || cur.session_file !== n.session_file || this.isProtected(n.id)) {
			if (auto) return undefined;
			throw new Error(`${n.slug} changed while the briefing was written; try again.`);
		}
		const file = seedNodeSession(cur, brief, convs, this.hub.opts.sessionDir);
		const folded = convs.filter((c) => !c.live).map((c) => c.path);
		const old = cur.session_file;
		const e = this.graph.tx(() => {
			const retired = old ? this.retire(old, cur, cur.id, `until ${new Date().toISOString().slice(0, 10)}`) : undefined;
			this.graph.setSessionSourcesFolded(folded, new Date().toISOString());
			this.graph.updateNode(cur.id, { sessionFile: file, brief: null, summaryL2: brief, tokens: 0 });
			const undo: CompactUndo = { sessionFile: old, retired, prevBrief: cur.brief, prevTokens: cur.tokens, folded };
			const what = `${convs.length} conversation${convs.length === 1 ? "" : "s"} (${convs.filter((c) => c.tool === "pi").length} pi, ${folded.length} Claude Code)`;
			return this.graph.addLifecycleEvent({ action: "compact", nodeId: cur.id, reason: `merged ${what} into one session`, undo, auto });
		});
		this.hub.runtime?.dispose(n.id);
		return e;
	}

	// ------------------------------------------------------------------ discover

	/**
	 * Notices sessions started outside the hub. Reads only session files written since the last
	 * pass. A session in a node's folder is attached to that node (and refreshes its summary on the
	 * next pass); a session in a new git repository gets a node of its own, like /onboard would
	 * create; anything else is listed for the hub as untracked until /onboard adds it.
	 */
	discover(opts: { piDir?: string; claudeDir?: string; now?: number; skipTemp?: boolean } = {}): DiscoverResult {
		const now = opts.now ?? Date.now();
		const piDir = opts.piDir ?? this.hub.opts.discoverDirs?.pi;
		const claudeDir = opts.claudeDir ?? this.hub.opts.discoverDirs?.claude;
		if (!piDir && !claudeDir) return { attached: 0, created: [], touched: 0, untracked: this.untracked() };
		const last = Number(this.graph.getMeta("discovered_at") ?? 0);
		// A little overlap: a file written during the last pass is read again rather than missed.
		const since = last ? last - 120_000 : now - 7 * 86_400_000;
		const found = [...(piDir ? scanPiSessions(piDir, since) : []), ...(claudeDir ? scanClaudeSessions(claudeDir, since) : [])];
		let touched = 0;
		for (const s of found) {
			const src = this.graph.getSessionSource(s.path);
			if (!src || (src.updated_at === (s.updatedAt ?? null) && src.messages === s.messages)) continue;
			this.graph.touchSessionSource(s.path, s.updatedAt ?? null, s.messages);
			const node = this.graph.getNode(src.node_id);
			// Newer activity makes the node's summary stale, so the next pass includes it.
			if (node && s.updatedAt && (!node.last_active || node.last_active < s.updatedAt)) this.graph.updateNode(node.id, { lastActive: s.updatedAt });
			touched++;
		}
		const plan = planImport(this.graph, found, { skipTemp: opts.skipTemp });
		const keep = plan.projects.filter((p) => p.existing || isGitRepo(p.cwd));
		const res = keep.length ? this.hub.importSessions({ projects: keep, skipped: [], alreadyImported: 0 }) : { created: [], attached: 0 };
		const prev = JSON.parse(this.graph.getMeta("untracked_sessions") ?? "[]") as Untracked[];
		const map = new Map(prev.filter((u) => !this.graph.nodeByCwd(u.cwd)).map((u) => [u.cwd, u]));
		for (const p of plan.projects.filter((p) => !keep.includes(p))) {
			const u = map.get(p.cwd) ?? { cwd: p.cwd, paths: [], tools: [] };
			u.paths = [...new Set([...u.paths, ...p.sessions.map((s) => s.path)])];
			u.tools = [...new Set([...u.tools, ...p.sessions.map((s) => s.tool)])];
			map.set(p.cwd, u);
		}
		const untracked = [...map.values()];
		this.graph.setMeta("untracked_sessions", JSON.stringify(untracked));
		this.graph.setMeta("discovered_at", String(now));
		if (res.attached || touched) {
			logEvent("lifecycle", { action: "discover", attached: res.attached, created: res.created.map((n) => n.slug), touched, untracked: untracked.length });
		}
		if (res.created.length) {
			this.hub.events.emit("notice", { level: "info", text: `pi-one: new node${res.created.length > 1 ? "s" : ""} for sessions you started elsewhere: ${res.created.map((n) => n.slug).join(", ")}.` });
		}
		return { attached: res.attached, created: res.created, touched, untracked };
	}

	/** Folders with sessions outside any node, from the last discovery pass. */
	untracked(): Untracked[] {
		return JSON.parse(this.graph.getMeta("untracked_sessions") ?? "[]") as Untracked[];
	}

	// ------------------------------------------------------------------ merge

	/** Nodes of the same folder (not counting children that share their parent's folder). */
	mergeDuplicates(): LifecycleEventRow[] {
		const out: LifecycleEventRow[] = [];
		const byCwd = new Map<string, NodeRow[]>();
		for (const n of this.graph.listNodes({ status: ["active", "dormant"] })) {
			if (!n.cwd || n.kind === "notes") continue;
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

	/** The node that survives a merge: has a session, was active last, is older. */
	private best(nodes: NodeRow[]): NodeRow {
		return [...nodes].sort(
			(a, b) => Number(!!b.session_file) - Number(!!a.session_file) || this.lastSeen(b) - this.lastSeen(a) || a.created_at.localeCompare(b.created_at),
		)[0]!;
	}

	mergeable(loser: NodeRow, winner: NodeRow): boolean {
		if (loser.id === winner.id || loser.status === "archived" || winner.status === "archived") return false;
		// Neither side may be in use: a merge rewrites the winner's brief and restarts its session.
		if (this.isProtected(loser.id) || this.isProtected(winner.id)) return false;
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
					if (u.folded) this.graph.setSessionSourcesFolded(u.folded, null);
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
			return e.reason.startsWith("merged ") ? `${n}: ${e.reason}` : `${n} compacted: fresh session with a brief (${e.reason})`;
		default:
			return isRepair(e.action) ? `${describeRepair(graph, e)} · repair` : `${n}: ${e.action}`;
	}
}
