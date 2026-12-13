/**
 * Task lists as Markdown in the Obsidian Tasks "Dataview" format. Beads stays the source of truth:
 * these functions render a view and compute which edits in the file can be applied back.
 *
 * Under each open task line its text (goal, done-when checks, context: the task standard) stands
 * indented one level deeper; editing it there edits the task. Checkbox lines are always tasks.
 */
import type { Task } from "./types.ts";

/** Bumped when the rendering changes, so an unchanged old view is rewritten once. */
export const VIEW_FORMAT = 2;

export const GENERATED_MARKER = "<!-- pi-one:generated";
/** Obsidian Tasks ids allow only [A-Za-z0-9_-]; Beads child ids contain dots. */
export const toMdId = (id: string) => id.replace(/\./g, "_");
export const fromMdId = (id: string) => id.replace(/_/g, ".");

export interface MdTask {
	line: number;
	depth: number;
	status: string;
	title: string;
	id?: string;
	due?: string;
	dependsOn: string[];
	/** Id of the nearest task line above with smaller depth. */
	parent?: string;
	/** Line number of the parent line, if any. */
	parentLine?: number;
	/** The indented text under the line (dedented, trimmed), if any. */
	body?: string;
}

export interface SnapshotTask {
	title: string;
	due?: string;
	done: boolean;
	dependsOn: string[];
	parent?: string;
	/** Beads `updated_at` when the view was written; used to detect concurrent changes. */
	updatedAt?: string;
	/** The text shown under the line ("" = none); undefined when no text is shown (closed tasks, old views). */
	body?: string;
}

/** A task's description as shown in the view: checkbox lines would be tasks there, so they lose the box. */
export function viewBody(description: string): string {
	return description
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((l) => l.replace(/^(\s*[-*+]) \[.\] /, "$1 ").trimEnd())
		.join("\n")
		.trim();
}

const FIELD_RE = /\s*\[(\w+)::\s*([^\]]*)\]/g;

function field(name: string, value: string): string {
	return `  [${name}:: ${value}]`;
}

function todayIso(): string {
	const d = new Date();
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Renders the task list of one node. Superseded tasks are left out. */
export function renderTasks(title: string, tasks: Task[], notices: string[] = []): { content: string; snapshot: Record<string, SnapshotTask> } {
	const visible = tasks.filter((t) => !t.superseded);
	const ids = new Set(visible.map((t) => t.id));
	const kids = new Map<string, Task[]>();
	const roots: Task[] = [];
	for (const t of visible) {
		if (t.parent && ids.has(t.parent)) kids.set(t.parent, [...(kids.get(t.parent) ?? []), t]);
		else roots.push(t);
	}
	const snapshot: Record<string, SnapshotTask> = {};
	const lines: string[] = [
		`${GENERATED_MARKER} from Beads. Edit checkboxes, titles, dates and the indented text (Goal / Done when / Context), or add lines without an id; deleted lines are not applied. -->`,
		`# Tasks · ${title}`,
		"",
	];
	if (notices.length) {
		lines.push("> [!warning] Not applied from this file", ...notices.map((n) => `> - ${n}`), "");
	}
	const sortKey = (t: Task) => `${t.status === "closed" ? 1 : 0}${t.due ?? "9999"}${t.id}`;
	const walk = (t: Task, depth: number) => {
		const box = t.status === "closed" ? "x" : t.status === "in_progress" ? "/" : " ";
		let line = `${"\t".repeat(depth)}- [${box}] ${t.title.replace(/\s+/g, " ").trim()}`;
		line += field("id", toMdId(t.id));
		if (t.blockedBy.length) line += field("dependsOn", t.blockedBy.map(toMdId).join(","));
		if (t.due) line += field("due", t.due);
		if (t.status === "closed") line += field("completion", (t.closedAt ? new Date(t.closedAt) : new Date()).toISOString().slice(0, 10));
		lines.push(line);
		const body = t.status === "closed" ? undefined : viewBody(t.description);
		if (body) lines.push(...body.split("\n").map((l) => (l ? `${"\t".repeat(depth + 1)}${l}` : "")));
		snapshot[t.id] = {
			title: t.title.replace(/\s+/g, " ").trim(), due: t.due, done: t.status === "closed", dependsOn: [...t.blockedBy].sort(),
			parent: t.parent && ids.has(t.parent) ? t.parent : undefined, updatedAt: t.updatedAt, body,
		};
		for (const c of (kids.get(t.id) ?? []).sort((a, b) => sortKey(a).localeCompare(sortKey(b)))) walk(c, depth + 1);
	};
	for (const r of roots.sort((a, b) => sortKey(a).localeCompare(sortKey(b)))) walk(r, 0);
	if (!roots.length) lines.push("_(no tasks)_");
	lines.push("");
	return { content: lines.join("\n"), snapshot };
}

/** Columns of leading whitespace (a tab counts 4). */
function indentCols(raw: string): number {
	let c = 0;
	for (const ch of raw) {
		if (ch === "\t") c += 4;
		else if (ch === " ") c += 1;
		else break;
	}
	return c;
}

/** Removes up to `cols` columns of leading whitespace. */
function dedent(raw: string, cols: number): string {
	let c = 0;
	let i = 0;
	while (i < raw.length && c < cols && (raw[i] === "\t" || raw[i] === " ")) c += raw[i++] === "\t" ? 4 : 1;
	return raw.slice(i);
}

/** Parses task lines (`- [ ] …`) with Dataview fields and the indented text under them; ignores everything else. */
export function parseTasks(content: string): MdTask[] {
	const out: MdTask[] = [];
	const stack: { depth: number; id?: string; line: number }[] = [];
	let current: { task: MdTask; lines: string[] } | undefined;
	const close = () => {
		if (current) {
			const body = current.lines.join("\n").trim();
			if (body) current.task.body = body;
		}
		current = undefined;
	};
	content.split(/\r?\n/).forEach((raw, i) => {
		const m = /^([\t ]*)[-*+] \[(.)\] (.*)$/.exec(raw);
		if (!m || raw.startsWith(">")) {
			// Text under a task line, one level deeper (blank lines inside it belong to it too).
			if (current && (!raw.trim() || indentCols(raw) >= 4 * (current.task.depth + 1))) current.lines.push(dedent(raw, 4 * (current.task.depth + 1)).trimEnd());
			else close();
			return;
		}
		close();
		const ws = m[1]!;
		const depth = (ws.match(/\t/g)?.length ?? 0) + Math.floor(ws.replace(/\t/g, "").length / 4);
		const fields: Record<string, string> = {};
		const title = m[3]!.replace(FIELD_RE, (_s, k: string, v: string) => {
			fields[k] = v.trim();
			return "";
		}).trim();
		while (stack.length && stack.at(-1)!.depth >= depth) stack.pop();
		const parentEntry = stack.at(-1);
		const t: MdTask = {
			line: i + 1,
			depth,
			status: m[2]!,
			title,
			id: fields.id ? fromMdId(fields.id) : undefined,
			due: fields.due || undefined,
			dependsOn: (fields.dependsOn ?? "").split(",").map((s) => s.trim()).filter(Boolean).map(fromMdId).sort(),
			parent: parentEntry?.id,
			parentLine: parentEntry?.line,
		};
		out.push(t);
		stack.push({ depth, id: t.id, line: i + 1 });
		current = { task: t, lines: [] };
	});
	close();
	return out;
}

export type MdChange =
	| { kind: "done"; id: string }
	| { kind: "reopen"; id: string }
	| { kind: "update"; id: string; title?: string; due?: string | null; description?: string }
	| { kind: "link"; id: string; dep: string }
	| { kind: "unlink"; id: string; dep: string }
	| { kind: "create"; line: number; title: string; parent?: string; parentLine?: number; due?: string; dependsOn: string[]; description?: string };

/**
 * Compares the edited file with the snapshot of the last generated version and the current Beads
 * state. Returns only unambiguous changes; everything else becomes a notice.
 */
export function diffView(
	file: MdTask[],
	snapshot: Record<string, SnapshotTask>,
	current: Map<string, Task>,
): { changes: MdChange[]; notices: string[] } {
	const changes: MdChange[] = [];
	const notices: string[] = [];
	const seen = new Set<string>();
	for (const t of file) {
		if (!t.id) {
			if (!t.title) continue;
			const parentNew = t.parentLine !== undefined && !t.parent;
			if (parentNew && !changes.some((c) => c.kind === "create" && c.line === t.parentLine)) {
				notices.push(`Line ${t.line} "${t.title}": its parent line was not applied, so this line was not applied either.`);
				continue;
			}
			if (t.due && !/^\d{4}-\d{2}-\d{2}$/.test(t.due)) {
				notices.push(`Line ${t.line} "${t.title}": due date must be YYYY-MM-DD.`);
				continue;
			}
			changes.push({ kind: "create", line: t.line, title: t.title, parent: t.parent, parentLine: parentNew ? t.parentLine : undefined, due: t.due, dependsOn: t.dependsOn, description: t.body });
			continue;
		}
		const snap = snapshot[t.id];
		if (!snap) {
			notices.push(`Line ${t.line}: unknown id ${toMdId(t.id)} — not applied.`);
			continue;
		}
		if (seen.has(t.id)) {
			notices.push(`Line ${t.line}: id ${toMdId(t.id)} appears twice — not applied.`);
			continue;
		}
		seen.add(t.id);
		if ((t.parent ?? undefined) !== (snap.parent ?? undefined)) {
			notices.push(`Line ${t.line} "${t.title}": moved to another parent; moves are not applied (unclear intent).`);
			continue;
		}
		const now = current.get(t.id);
		if (!now || now.superseded) {
			notices.push(`Line ${t.line} "${t.title}": the task no longer exists in Beads — not applied.`);
			continue;
		}
		const beadsChanged = (now.updatedAt ?? "") !== (snap.updatedAt ?? "");
		const fileEdits: MdChange[] = [];
		const done = t.status.toLowerCase() === "x";
		if (done !== snap.done) fileEdits.push(done ? { kind: "done", id: t.id } : { kind: "reopen", id: t.id });
		const titleChanged = t.title !== snap.title && t.title.length > 0;
		const dueChanged = (t.due ?? undefined) !== (snap.due ?? undefined);
		if (dueChanged && t.due && !/^\d{4}-\d{2}-\d{2}$/.test(t.due)) notices.push(`Line ${t.line} "${t.title}": due date must be YYYY-MM-DD.`);
		let bodyChanged = false;
		if (snap.body === undefined) {
			if (t.body) notices.push(`Line ${t.line} "${t.title}": text under a ${snap.done ? "closed task" : "task from an older view"} is not applied; ${snap.done ? "reopen it first" : "edit it again now that the text is shown"}.`);
		} else bodyChanged = (t.body ?? "") !== snap.body;
		const dueOk = !(dueChanged && t.due && !/^\d{4}-\d{2}-\d{2}$/.test(t.due));
		if (titleChanged || (dueChanged && dueOk) || bodyChanged) {
			fileEdits.push({
				kind: "update", id: t.id,
				...(titleChanged ? { title: t.title } : {}), ...(dueChanged && dueOk ? { due: t.due ?? null } : {}), ...(bodyChanged ? { description: t.body ?? "" } : {}),
			});
		}
		for (const d of t.dependsOn) if (!snap.dependsOn.includes(d)) fileEdits.push({ kind: "link", id: t.id, dep: d });
		for (const d of snap.dependsOn) if (!t.dependsOn.includes(d)) fileEdits.push({ kind: "unlink", id: t.id, dep: d });
		if (fileEdits.length && beadsChanged) {
			notices.push(`Line ${t.line} "${t.title}": changed in Beads and in this file since the last sync; Beads wins (file edit: ${fileEdits.map(describe).join(", ")}).`);
			continue;
		}
		changes.push(...fileEdits);
	}
	for (const [id, snap] of Object.entries(snapshot)) {
		if (!seen.has(id) && !file.some((t) => t.id === id)) notices.push(`"${snap.title}" (${toMdId(id)}) was deleted from the file; deletions are not applied.`);
	}
	// Beads closes children before parents: apply checks bottom-up, after all other edits.
	const order = (c: MdChange) => (c.kind === "create" ? 0 : c.kind === "done" ? 2 : 1);
	const sorted = changes.map((c, i) => ({ c, i })).sort((a, b) => order(a.c) - order(b.c) || (order(a.c) === 2 ? b.i - a.i : a.i - b.i));
	return { changes: sorted.map((x) => x.c), notices };
}

export function describe(c: MdChange): string {
	switch (c.kind) {
		case "done":
			return "checked";
		case "reopen":
			return "unchecked";
		case "update":
			return [c.title !== undefined ? `title → "${c.title}"` : "", c.due !== undefined ? `due → ${c.due ?? "none"}` : "", c.description !== undefined ? "text edited" : ""].filter(Boolean).join(", ");
		case "link":
			return `dependsOn + ${toMdId(c.dep)}`;
		case "unlink":
			return `dependsOn − ${toMdId(c.dep)}`;
		case "create":
			return `new task "${c.title}"`;
	}
}

export { todayIso };
