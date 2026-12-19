/**
 * pi-one-admin: deliberate repairs of the node graph, for the hub (or you) to run against the live
 * graph (~/.pi/hub/graph.sqlite, or $PI_HUB_DIR/graph.sqlite) while pi is running.
 *
 *   node --experimental-transform-types --no-warnings bin/pi-one-admin.ts <command> …
 *
 * Every change is one short transaction through the graph store and is recorded as a lifecycle
 * event (shown by /changes, reverted by /undo <id> or `pi-one-admin undo <id>`). The tool works on
 * identifiers only: it never prints summaries, briefs or session contents. Only classify-sessions
 * and reassign-sessions --match read session text, locally, and print ids and hit counts.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { checkTaskSpec, taskBody } from "../core/tasks/standard.ts";
import { openConversations } from "../core/lifecycle/conversations.ts";
import type { NewTask, Task, TaskOrigin } from "../core/tasks/types.ts";
import { pathToFileURL } from "node:url";
import { GraphStore } from "../core/graph/store.ts";
import type { LifecycleEventRow, NodeNoteRow, NodeRow } from "../core/graph/types.ts";
import { addNote } from "../core/notes.ts";
import { NodeSessions } from "../core/node-sessions.ts";
import type { ModelClass } from "../core/graph/types.ts";
import {
	checkRename,
	classifySessions,
	describeRepair,
	moveCwd,
	reassignSessions,
	RepairError,
	type RenameUndo,
	renameNode,
	reparent,
	type SessionClass,
	setPrivacy,
	staleSummaries,
	undoRepairById,
} from "../core/lifecycle/repair.ts";
import { lockHolder, nodeLockName } from "../core/lock.ts";
import { logEvent } from "../core/log.ts";
import { hubPaths } from "../core/paths.ts";
import { BdClient, BdMissingError } from "../core/tasks/bd.ts";
import { TaskService } from "../core/tasks/service.ts";

/** The task side of a rename: Beads stores each task's owner as the label node:<slug>. */
export interface OwnerLabels {
	ownedCount(slug: string): Promise<number>;
	renameOwner(from: string, to: string): Promise<number>;
	/** Only task-add needs it. */
	add?(input: NewTask, origin?: TaskOrigin): Promise<Task>;
}

/** The hub's Beads database, or null when there is none yet (no tasks to hand over). */
function hubTasks(): OwnerLabels | null {
	const beadsDir = hubPaths.beads();
	return existsSync(beadsDir) ? new TaskService(new BdClient({ beadsDir })) : null;
}

const USAGE = `pi-one-admin — graph repairs (recorded, undoable)

  reparent <slug> <parent-slug|->       move a node and its subtree ("-" = top level)
  privacy <slug> [--private|--public] [--kind K] [--model-class strong|medium|cheap] [--force]
                                        set the node's own private flag and/or kind, model class
  move-cwd <slug> <dir>                 point the node at another existing folder [--force]
  rename <slug> <new-slug>              give a node another slug; its id stays. Sessions, items,
                                        history and grants are keyed by id or path and stay put.
                                        Named by slug and moved along: the workspace folder
                                        ~/.pi/hub/nodes/<slug> (node folders and grants inside it
                                        follow), the task view Tasks/<slug>.md with its snapshot,
                                        and the owner label of the node's tasks in Beads
  reassign-sessions <from> <to> --session <id|path> [--session …]
                                        hand past sessions to another node
  reassign-sessions <from> <to> --match P [--match …] --other P [--other …] [--dry-run]
                                        hand over the sessions that are only about the topic;
                                        mixed ones are listed and stay
  classify-sessions <slug> --match P … [--other P …]
                                        sort the node's sessions by topic (ids and counts only)
  stale-summaries <slug>                refresh the node's summary on the next pass
  show <slug> [--json]                  structural facts of a node (no summaries)
  sessions [--json] [--all]             the sessions you can jump into: each node's own pi session
                                        and its Claude Code sessions, newest first (M-m J in Emacs);
                                        --all includes archived nodes and merged sessions
  open <slug> [--json]                  open the node's pi session in herdr (started if not running; a node
                                        without a session gets one), for the herdr app or hc attach
  note (<slug> | --hub) (--text T | --file F) [--from NAME]
                                        leave a note for a node (or the hub session): it becomes part of
                                        that session at its next turn (a session you open, or a hub turn)
  task-add <slug> --title T --goal G --done D [--done D …] [--context C] [--parent ID]
           [--blocked-by ID …] [--due YYYY-MM-DD]
                                        add a task in the pi-one task standard (docs/architecture.md#tasks)
  undo <change-id>                      revert a change made by this tool

Patterns are case-insensitive regular expressions matched against whole words of the user and
assistant messages (not tool output or metadata). Nothing of the matched text is printed.
Changes are listed by /changes in the hub and reverted by /undo there, too.`;

export interface Io {
	out: (s: string) => void;
	err: (s: string) => void;
}

class UsageError extends Error {}

const busy = (e: unknown) => /database is locked|SQLITE_BUSY|database table is locked/i.test(String((e as Error)?.message ?? e));

/** Runs fn again while the database is busy (the hub holds a write lock), up to ~30 s. */
export async function retryBusy<T>(fn: () => T, attempts = 8): Promise<T> {
	for (let i = 0; ; i++) {
		try {
			return fn();
		} catch (e) {
			if (!busy(e) || i >= attempts - 1) throw e;
			await new Promise((r) => setTimeout(r, Math.min(4000, 250 * 2 ** i)));
		}
	}
}

/** Flags that take a value (repeatable ones collect all values). */
const VALUED = new Set(["session", "match", "other", "kind", "model-class", "title", "goal", "done", "context", "parent", "blocked-by", "due", "text", "file", "from"]);

function flags(args: string[]) {
	const positional: string[] = [];
	const named = new Map<string, string[]>();
	for (let i = 0; i < args.length; i++) {
		const a = args[i]!;
		const key = a.slice(2);
		if (a.startsWith("--") && VALUED.has(key)) {
			const v = args[++i];
			if (v === undefined || v === "") throw new UsageError(`${a} needs a value.`);
			named.set(key, [...(named.get(key) ?? []), v]);
		} else if (a.startsWith("--")) named.set(key, ["1"]);
		else positional.push(a);
	}
	const has = (k: string) => named.has(k);
	const one = (k: string) => {
		const v = named.get(k);
		if (v && v.length > 1) throw new UsageError(`--${k} can be given once.`);
		return v?.[0];
	};
	return { positional, has, one, sessions: named.get("session") ?? [], match: named.get("match") ?? [], other: named.get("other") ?? [], named };
}

function want(positional: string[], n: number, usage: string): string[] {
	if (positional.length !== n) throw new UsageError(`Usage: ${usage}`);
	return positional;
}

/** Structural facts only: no title, summary, brief or session content. */
export function structure(graph: GraphStore, n: NodeRow) {
	const parent = n.parent_id ? graph.getNode(n.parent_id) : undefined;
	const inheritedFrom = n.private ? null : (graph.ancestors(n.id).find((a) => a.private === 1)?.slug ?? null);
	const sources = graph.sessionSources(n.id);
	return {
		id: n.id,
		slug: n.slug,
		kind: n.kind,
		parent: parent?.slug ?? null,
		children: graph.children(n.id).map((c) => c.slug),
		status: n.status,
		private: graph.isPrivate(n.id),
		privateFlag: n.private === 1,
		privateInheritedFrom: inheritedFrom,
		modelClass: n.model_class,
		effectiveModelClass: graph.isPrivate(n.id) ? "private" : n.model_class,
		cwd: n.cwd,
		hasLiveSession: !!n.session_file,
		pastSessions: sources.filter((s) => s.adopted !== 1).length,
		sessions: sources.length,
		grants: graph.ownGrants(n.id).map((g) => `${g.mode} ${g.path}`),
		summaryStale: !!n.last_active && (!n.summary_at || n.summary_at < n.last_active),
		mergedInto: n.merged_into ? (graph.getNode(n.merged_into)?.slug ?? n.merged_into) : null,
		lastActive: n.last_active,
	};
}

/** A session the user can open directly (Emacs M-m J): a node's live pi session or a Claude Code session. */
export interface JumpSession {
	node: string;
	title: string;
	private: boolean;
	tool: "pi" | "claude";
	id: string;
	cwd: string;
	path: string;
	updated: string | null;
	/** Someone has the node's own session open, or the hub runs a turn in it (pi only). */
	open?: string;
}

export function jumpSessions(g: GraphStore, opts: { all?: boolean } = {}): JumpSession[] {
	const out: JumpSession[] = [];
	for (const n of g.listNodes(opts.all ? {} : { status: ["active", "dormant"] })) {
		if (n.merged_into) continue;
		const base = { node: n.slug, title: n.title, private: g.isPrivate(n.id) };
		// Sessions merged into the node's one session are left out (--all shows them).
		for (const c of openConversations(g, n, { includeFolded: opts.all })) {
			const lock = c.live ? lockHolder(nodeLockName(n.id)) : undefined;
			out.push({ ...base, tool: c.tool, id: c.id, cwd: c.cwd, path: c.path, updated: c.updated ?? null, ...(lock ? { open: `${lock.owner} pid ${lock.pid}` } : {}) });
		}
	}
	return out.sort((a, b) => (b.updated ?? "").localeCompare(a.updated ?? ""));
}

/** One line per session: ids, verdict and counts, never text. */
function classLine(c: SessionClass): string {
	return `${c.sessionId ?? "-"}  ${c.tool.padEnd(6)} ${c.verdict.padEnd(10)} topic ${String(c.topicHits).padStart(4)}  other ${String(c.otherHits).padStart(4)}  of ${String(c.messages).padStart(4)}${c.live ? "  (live session, never moved)" : ""}  ${c.path}`;
}

function done(graph: GraphStore, io: Io, e: LifecycleEventRow, verb = "Recorded"): void {
	const node = graph.getNode(e.node_id)?.slug;
	logEvent("lifecycle", { action: e.undone_at ? "undo" : e.action, event: e.id, node, other: e.other_id ? graph.getNode(e.other_id)?.slug : null, by: "pi-one-admin" });
	io.out(`${verb} ${e.id}: ${describeRepair(graph, e)}`);
	if (!e.undone_at) io.out(`Undo with: pi-one-admin undo ${e.id}  (or /undo ${e.id} in the hub)`);
}

export async function main(
	argv: string[],
	io: Io = { out: (s) => console.log(s), err: (s) => console.error(s) },
	dbPath = hubPaths.graph(),
	tasks: () => OwnerLabels | null = hubTasks,
): Promise<number> {
	const [cmd, ...rest] = argv;
	if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
		io.out(USAGE);
		return cmd ? 0 : 2;
	}
	let graph: GraphStore | undefined;
	try {
		const f = flags(rest);
		if (dbPath !== ":memory:" && !existsSync(dbPath)) throw new RepairError(`No graph at ${dbPath} (set PI_HUB_DIR?).`);
		graph = await retryBusy(() => new GraphStore(dbPath));
		const g = graph;
		switch (cmd) {
			case "reparent": {
				const [slug, parent] = want(f.positional, 2, "reparent <slug> <parent-slug|->");
				done(g, io, await retryBusy(() => reparent(g, slug!, parent === "-" || parent === "" || parent === "top" ? null : parent!)));
				return 0;
			}
			case "privacy": {
				const [slug] = want(f.positional, 1, "privacy <slug> [--private|--public] [--kind K] [--model-class C] [--force]");
				if (f.has("private") && f.has("public")) throw new UsageError("Give only one of --private or --public.");
				const kind = f.one("kind");
				const modelClass = f.one("model-class") as ModelClass | undefined;
				if (!f.has("private") && !f.has("public") && kind === undefined && modelClass === undefined) throw new UsageError("Give --private, --public, --kind or --model-class.");
				const flag = f.has("private") ? true : f.has("public") ? false : null;
				done(g, io, await retryBusy(() => setPrivacy(g, slug!, flag, { force: f.has("force"), kind, modelClass })));
				return 0;
			}
			case "move-cwd": {
				const [slug, dir] = want(f.positional, 2, "move-cwd <slug> <dir> [--force]");
				done(g, io, await retryBusy(() => moveCwd(g, slug!, dir!, { force: f.has("force") })));
				return 0;
			}
			case "reassign-sessions": {
				const [from, to] = want(f.positional, 2, "reassign-sessions <from-slug> <to-slug> (--session <id|path> … | --match P … --other P …) [--dry-run]");
				if (f.sessions.length && f.match.length) throw new UsageError("Give either --session or --match, not both.");
				if (!f.match.length) {
					if (f.has("dry-run")) throw new UsageError("--dry-run works with --match.");
					done(g, io, await retryBusy(() => reassignSessions(g, from!, to!, f.sessions)));
					return 0;
				}
				// Without other-topic patterns a mixed session would pass as topic-only.
				if (!f.other.length) throw new UsageError("--match needs at least one --other pattern for what else the source node works on, so mixed sessions are recognised.");
				const classes = classifySessions(g, from!, f.match, f.other);
				for (const c of classes) io.out(classLine(c));
				const pick = classes.filter((c) => c.verdict === "topic" && !c.live);
				const mixed = classes.filter((c) => c.verdict === "mixed");
				const live = classes.filter((c) => c.live && (c.verdict === "topic" || c.verdict === "mixed"));
				io.out(`${pick.length} topic-only session(s) to move, ${mixed.length} mixed (stay with ${from}), ${classes.length - pick.length - mixed.length} other/none/unreadable.`);
				if (live.length) io.out(`The live session of ${from} touches the topic (${live.map((c) => c.sessionId ?? c.path).join(", ")}); it cannot be moved.`);
				if (f.has("dry-run")) return 0;
				if (!pick.length) throw new RepairError("No topic-only past session to move.");
				done(g, io, await retryBusy(() => reassignSessions(g, from!, to!, pick.map((c) => c.path))));
				return 0;
			}
			case "classify-sessions": {
				const [slug] = want(f.positional, 1, "classify-sessions <slug> --match P … [--other P …]");
				for (const c of classifySessions(g, slug!, f.match, f.other)) io.out(classLine(c));
				return 0;
			}
			case "rename": {
				const [slug, to] = want(f.positional, 2, "rename <slug> <new-slug>");
				checkRename(g, slug!, to!);
				const t = tasks();
				let handed = 0;
				if (t) {
					try {
						if ((await t.ownedCount(to!)) > 0) throw new RepairError(`Beads has tasks labelled node:${to} already; they would join ${slug}. Pick another slug.`);
						// Tasks first: the hub's task view watcher then never rebuilds the view under the old name.
						handed = await t.renameOwner(slug!, to!);
					} catch (e) {
						if (!(e instanceof BdMissingError)) throw e;
						io.err(`Beads (bd) is not installed here; the node's tasks keep the label node:${slug}. Run later: bd label rename node:${slug} node:${to}`);
					}
				}
				let e: LifecycleEventRow;
				try {
					e = await retryBusy(() => renameNode(g, slug!, to!));
				} catch (err) {
					if (handed) await t!.renameOwner(to!, slug!);
					throw err;
				}
				if (t) await t.renameOwner(slug!, to!).catch(() => 0); // tasks added in between
				done(g, io, e);
				if (handed) io.out(`${handed} task(s) now owned by ${to}.`);
				return 0;
			}
			case "stale-summaries": {
				const [slug] = want(f.positional, 1, "stale-summaries <slug>");
				done(g, io, await retryBusy(() => staleSummaries(g, slug!)));
				return 0;
			}
			case "show": {
				const [slug] = want(f.positional, 1, "show <slug> [--json]");
				const n = g.getBySlug(slug!);
				if (!n) throw new RepairError(`No node with slug "${slug}".`);
				const s = structure(g, n);
				if (f.has("json")) io.out(JSON.stringify(s, null, 2));
				else for (const [k, v] of Object.entries(s)) io.out(`${k.padEnd(22)} ${Array.isArray(v) ? v.join(", ") || "-" : (v ?? "-")}`);
				return 0;
			}
			case "sessions": {
				const list = jumpSessions(g, { all: f.has("all") });
				if (f.has("json")) io.out(JSON.stringify(list, null, 2));
				else for (const j of list) io.out(`${j.node.padEnd(24)} ${j.tool.padEnd(6)} ${j.id.slice(0, 8)}  ${(j.updated ?? "").slice(0, 16).replace("T", " ")}${j.open ? `  (open: ${j.open})` : ""}  ${j.cwd}`);
				return 0;
			}
			case "open": {
				const [slug] = want(f.positional, 1, "open <slug> [--json]");
				const node = g.getBySlug(slug!);
				if (!node) throw new RepairError(`No node with slug "${slug}".`);
				let o;
				try {
					o = await new NodeSessions(g).open(node);
				} catch (e) {
					throw new RepairError((e as Error).message);
				}
				if (f.has("json")) io.out(JSON.stringify({ node: node.slug, name: o.name, terminal: o.terminal.address, started: o.started, session: o.sessionFile }));
				else io.out(`${node.slug} ${o.started ? "started" : "is running"} in herdr as ${o.name} (${o.terminal.address}). Attach: hc attach ${o.name}`);
				return 0;
			}
			case "note": {
				const toHub = f.has("hub");
				if (toHub && f.positional.length) throw new UsageError("Give a slug or --hub, not both.");
				const [slug] = toHub ? [] : want(f.positional, 1, "note (<slug> | --hub) (--text T | --file F) [--from NAME]");
				const node = toHub ? undefined : g.getBySlug(slug!);
				if (!toHub && !node) throw new RepairError(`No node with slug "${slug}".`);
				const file = f.one("file");
				const text = file ? readFileSync(file, "utf8") : (f.one("text") ?? "");
				if (!text.trim()) throw new UsageError("Give --text or --file.");
				let n: NodeNoteRow;
				try {
					n = await retryBusy(() => addNote(g, node?.id ?? null, f.one("from") ?? "user", text));
				} catch (e) {
					throw new RepairError((e as Error).message);
				}
				const pending = g.pendingNodeNotes(node?.id ?? null).length;
				io.out(node ? `Note ${n.id} for ${node.slug} is waiting (${pending} pending); it is delivered at the node's next turn.` : `Note ${n.id} for the hub is waiting (${pending} pending); it is delivered when you next talk to the hub.`);
				return 0;
			}
			case "task-add": {
				const [slug] = want(f.positional, 1, "task-add <slug> --title T --goal G --done D [--done D …] [--context C] [--parent ID] [--blocked-by ID …] [--due YYYY-MM-DD]");
				const node = g.getBySlug(slug!);
				if (!node) throw new RepairError(`No node with slug "${slug}".`);
				const title = f.one("title") ?? "";
				const spec = { goal: f.one("goal") ?? "", doneWhen: f.named.get("done") ?? [], context: f.one("context") };
				try {
					checkTaskSpec(title, spec);
				} catch (e) {
					throw new UsageError((e as Error).message);
				}
				const t = tasks();
				if (!t?.add) throw new RepairError("No Beads database yet: start the hub once (it creates ~/.pi/hub/beads).");
				const task = await t.add(
					{ owner: node.slug, title: title.trim(), description: taskBody(spec), parent: f.one("parent"), blockedBy: f.named.get("blocked-by"), due: f.one("due") },
					"user",
				);
				io.out(`Created ${task.id} ${task.title} (@${node.slug}${task.due ? `, due ${task.due}` : ""}${task.parent ? `, parent ${task.parent}` : ""})`);
				return 0;
			}
			case "undo": {
				const [id] = want(f.positional, 1, "undo <change-id>");
				const ev = g.getLifecycleEvent(id!);
				const ren = ev?.action === "rename" && !ev.undone_at ? (JSON.parse(ev.undo) as RenameUndo) : null;
				const t = ren ? tasks() : null;
				// A rename: tasks go back to the old slug first, for the same reason as in rename.
				const handed = ren && t ? await t.renameOwner(ren.to, ren.from).catch((e) => (e instanceof BdMissingError ? 0 : Promise.reject(e))) : 0;
				try {
					done(g, io, await retryBusy(() => undoRepairById(g, id!)), "Undone");
				} catch (err) {
					if (ren && t && handed) await t.renameOwner(ren.from, ren.to);
					throw err;
				}
				if (handed) io.out(`${handed} task(s) owned by ${ren!.from} again.`);
				return 0;
			}
			default:
				throw new UsageError(`Unknown command "${cmd}".\n\n${USAGE}`);
		}
	} catch (e) {
		const known = e instanceof RepairError || e instanceof UsageError || ["GraphError", "TaskRuleError"].includes((e as { name?: string }).name ?? "");
		io.err(known ? (e as Error).message : `Failed: ${(e as Error).message}`);
		return e instanceof UsageError ? 2 : 1;
	} finally {
		graph?.close();
	}
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	process.exitCode = await main(process.argv.slice(2));
}
