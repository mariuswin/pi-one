import { logEvent } from "../log.ts";
import { BdClient, BdError } from "./bd.ts";
import type { BdIssue, LinkType, NewTask, Task, TaskOrigin } from "./types.ts";

export const OWNER_PREFIX = "node:";
export const SUPERSEDED_LABEL = "superseded";

/** A write that violates a task rule. The message names the rule for the model. */
export class TaskRuleError extends Error {
	constructor(
		readonly rule: string,
		message: string,
	) {
		super(`Rejected by rule "${rule}": ${message}`);
		this.name = "TaskRuleError";
	}
}

export interface UnblockedEvent {
	task: Task;
	/** The task whose change made it ready. */
	byTask: string;
	byNode?: string;
}

export interface TaskServiceHooks {
	onUnblocked?: (e: UnblockedEvent) => void;
	/** Called after every successful write with the owners whose tasks changed. */
	onChanged?: (owners: string[], origin: TaskOrigin) => void;
	/** Called after a task was closed (used by the rule engine). */
	onDone?: (task: Task, origin: TaskOrigin) => void;
}

/** Converts a bd date-time (UTC) to a local calendar date. */
export function localDate(iso: string | null | undefined): string | undefined {
	if (!iso) return undefined;
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return undefined;
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function toTask(i: BdIssue): Task {
	const labels = i.labels ?? [];
	const deps = i.dependencies ?? [];
	return {
		id: i.id,
		title: i.title,
		description: i.description ?? "",
		status: i.status,
		owner: labels.find((l) => l.startsWith(OWNER_PREFIX))?.slice(OWNER_PREFIX.length),
		due: localDate(i.due_at),
		estimateMinutes: i.estimated_minutes ?? undefined,
		parent: i.parent ?? deps.find((d) => d.type === "parent-child" && d.issue_id === i.id)?.depends_on_id ?? undefined,
		blockedBy: deps.filter((d) => d.type === "blocks" && d.issue_id === i.id).map((d) => d.depends_on_id),
		related: deps.filter((d) => (d.type === "related" || d.type === "relates-to") && d.issue_id === i.id).map((d) => d.depends_on_id),
		labels,
		closeReason: i.close_reason ?? undefined,
		closedAt: i.closed_at ?? undefined,
		updatedAt: i.updated_at,
		metadata: (i.metadata as Record<string, unknown>) ?? {},
		superseded: labels.includes(SUPERSEDED_LABEL),
	};
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Maps bd's error text to the hub's rule ids. */
export function mapBdError(e: unknown): Error {
	if (!(e instanceof BdError)) return e as Error;
	const m = e.message;
	if (/cycle|descendant/i.test(m)) return new TaskRuleError("no-cycle", m);
	if (/no issue found|not found|resolving/i.test(m)) return new TaskRuleError("known-ids", m);
	if (/open child/i.test(m)) return new TaskRuleError("children-first", m);
	if (/blocked by/i.test(m)) return new TaskRuleError("blockers-first", m);
	return e;
}

export type TaskSnapshot = Map<string, Task>;

/** Finds a path from `from` to `to` following blocks and parent edges (dependency direction). */
function findPath(snap: TaskSnapshot, from: string, to: string, extra: [string, string][] = []): string[] | undefined {
	const next = (id: string) => {
		const t = snap.get(id);
		const out = t ? [...t.blockedBy, ...(t.parent ? [t.parent] : [])] : [];
		for (const [a, b] of extra) if (a === id) out.push(b);
		return out;
	};
	const stack: [string, string[]][] = [[from, [from]]];
	const seen = new Set<string>();
	while (stack.length) {
		const [id, path] = stack.pop()!;
		if (id === to) return path;
		if (seen.has(id)) continue;
		seen.add(id);
		for (const n of next(id)) stack.push([n, [...path, n]]);
	}
	return undefined;
}

/**
 * Checks the rules Beads does not enforce itself, on a snapshot with a proposed change applied:
 * a task's deadline must not be before the deadline of any of its blockers.
 */
export function checkDeadlines(snap: TaskSnapshot, touched: Iterable<string>): void {
	const ids = new Set(touched);
	for (const t of snap.values()) {
		for (const b of t.blockedBy) {
			if (!ids.has(t.id) && !ids.has(b)) continue;
			const blocker = snap.get(b);
			if (t.due && blocker?.due && t.due < blocker.due && blocker.status !== "closed") {
				throw new TaskRuleError(
					"deadline-after-blockers",
					`${t.id} "${t.title}" is due ${t.due}, before its blocker ${b} "${blocker.title}" (due ${blocker.due}). Move the deadline or the blocker.`,
				);
			}
		}
	}
}

/** All task operations. Every write is checked, logged, and diffed for newly ready tasks. */
export class TaskService {
	constructor(
		readonly bd: BdClient,
		readonly hooks: TaskServiceHooks = {},
	) {}

	/** Number of tasks (open or closed) owned by a node slug. */
	async ownedCount(slug: string): Promise<number> {
		return (await this.bd.json<BdIssue[]>(["list", "--all", "-n", "0", "--label", `${OWNER_PREFIX}${slug}`])).length;
	}

	/** Hands every task of one owner slug to another (the node was renamed): one `bd label rename`. */
	async renameOwner(from: string, to: string): Promise<number> {
		try {
			const r = await this.bd.json<{ renamed?: number }>(["label", "rename", `${OWNER_PREFIX}${from}`, `${OWNER_PREFIX}${to}`]);
			logEvent("tasks", { op: "rename-owner", origin: "admin", ok: true, from, to, renamed: r.renamed ?? 0 });
			return r.renamed ?? 0;
		} catch (e) {
			const err = mapBdError(e);
			logEvent("tasks", { op: "rename-owner", origin: "admin", ok: false, from, to, error: err.message });
			throw err;
		}
	}

	async snapshot(): Promise<TaskSnapshot> {
		const issues = await this.bd.json<BdIssue[]>(["list", "--all", "-n", "0"]);
		return new Map((issues ?? []).map((i) => [i.id, toTask(i)]));
	}

	async list(opts: { owner?: string; all?: boolean } = {}): Promise<Task[]> {
		const snap = await this.snapshot();
		return [...snap.values()].filter(
			(t) => (!opts.owner || t.owner === opts.owner) && (opts.all || (t.status !== "closed" && !t.superseded)),
		);
	}

	async show(id: string): Promise<Task> {
		const snap = await this.snapshot();
		const t = snap.get(id);
		if (!t) throw new TaskRuleError("known-ids", `Unknown task ${id}.`);
		return t;
	}

	/** Ready = open, no open blockers, not deferred (as computed by `bd ready`). */
	async ready(owner?: string): Promise<Task[]> {
		const issues = await this.bd.json<BdIssue[]>(["ready", "-n", "0", ...(owner ? ["--label", `${OWNER_PREFIX}${owner}`] : [])]);
		return (issues ?? []).map(toTask).filter((t) => !t.superseded);
	}

	private requireKnown(snap: TaskSnapshot, ids: (string | undefined)[], what = "task"): void {
		for (const id of ids) {
			if (!id) continue;
			const t = snap.get(id);
			if (!t) throw new TaskRuleError("known-ids", `Unknown ${what} ${id}. Use task_list to find ids.`);
			if (t.superseded) throw new TaskRuleError("known-ids", `Task ${id} is superseded and cannot be referenced.`);
		}
	}

	/** Wraps a write: ready-diff before/after, change hooks, log. */
	private async write<T>(op: string, origin: TaskOrigin, details: Record<string, unknown>, fn: () => Promise<{ result: T; owners: string[]; byTask?: string; created?: string[] }>): Promise<T> {
		const before = new Set((await this.ready()).map((t) => t.id));
		let out: Awaited<ReturnType<typeof fn>>;
		try {
			out = await fn();
		} catch (e) {
			const err = mapBdError(e);
			logEvent("tasks", { op, origin, ok: false, error: err.message, ...details });
			throw err;
		}
		logEvent("tasks", { op, origin, ok: true, ...details });
		const after = await this.ready();
		const created = new Set(out.created ?? []);
		const owners = new Set(out.owners.filter(Boolean));
		for (const t of after) {
			if (before.has(t.id) || created.has(t.id)) continue;
			if (t.owner) owners.add(t.owner);
			if (out.byTask) {
				const by = (await this.snapshot()).get(out.byTask);
				this.hooks.onUnblocked?.({ task: t, byTask: out.byTask, byNode: by?.owner });
			}
		}
		this.hooks.onChanged?.([...owners], origin);
		return out.result;
	}

	async add(input: NewTask, origin: TaskOrigin = "agent"): Promise<Task> {
		if (!input.title.trim()) throw new TaskRuleError("title-required", "A task needs a title.");
		if (input.due && !DATE_RE.test(input.due)) throw new TaskRuleError("date-format", `Deadline must be YYYY-MM-DD, got "${input.due}".`);
		const snap = await this.snapshot();
		this.requireKnown(snap, [input.parent, ...(input.blockedBy ?? [])]);
		// Deadline rule against the future blockers.
		const probe: Task = {
			id: "(new)", title: input.title, description: "", status: "open", due: input.due, blockedBy: input.blockedBy ?? [],
			related: [], labels: [], metadata: {}, superseded: false,
		};
		checkDeadlines(new Map([...snap, [probe.id, probe]]), [probe.id]);
		return this.write("add", origin, { owner: input.owner, title: input.title }, async () => {
			const args = ["create", input.title, "-l", [`${OWNER_PREFIX}${input.owner}`, ...(input.labels ?? [])].join(",")];
			if (input.description) args.push("-d", input.description);
			if (input.parent) args.push("--parent", input.parent);
			if (input.due) args.push("--due", input.due);
			if (input.estimateMinutes) args.push("-e", String(Math.round(input.estimateMinutes)));
			if (input.priority !== undefined) args.push("-p", String(input.priority));
			if (input.metadata) args.push("--metadata", JSON.stringify(input.metadata));
			const created = await this.bd.json<BdIssue>(args);
			for (const b of input.blockedBy ?? []) {
				await this.bd.json(["dep", "add", created.id, b, "-t", "blocks"]);
			}
			const t = (await this.snapshot()).get(created.id) ?? toTask(created);
			return { result: t, owners: [input.owner], created: [created.id] };
		});
	}

	/**
	 * Links two tasks.
	 * - parent:  `from` becomes the parent of `to`
	 * - blocks:  `from` blocks `to` (to cannot be ready until from is done)
	 * - relates: informational link
	 */
	async link(from: string, to: string, type: LinkType, origin: TaskOrigin = "agent"): Promise<void> {
		if (from === to) throw new TaskRuleError("no-cycle", "A task cannot be linked to itself.");
		const snap = await this.snapshot();
		this.requireKnown(snap, [from, to]);
		if (type === "blocks" || type === "parent") {
			// `to` will depend on `from`; a path from `from` back to `to` closes a cycle.
			const path = findPath(snap, from, to);
			if (path) {
				throw new TaskRuleError("no-cycle", `Linking ${from} → ${to} would create a cycle: ${[...path, from].join(" → ")} (each depends on the next).`);
			}
		}
		if (type === "blocks") {
			const t = snap.get(to)!;
			const next = new Map(snap);
			next.set(to, { ...t, blockedBy: [...t.blockedBy, from] });
			checkDeadlines(next, [to]);
		}
		const bdType = type === "parent" ? "parent-child" : type === "blocks" ? "blocks" : "related";
		await this.write("link", origin, { from, to, type }, async () => {
			await this.bd.json(["dep", "add", to, from, "-t", bdType]);
			return { result: undefined, owners: [snap.get(from)?.owner ?? "", snap.get(to)?.owner ?? ""] };
		});
	}

	async unlink(from: string, to: string, type: LinkType, origin: TaskOrigin = "agent"): Promise<void> {
		const snap = await this.snapshot();
		this.requireKnown(snap, [from, to]);
		await this.write("unlink", origin, { from, to, type }, async () => {
			await this.bd.json(["dep", "remove", to, from]);
			return { result: undefined, owners: [snap.get(from)?.owner ?? "", snap.get(to)?.owner ?? ""], byTask: from };
		});
	}

	async done(id: string, reason = "Done", origin: TaskOrigin = "agent"): Promise<Task> {
		const snap = await this.snapshot();
		this.requireKnown(snap, [id]);
		const t = snap.get(id)!;
		if (t.status === "closed") return t;
		const openKids = [...snap.values()].filter((c) => c.parent === id && c.status !== "closed");
		if (openKids.length) {
			throw new TaskRuleError("children-first", `${id} has open child tasks: ${openKids.map((c) => `${c.id} "${c.title}"`).join(", ")}. Finish them first.`);
		}
		const openBlockers = t.blockedBy.filter((b) => snap.get(b) && snap.get(b)!.status !== "closed");
		if (openBlockers.length) {
			throw new TaskRuleError("blockers-first", `${id} is still blocked by ${openBlockers.join(", ")}.`);
		}
		const closed = await this.write("done", origin, { id }, async () => {
			await this.bd.json(["close", id, "-r", reason]);
			return { result: (await this.snapshot()).get(id)!, owners: [t.owner ?? ""], byTask: id };
		});
		this.hooks.onDone?.(closed, origin);
		return closed;
	}

	async reopen(id: string, origin: TaskOrigin = "agent"): Promise<Task> {
		const snap = await this.snapshot();
		this.requireKnown(snap, [id]);
		const t = snap.get(id)!;
		return this.write("reopen", origin, { id }, async () => {
			await this.bd.json(["reopen", id]);
			return { result: (await this.snapshot()).get(id)!, owners: [t.owner ?? ""], byTask: id };
		});
	}

	async update(id: string, patch: { title?: string; due?: string | null; description?: string; metadata?: Record<string, unknown> }, origin: TaskOrigin = "agent"): Promise<Task> {
		if (patch.due && !DATE_RE.test(patch.due)) throw new TaskRuleError("date-format", `Deadline must be YYYY-MM-DD, got "${patch.due}".`);
		const snap = await this.snapshot();
		this.requireKnown(snap, [id]);
		const t = snap.get(id)!;
		if (patch.due !== undefined) {
			const next = new Map(snap);
			next.set(id, { ...t, due: patch.due ?? undefined });
			checkDeadlines(next, [id]);
		}
		return this.write("update", origin, { id, fields: Object.keys(patch) }, async () => {
			const args = ["update", id];
			if (patch.title !== undefined) args.push("--title", patch.title);
			if (patch.due !== undefined) args.push("--due", patch.due ?? "");
			if (patch.description !== undefined) args.push("-d", patch.description);
			if (patch.metadata !== undefined) args.push("--metadata", JSON.stringify({ ...t.metadata, ...patch.metadata }));
			await this.bd.json(args);
			return { result: (await this.snapshot()).get(id)!, owners: [t.owner ?? ""] };
		});
	}

	/**
	 * Marks a task as superseded without deleting it: closed with a reason, label `superseded`,
	 * and metadata. With a replacement, `bd supersede` also records the supersedes edge.
	 */
	async supersede(id: string, reason: string, opts: { replacement?: string; metadata?: Record<string, unknown> } = {}, origin: TaskOrigin = "rules"): Promise<Task> {
		const snap = await this.snapshot();
		const t = snap.get(id);
		if (!t) throw new TaskRuleError("known-ids", `Unknown task ${id}.`);
		if (t.superseded) return t;
		return this.write("supersede", origin, { id, replacement: opts.replacement ?? null, reason }, async () => {
			await this.bd.json(["label", "add", id, SUPERSEDED_LABEL]);
			await this.bd.json(["update", id, "--metadata", JSON.stringify({ ...t.metadata, ...opts.metadata, superseded_reason: reason })]);
			if (opts.replacement) await this.bd.json(["supersede", id, "--with", opts.replacement]);
			// Superseded is a status change, not completion; it may still have open blockers.
			if ((await this.snapshot()).get(id)?.status !== "closed") await this.bd.json(["close", id, "--force", "-r", `superseded: ${reason}`]);
			return { result: (await this.snapshot()).get(id)!, owners: [t.owner ?? ""], byTask: id };
		});
	}
}
