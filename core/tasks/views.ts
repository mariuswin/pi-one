import { createHash } from "node:crypto";
import { existsSync, type FSWatcher, mkdirSync, readFileSync, renameSync, watch, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { GraphStore } from "../graph/store.ts";
import { logEvent } from "../log.ts";
import { hubPaths } from "../paths.ts";
import { describe, diffView, type MdChange, parseTasks, renderTasks, type SnapshotTask, VIEW_FORMAT } from "./markdown.ts";
import { TaskRuleError, type TaskService } from "./service.ts";

interface Snapshot {
	path: string;
	hash: string;
	tasks: Record<string, SnapshotTask>;
	/** Rejected edits from the last user edit; shown until the user edits the file again. */
	notices?: string[];
	/** VIEW_FORMAT of the view it belongs to (missing: the first format, without task text). */
	format?: number;
}

/** Where the task view of a node and its snapshot live (both named by slug). */
export function viewFiles(graph: GraphStore, slug: string): { view: string; snapshot: string } {
	return { view: join(hubPaths.views(), `${slug}.md`), snapshot: join(hubPaths.snapshots(), `${slug}.json`) };
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/**
 * Generated Markdown task lists, one file per node: ~/.pi/hub/views/<slug>.md. A watcher applies unambiguous edits back to Beads.
 */
export class TaskViews {
	private watchers = new Map<string, FSWatcher>();
	private timers = new Map<string, NodeJS.Timeout>();
	private busy = new Map<string, Promise<void>>();
	onNotice?: (slug: string, notices: string[], applied: string[]) => void;

	constructor(
		readonly graph: GraphStore,
		readonly tasks: () => Promise<TaskService>,
	) {}

	dir(): string {
		return dirname(this.pathFor("x"));
	}

	pathFor(slug: string): string {
		return viewFiles(this.graph, slug).view;
	}

	private snapPath(slug: string): string {
		return viewFiles(this.graph, slug).snapshot;
	}

	readSnapshot(slug: string): Snapshot | undefined {
		try {
			return JSON.parse(readFileSync(this.snapPath(slug), "utf8")) as Snapshot;
		} catch {
			return undefined;
		}
	}

	/** Serializes work per slug (sync and regenerate never overlap for one file). */
	private serial(slug: string, fn: () => Promise<void>): Promise<void> {
		const prev = this.busy.get(slug) ?? Promise.resolve();
		const p = prev.then(fn, fn).catch((e: Error) => logEvent("tasks", { op: "view-error", node: slug, error: e.message }));
		this.busy.set(slug, p);
		return p;
	}

	/** Writes the view of a node from the current Beads state. */
	regenerate(slug: string): Promise<void> {
		return this.serial(slug, () => this.write(slug));
	}

	private async write(slug: string, fresh?: string[]): Promise<void> {
		const node = this.graph.getBySlug(slug);
		const svc = await this.tasks();
		const tasks = (await svc.list({ owner: slug, all: true })).filter((t) => !t.superseded);
		const path = this.pathFor(slug);
		const prev = this.readSnapshot(slug);
		if (!tasks.length && !prev && !existsSync(path)) return;
		const notices = fresh ?? prev?.notices ?? [];
		const { content, snapshot } = renderTasks(node?.title ?? slug, tasks, notices);
		mkdirSync(dirname(path), { recursive: true });
		mkdirSync(hubPaths.snapshots(), { recursive: true });
		// Snapshot first: the watcher compares the file hash with it to ignore our own write.
		writeFileSync(this.snapPath(slug), JSON.stringify({ path, hash: sha(content), tasks: snapshot, notices, format: VIEW_FORMAT } satisfies Snapshot, null, 1));
		const tmp = join(dirname(path), `.${basename(path)}.tmp`);
		writeFileSync(tmp, content);
		renameSync(tmp, path);
		this.watchDir(dirname(path));
	}

	/** Applies user edits from the file (if any) and rewrites the view. */
	sync(slug: string): Promise<void> {
		return this.serial(slug, async () => {
			const path = this.pathFor(slug);
			const snap = this.readSnapshot(slug);
			if (!snap || !existsSync(path)) return this.write(slug);
			const content = readFileSync(path, "utf8");
			if (sha(content) === snap.hash) return snap.format === VIEW_FORMAT ? undefined : this.write(slug); // our own write (rewritten once in a newer format)
			const svc = await this.tasks();
			const current = new Map((await svc.list({ owner: slug, all: true })).map((t) => [t.id, t]));
			const { changes, notices } = diffView(parseTasks(content), snap.tasks, current);
			const applied: string[] = [];
			const created = new Map<number, string>();
			for (const c of changes) {
				try {
					await this.apply(svc, slug, c, created);
					applied.push(describe(c));
				} catch (e) {
					const rule = e instanceof TaskRuleError ? e.rule : "beads";
					notices.push(`${describe(c)}${"id" in c ? ` on ${c.id}` : ""}: rejected (${rule}): ${(e as Error).message.replace(/^Rejected by rule "[^"]+": /, "")}`);
				}
			}
			logEvent("tasks", { op: "markdown-sync", origin: "markdown", node: slug, applied, notices });
			this.onNotice?.(slug, notices, applied);
			await this.write(slug, notices);
		});
	}

	private async apply(svc: TaskService, slug: string, c: MdChange, created: Map<number, string>): Promise<void> {
		switch (c.kind) {
			case "done":
				await svc.done(c.id, "Checked in Markdown", "markdown");
				return;
			case "reopen":
				await svc.reopen(c.id, "markdown");
				return;
			case "update":
				await svc.update(c.id, { title: c.title, due: c.due, description: c.description }, "markdown");
				return;
			case "link":
				await svc.link(c.dep, c.id, "blocks", "markdown");
				return;
			case "unlink":
				await svc.unlink(c.dep, c.id, "blocks", "markdown");
				return;
			case "create": {
				const parent = c.parent ?? (c.parentLine !== undefined ? created.get(c.parentLine) : undefined);
				if (c.parentLine !== undefined && !parent) throw new Error("its parent line was not applied");
				// Taken as written: without goal and checks it is a draft, which the hub completes with the user.
				const t = await svc.add({ owner: slug, title: c.title, description: c.description, parent, due: c.due, blockedBy: c.dependsOn }, "markdown");
				created.set(c.line, t.id);
			}
		}
	}

	private watchDir(dir: string): void {
		if (this.watchers.has(dir)) return;
		try {
			const w = watch(dir, (_event, name) => {
				if (!name || !String(name).endsWith(".md") || String(name).startsWith(".")) return;
				const slug = String(name).slice(0, -3);
				clearTimeout(this.timers.get(slug));
				this.timers.set(slug, setTimeout(() => void this.sync(slug), 300));
			});
			w.on("error", () => this.watchers.delete(dir));
			this.watchers.set(dir, w);
		} catch {
			// Directory vanished; the next write recreates it.
		}
	}

	/** On startup: pick up edits made while pi was not running, then write views for all nodes with tasks. */
	async start(): Promise<void> {
		const svc = await this.tasks();
		const owners = new Set((await svc.list({ all: true })).map((t) => t.owner).filter((o): o is string => !!o));
		for (const slug of owners) await this.sync(slug);
		this.watchDir(this.dir());
	}

	stop(): void {
		for (const w of this.watchers.values()) w.close();
		this.watchers.clear();
		for (const t of this.timers.values()) clearTimeout(t);
	}
}
