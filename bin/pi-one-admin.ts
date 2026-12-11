/**
 * pi-one-admin: deliberate repairs of the node graph, for the hub (or you) to run against the live
 * graph (~/.pi/hub/graph.sqlite, or $PI_HUB_DIR/graph.sqlite) while pi and hubd are running.
 *
 *   node --experimental-transform-types --no-warnings bin/pi-one-admin.ts <command> …
 *
 * Every change is one short transaction through the graph store and is recorded as a lifecycle
 * event (shown by /changes, reverted by /undo <id> or `pi-one-admin undo <id>`). The tool works on
 * identifiers only: it never reads or prints summaries, briefs or session contents.
 */
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { GraphStore } from "../core/graph/store.ts";
import type { LifecycleEventRow, NodeRow } from "../core/graph/types.ts";
import { describeRepair, moveCwd, reassignSessions, RepairError, reparent, setPrivacy, staleSummaries, undoRepairById } from "../core/lifecycle/repair.ts";
import { logEvent } from "../core/log.ts";
import { hubPaths } from "../core/paths.ts";

const USAGE = `pi-one-admin — graph repairs (recorded, undoable)

  reparent <slug> <parent-slug|->       move a node and its subtree ("-" = top level)
  privacy <slug> --private|--public     set the node's own private flag [--force]
  move-cwd <slug> <dir>                 point the node at another existing folder [--force]
  reassign-sessions <from> <to> --session <id|path> [--session …]
                                        hand past sessions to another node
  stale-summaries <slug>                refresh the node's summary on the next pass
  show <slug> [--json]                  structural facts of a node (no summaries)
  undo <change-id>                      revert a change made by this tool

Changes are listed by /changes in the hub and reverted by /undo there, too.`;

export interface Io {
	out: (s: string) => void;
	err: (s: string) => void;
}

class UsageError extends Error {}

const busy = (e: unknown) => /database is locked|SQLITE_BUSY|database table is locked/i.test(String((e as Error)?.message ?? e));

/** Runs fn again while the database is busy (the hub or hubd holds a write lock), up to ~30 s. */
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

function flags(args: string[]) {
	const positional: string[] = [];
	const named = new Map<string, string[]>();
	for (let i = 0; i < args.length; i++) {
		const a = args[i]!;
		if (a === "--session") {
			const v = args[++i];
			if (!v) throw new UsageError("--session needs a value.");
			named.set("session", [...(named.get("session") ?? []), v]);
		} else if (a.startsWith("--")) named.set(a.slice(2), ["1"]);
		else positional.push(a);
	}
	const has = (k: string) => named.has(k);
	return { positional, has, sessions: named.get("session") ?? [], named };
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

function done(graph: GraphStore, io: Io, e: LifecycleEventRow, verb = "Recorded"): void {
	const node = graph.getNode(e.node_id)?.slug;
	logEvent("lifecycle", { action: e.undone_at ? "undo" : e.action, event: e.id, node, other: e.other_id ? graph.getNode(e.other_id)?.slug : null, by: "pi-one-admin" });
	io.out(`${verb} ${e.id}: ${describeRepair(graph, e)}`);
	if (!e.undone_at) io.out(`Undo with: pi-one-admin undo ${e.id}  (or /undo ${e.id} in the hub)`);
}

export async function main(argv: string[], io: Io = { out: (s) => console.log(s), err: (s) => console.error(s) }, dbPath = hubPaths.graph()): Promise<number> {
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
				const [slug] = want(f.positional, 1, "privacy <slug> --private|--public [--force]");
				if (f.has("private") === f.has("public")) throw new UsageError("Give exactly one of --private or --public.");
				done(g, io, await retryBusy(() => setPrivacy(g, slug!, f.has("private"), { force: f.has("force") })));
				return 0;
			}
			case "move-cwd": {
				const [slug, dir] = want(f.positional, 2, "move-cwd <slug> <dir> [--force]");
				done(g, io, await retryBusy(() => moveCwd(g, slug!, dir!, { force: f.has("force") })));
				return 0;
			}
			case "reassign-sessions": {
				const [from, to] = want(f.positional, 2, "reassign-sessions <from-slug> <to-slug> --session <id|path> [--session …]");
				done(g, io, await retryBusy(() => reassignSessions(g, from!, to!, f.sessions)));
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
			case "undo": {
				const [id] = want(f.positional, 1, "undo <change-id>");
				done(g, io, await retryBusy(() => undoRepairById(g, id!)), "Undone");
				return 0;
			}
			default:
				throw new UsageError(`Unknown command "${cmd}".\n\n${USAGE}`);
		}
	} catch (e) {
		const known = e instanceof RepairError || e instanceof UsageError || (e as { name?: string }).name === "GraphError";
		io.err(known ? (e as Error).message : `Failed: ${(e as Error).message}`);
		return e instanceof UsageError ? 2 : 1;
	} finally {
		graph?.close();
	}
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	process.exitCode = await main(process.argv.slice(2));
}
