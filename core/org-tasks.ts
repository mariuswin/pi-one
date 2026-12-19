/**
 * Tasks are org files, one per node: ~/.pi/hub/tasks/<slug>.org. You edit them in Emacs; the
 * hub and the nodes read and write them with pi's file tools. pi-one only reads them, for the
 * ready list in the hub map and /ready. (The format comes from the org-tasks skill; this reader
 * knows just enough of it.)
 *
 *   * TODO Title :draft:          TODO NEXT WAITING | DONE CANCELLED
 *   DEADLINE: <2027-01-10 Sun>
 *   :PROPERTIES:
 *   :ID:       some-unique-id
 *   :BLOCKED_BY: other-id …      (ids, also from other nodes' files)
 *   :END:
 *
 * Ready = TODO or NEXT, not tagged draft, no open child task, every known blocker closed.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { hubPaths } from "./paths.ts";

export const OPEN_STATES = ["TODO", "NEXT", "WAITING"] as const;
export const CLOSED_STATES = ["DONE", "CANCELLED"] as const;

export interface OrgTask {
	/** Node slug: the file's name. */
	owner: string;
	state: string;
	title: string;
	level: number;
	id?: string;
	deadline?: string;
	blockedBy: string[];
	tags: string[];
	/** Index of the parent task in the same file's list, if any. */
	parent?: number;
}

export interface ReadyTask {
	id?: string;
	title: string;
	owner: string;
	due?: string;
	draft: boolean;
}

export function taskFile(slug: string): string {
	return join(hubPaths.tasks(), `${slug}.org`);
}

const STATES: string[] = [...OPEN_STATES, ...CLOSED_STATES];
const HEADING = /^(\*+)\s+(?:(\S+)\s+)?(.*?)(?:\s+(:[\w@#%:]+:))?\s*$/;

/** The task headings of one org text (headings without a TODO keyword are skipped, their children are not). */
export function parseOrgTasks(text: string, owner: string): OrgTask[] {
	const out: OrgTask[] = [];
	const stack: { level: number; index: number }[] = [];
	let cur: OrgTask | undefined;
	let inProps = false;
	for (const line of text.split("\n")) {
		if (line.startsWith("*")) {
			const m = HEADING.exec(line);
			cur = undefined;
			inProps = false;
			if (!m) continue;
			const level = m[1]!.length;
			while (stack.length && stack[stack.length - 1]!.level >= level) stack.pop();
			if (!m[2] || !STATES.includes(m[2])) continue;
			const tags = m[4] ? m[4].split(":").filter(Boolean) : [];
			let title = m[3]!.replace(/^\[#[A-Z]\]\s*/, "");
			cur = { owner, state: m[2], title, level, blockedBy: [], tags, parent: stack[stack.length - 1]?.index };
			stack.push({ level, index: out.length });
			out.push(cur);
			continue;
		}
		if (!cur) continue;
		const t = line.trim();
		if (t === ":PROPERTIES:") inProps = true;
		else if (t === ":END:") inProps = false;
		else if (inProps) {
			const p = /^:([\w-]+):\s*(.*)$/.exec(t);
			if (p?.[1]?.toUpperCase() === "ID") cur.id = p[2]!.trim();
			else if (p?.[1]?.toUpperCase() === "BLOCKED_BY") cur.blockedBy = p[2]!.split(/[\s,]+/).filter(Boolean);
		} else {
			const d = /DEADLINE:\s*<(\d{4}-\d{2}-\d{2})/.exec(t);
			if (d) cur.deadline = d[1];
		}
	}
	return out;
}

/** Every node's tasks, read from ~/.pi/hub/tasks/*.org. */
export function readAllTasks(dir = hubPaths.tasks()): OrgTask[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter((f) => f.endsWith(".org"))
		.flatMap((f) => parseOrgTasks(readFileSync(join(dir, f), "utf8"), f.slice(0, -4)));
}

/** Tasks someone can start now, across all nodes (or one node), deadlines first. */
export function readyTasks(tasks: OrgTask[], owner?: string): ReadyTask[] {
	const closed = new Set(tasks.filter((t) => t.id && (CLOSED_STATES as readonly string[]).includes(t.state)).map((t) => t.id!));
	const known = new Set(tasks.filter((t) => t.id).map((t) => t.id!));
	const openChild = new Set<OrgTask>();
	// Parents are resolved per file: parent is an index into that file's slice, so group by owner.
	const byOwner = new Map<string, OrgTask[]>();
	for (const t of tasks) byOwner.set(t.owner, [...(byOwner.get(t.owner) ?? []), t]);
	for (const list of byOwner.values())
		for (const t of list) if (t.parent !== undefined && !(CLOSED_STATES as readonly string[]).includes(t.state)) openChild.add(list[t.parent]!);
	return tasks
		.filter((t) => (owner === undefined || t.owner === owner) && (t.state === "TODO" || t.state === "NEXT"))
		.filter((t) => !openChild.has(t))
		.filter((t) => t.blockedBy.every((b) => !known.has(b) || closed.has(b)))
		.map((t) => ({ id: t.id, title: t.title, owner: t.owner, due: t.deadline, draft: t.tags.includes("draft") }))
		.sort((a, b) => (a.due ?? "9999").localeCompare(b.due ?? "9999"));
}
