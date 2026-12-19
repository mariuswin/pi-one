/**
 * pi-one extension. Thin layer over core/: mode, hub map, notes, commands.
 *
 * Modes:
 * - hub:  started on purpose: `pi --hub` or PI_ONE_HUB=1 (in herdr: `hc run --name hub pi --hub`;
 *         in Emacs agent-shell: M-m U). The hub model keeps the overview of all nodes and moves
 *         information between them; node sessions run in herdr (core/node-sessions.ts).
 * - node: this pi session is a node's own session (opened by session_open / /open in herdr, M-m J
 *         in Emacs, or `pi -r`). Shared tools, the node's model class; it holds the node's lock.
 * - off:  any other pi session, or --no-hub.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { GraphError } from "../core/graph/store.ts";
import type { NodeRow } from "../core/graph/types.ts";
import type { Hub } from "../core/hub.ts";
import { buildHubMap, renderTree } from "../core/hub-context.ts";
import { acquireLock, nodeLockName } from "../core/lock.ts";
import { logEvent } from "../core/log.ts";
import { takeNotes } from "../core/notes.ts";
import { readHubState, writeHubState } from "../core/paths.ts";
import { loadPolicy } from "../core/policy/access.ts";
import { selectNodeTools } from "../core/policy/node-tools.ts";
import { resolveModelClass, type ResolvableClass } from "../core/runtime/models.ts";
import { NODE_MARKER } from "../core/session-marker.ts";
import { flagString, parseArgs } from "./args.ts";
import { registerPrivacyCommands, runOnboarding } from "./privacy.ts";
import { registerRenderers, setViewSink, showView } from "./render.ts";
import { HubState } from "./state.ts";
import { attachTaskEvents, registerTaskCommands } from "./tasks.ts";

const STATUS_WIDGET = "pi-one";
/** How often a hub turn may look for sessions started elsewhere and at herdr (the sweep looks every 30 min too). */
const DISCOVER_EVERY_MS = 60_000;

/** Switches this pi session to a model class of ~/.pi/hub/models.json (model and thinking level). */
async function applyModelClass(pi: ExtensionAPI, ctx: ExtensionContext, cls: ResolvableClass): Promise<{ ok: boolean; model?: Model<any>; fallback?: string }> {
	const r = resolveModelClass(cls, { getModel: (p: string, id: string) => ctx.modelRegistry.find(p, id) }, undefined);
	const ok = r.model ? await pi.setModel(r.model) : false;
	if (ok && r.thinking) pi.setThinkingLevel(r.thinking);
	return { ok, model: ok ? r.model : undefined, fallback: r.fallback ?? (r.model && !ok ? `no key for ${r.model.provider}` : undefined) };
}

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** pi's built-in tools and pi-one's own follow a kind's tool list; other packages' tools have their own switch. */
function ownTool(path: string | undefined): boolean {
	return !!path && (path.startsWith("builtin:") || path.startsWith(`${PACKAGE_ROOT}/`));
}

/**
 * A node's own session runs on the node's model class with the node's tools: the kind's tool list,
 * the policy's denies, and for a private node the trusted `private` model only and never the web
 * tools. When that model is not available, a private node's session refuses input instead of falling
 * back to pi's default.
 */
async function applyNodeClass(pi: ExtensionAPI, st: HubState, ctx: ExtensionContext, node: NodeRow, hub: Hub): Promise<void> {
	const priv = hub.graph.isPrivate(node.id);
	const kind = hub.kinds.get(node.kind);
	const { active, dropped } = selectNodeTools(
		pi.getAllTools().map((t) => ({ name: t.name, own: ownTool(t.sourceInfo?.path) })),
		{ kindTools: kind?.tools ?? ["*"], extensionTools: kind?.extensionTools ?? ["*"], private: priv, policy: loadPolicy().policy },
	);
	pi.setActiveTools(active);
	const off = dropped.filter((d) => d.reason !== "kind");
	if (off.length) logEvent("routing", { action: "node_tools_off", node: node.slug, tools: off.map((d) => `${d.name}:${d.reason}`) });
	const r = await applyModelClass(pi, ctx, priv ? "private" : node.model_class);
	if (priv) {
		// Kept there: a frontend's default model (agent-shell) or /model must not move it to another one.
		st.pinnedModel = r.model;
		if (!r.ok) {
			st.blockInput = `${node.slug} is private and its model class "private" is not usable here (${r.fallback ?? "model not available"}). Set it in ~/.pi/hub/models.json, then reopen this session.`;
			ctx.ui.notify(st.blockInput, "error");
		}
	} else if (!r.ok && r.fallback) ctx.ui.notify(`pi-one: ${node.slug} runs on pi's current model: ${r.fallback}.`, "warning");
}

export default function piOne(pi: ExtensionAPI): void {
	const st = new HubState(pi);
	/** Node ids with a session running in herdr, refreshed with the discovery pass (undefined: unknown). */
	let openNodes: Set<string> | undefined;
	pi.registerFlag("hub", { description: "Run this session as the pi-one hub (same as PI_ONE_HUB=1)", type: "boolean", default: false });
	pi.registerFlag("no-hub", { description: "Disable pi-one for this session", type: "boolean", default: false });
	registerRenderers(pi);
	registerNodeCommands(pi, st);
	registerTaskCommands(pi, st, slugCompletions(st));
	registerPrivacyCommands(pi, st, slugCompletions(st), () => updateStatus(st));

	pi.on("session_start", async (_e, ctx) => {
		setViewSink(ctx.mode === "tui" ? undefined : (v) => (st.ctx ?? ctx).ui.notify([v.title, ...v.lines].join("\n"), v.level ?? "info"));
	});

	pi.on("session_start", async (_event, ctx) => {
		if (pi.getFlag("no-hub")) return;
		const marker = ctx.sessionManager
			.getEntries()
			.find((e) => e.type === "custom" && (e as { customType?: string }).customType === NODE_MARKER) as { data?: { nodeId?: string } } | undefined;
		const file = ctx.sessionManager.getSessionFile();
		const probe = st.open(ctx);
		const self = (marker?.data?.nodeId && probe.graph.getNode(marker.data.nodeId)) || (file ? probe.graph.getBySessionFile(file) : undefined);
		if (self) {
			st.mode = "node";
			st.self = self;
			for (const t of probe.sharedTools(self)) pi.registerTool(t);
			ctx.ui.setStatus(STATUS_WIDGET, `◆ node ${self.slug}`);
			await applyNodeClass(pi, st, ctx, self, probe);
			// While this session is open, the session management does not merge or move it.
			const own = acquireLock(nodeLockName(self.id), "direct");
			if (own.ok) st.releaseLock = own.release;
			else ctx.ui.notify(`pi-one: another session of ${self.slug} is running (pid ${own.holder.pid}). Two sessions on one file interleave; close one.`, "warning");
			return;
		}
		await st.close();
		const wanted = pi.getFlag("hub") === true || process.env.PI_ONE_HUB === "1";
		if (!wanted) return;
		// One hub at a time.
		const lock = acquireLock("hub", ctx.mode);
		if (!lock.ok) {
			ctx.ui.notify(`pi-one: another hub (${lock.holder.owner}) is running (pid ${lock.holder.pid}). This session runs without the hub; close the other one first.`, "warning");
			return;
		}
		const hub = st.open(ctx);
		st.releaseLock = lock.release;
		st.mode = "hub";
		// The hub sees every node, so it runs on the trusted model: the private class of models.json.
		const model = await applyModelClass(pi, ctx, "private");
		if (!model.ok) ctx.ui.notify(`pi-one: the hub could not switch to your private model (${model.fallback ?? "not set in ~/.pi/hub/models.json"}); it runs on pi's current model.`, "warning");
		if (file) writeHubState({ hubSessionFile: file });
		for (const t of hub.sharedTools(undefined)) pi.registerTool(t);
		hub.events.on("notice", ({ level, text }) => st.ctx?.ui.notify(text, level));
		attachTaskEvents(pi, st, () => updateStatus(st));
		// Tell the user once if bd is missing; everything else keeps working.
		void hub.tasks().catch((e: Error) => ctx.ui.notify(e.message, "warning"));
		hub.events.on("graph_changed", ({ events, text }) => {
			// Undo reports itself through the command or tool that asked for it.
			if (events.length) (st.ctx ?? ctx).ui.notify(`Sessions: ${text}. /changes lists all, /undo <id> reverts.`, "info");
			void updateStatus(st);
		});
		const sweep = () => void hub.lifecycle.enqueue("sweep", () => hub.lifecycle.sweep());
		st.timers.push(setTimeout(sweep, 15_000));
		st.timers.push(setInterval(sweep, hub.lifecycle.config().sweepMinutes * 60_000));
		// First start: set up private folders and import existing sessions (every step asks first).
		if (!readHubState().onboarded && !hub.graph.listNodes().length) {
			setTimeout(() => void runOnboarding(pi, st, st.ctx ?? ctx).then(() => updateStatus(st)), 300);
		}
		await updateStatus(st);
	});

	pi.on("session_shutdown", async () => {
		await st.close();
	});

	pi.on("input", async (event, ctx) => {
		st.ctx = ctx;
		if (st.blockInput && event.source !== "extension") {
			ctx.ui.notify(st.blockInput, "error");
			return { action: "handled" };
		}
		const pinned = st.pinnedModel;
		if (pinned && (ctx.model?.provider !== pinned.provider || ctx.model?.id !== pinned.id)) {
			if (!(await pi.setModel(pinned))) {
				ctx.ui.notify(`pi-one: this private node must run on ${pinned.provider}/${pinned.id}, which is not usable now.`, "error");
				return { action: "handled" };
			}
			ctx.ui.notify(`pi-one: back on ${pinned.provider}/${pinned.id}; this node is private.`, "info");
		}
		return { action: "continue" };
	});

	pi.on("before_agent_start", async (event) => {
		if (st.mode === "hub" && st.hub) {
			const hub = st.hub;
			// Sessions started elsewhere since the last look, and which node sessions run in herdr, so this
			// turn already knows them (cheap: only files written since then are read). Synchronous discovery,
			// so it cannot interleave with a merge's writes.
			if (Date.now() - st.lastDiscover > DISCOVER_EVERY_MS) {
				st.lastDiscover = Date.now();
				try {
					hub.lifecycle.discover();
				} catch (e) {
					logEvent("lifecycle", { action: "failed", task: "discover", error: (e as Error).message });
				}
				openNodes = await hub.sessions.herdr.nodeTerminals().then(
					(m) => new Set(m.keys()),
					() => undefined,
				);
			}
			const { tasks, note } = await hub.readyTasks().catch(() => ({ tasks: [], note: "(tasks unavailable)" }));
			event.systemPromptOptions.sections ??= {};
			event.systemPromptOptions.sections["hub-map"] = buildHubMap({
				graph: hub.graph,
				ready: tasks,
				tasksNote: note,
				changes: hub.lifecycle.recent({ since: new Date(Date.now() - 86_400_000).toISOString(), limit: 8 }),
				untracked: hub.lifecycle.untracked(),
				open: openNodes,
			});
			const notes = takeNotes(hub.graph, null);
			if (notes) {
				notes.commit();
				return { message: { customType: "pi-one-note", content: notes.text, display: true } };
			}
		} else if (st.mode === "node" && st.self && st.hub) {
			const kind = st.hub.kinds.get(st.self.kind);
			event.systemPromptOptions.sections ??= {};
			event.systemPromptOptions.sections["hub-node"] = [kind?.systemPrompt, st.hub.nodeContext(st.self)].filter(Boolean).join("\n\n");
			// Notes left for this node: a message in the session, so later turns keep them.
			const notes = takeNotes(st.hub.graph, st.self.id);
			if (notes) {
				notes.commit();
				return { message: { customType: "pi-one-note", content: notes.text, display: true } };
			}
		}
	});

	pi.on("model_select", async (_e, ctx) => {
		st.ctx = ctx;
	});
}

export async function updateStatus(st: HubState): Promise<void> {
	const ctx = st.ctx;
	// The status line is a terminal widget.
	if (!ctx?.hasUI || ctx.mode !== "tui" || st.mode !== "hub" || !st.hub) return;
	const { tasks } = await st.hub.readyTasks().catch(() => ({ tasks: [] as unknown[] }));
	const line = `◆ hub · ${st.hub.graph.listNodes({ status: ["active", "dormant"] }).length} nodes · ready ${tasks.length}`;
	ctx.ui.setWidget(STATUS_WIDGET, [ctx.ui.theme.fg("accent", line)]);
}

// ------------------------------------------------------------------ commands

export function slugCompletions(st: HubState, includeArchived = false) {
	return (prefix: string) => {
		const nodes = st.hub?.graph.listNodes({ status: includeArchived ? undefined : ["active", "dormant"] }) ?? [];
		const items = nodes
			.filter((n) => n.slug.startsWith(prefix.trim()))
			.map((n) => ({ value: n.slug, label: n.slug, description: `${n.kind} · ${n.title}` }));
		return items.length ? items : null;
	};
}

function requireHub(st: HubState, ctx: ExtensionCommandContext): st is HubState & { hub: NonNullable<HubState["hub"]> } {
	if (st.mode === "hub" && st.hub) return true;
	ctx.ui.notify(st.mode === "node" ? "This is a node session. Use /hub to switch to the hub session." : "The hub is disabled in this session.", "warning");
	return false;
}

function report(ctx: ExtensionContext, e: unknown): void {
	const msg = e instanceof GraphError ? `${e.message} (rule ${e.rule})` : (e as Error).message;
	ctx.ui.notify(msg, "error");
}

function registerNodeCommands(pi: ExtensionAPI, st: HubState): void {
	pi.registerCommand("node", {
		description: "Create a node: /node <title> [--kind coding] [--parent <slug>] [--cwd <path>] [--private]",
		handler: async (args, ctx) => {
			if (!requireHub(st, ctx)) return;
			const p = parseArgs(args, ["private"]);
			const title = p.positional.join(" ").trim();
			if (!title) return ctx.ui.notify("Usage: /node <title> [--kind coding] [--parent <slug>] [--cwd <path>]", "warning");
			try {
				const kind = flagString(p.flags, "kind") ?? "general";
				const parentSlug = flagString(p.flags, "parent");
				const parent = parentSlug ? st.hub.graph.requireSlug(parentSlug) : undefined;
				let cwd = flagString(p.flags, "cwd")?.replace(/^~(?=$|\/)/, homedir());
				if (!cwd && kind === "coding") cwd = ctx.cwd;
				if (cwd && !existsSync(cwd)) return ctx.ui.notify(`Directory ${cwd} does not exist.`, "error");
				const node = st.hub.createNode({ kind, title, parentId: parent?.id, cwd: cwd ?? null, private: p.flags.private ? true : undefined });
				ctx.ui.notify(`Created ${node.slug} (${node.kind}${node.cwd ? ` in ${node.cwd}` : ""}). /open ${node.slug} to work in it.`, "info");
				await updateStatus(st);
			} catch (e) {
				report(ctx, e);
			}
		},
	});

	pi.registerCommand("hub", {
		description: "In a node session: switch this pi to the hub session",
		handler: async (_a, ctx) => {
			if (st.mode !== "node") return ctx.ui.notify(st.mode === "hub" ? "This is the hub." : "The hub is disabled in this session.", "info");
			const file = readHubState().hubSessionFile;
			if (file && existsSync(file)) await ctx.switchSession(file);
			else await ctx.newSession();
		},
	});

	pi.registerCommand("graph", {
		description: "Show the node hierarchy with one-line summaries",
		handler: async (args, ctx) => {
			if (!requireHub(st, ctx)) return;
			showView(pi, "Graph", renderTree(st.hub.graph, { includeArchived: args.includes("--all") }));
		},
	});

	pi.registerCommand("open", {
		description: "Open a node's own pi session in herdr (desktop or phone): /open <slug>",
		getArgumentCompletions: slugCompletions(st),
		handler: async (args, ctx) => {
			if (!requireHub(st, ctx)) return;
			try {
				const n = st.hub.graph.assertFocusable(st.hub.graph.requireSlug(args.trim()).id);
				const o = await st.hub.sessions.open(n);
				logEvent("routing", { action: "open", to: n.slug, started: o.started });
				ctx.ui.notify(`${n.slug} ${o.started ? "started" : "is running"} in herdr as ${o.name}. Pick it in the herdr app, or: hc attach ${o.name}`, "info");
			} catch (e) {
				report(ctx, e);
			}
		},
	});

	pi.registerCommand("summarize", {
		description: "Regenerate L0 and L1 summaries of a node: /summarize <slug>",
		getArgumentCompletions: slugCompletions(st),
		handler: async (args, ctx) => {
			if (!requireHub(st, ctx)) return;
			try {
				if (!args.trim()) return ctx.ui.notify("Usage: /summarize <slug>", "warning");
				const n = st.hub.graph.requireSlug(args.trim());
				ctx.ui.notify(`Summarizing ${n.slug}…`, "info");
				const s = await st.hub.summarize(n.id);
				showView(pi, `Summary · ${n.slug}`, [`L0: ${s.summary_l0 ?? ""}`, "", `L1: ${s.summary_l1 ?? ""}`]);
			} catch (e) {
				report(ctx, e);
			}
		},
	});

	pi.registerCommand("merge-sessions", {
		description: "Merge a node's open conversations (its pi session and Claude Code sessions) into one fresh pi session with a briefing: /merge-sessions <slug>",
		getArgumentCompletions: slugCompletions(st),
		handler: async (args, ctx) => {
			if (!requireHub(st, ctx)) return;
			const hub = st.hub;
			try {
				const n = hub.graph.requireSlug(args.trim());
				ctx.ui.notify(`Merging the conversations of ${n.slug}…`, "info");
				// In the lifecycle queue, so it never runs beside a sweep; its reason for refusing reaches the user.
				let failed: unknown;
				const e = await hub.lifecycle.enqueue(`merge sessions ${n.slug}`, async () => {
					try {
						const r = await hub.lifecycle.mergeSessions(n, false);
						if (r) hub.lifecycle.recordManual([r]);
						return r;
					} catch (err) {
						failed = err;
						return undefined;
					}
				});
				if (failed) report(ctx, failed);
				else if (!e) ctx.ui.notify(`${n.slug}: nothing merged.`, "warning");
			} catch (e) {
				report(ctx, e);
			}
		},
	});

	pi.registerCommand("changes", {
		description: "What the automatic session management did (merges, merged sessions, archive), with ids for /undo",
		handler: async (args, ctx) => {
			if (!requireHub(st, ctx)) return;
			const hub = st.hub;
			const n = args.trim() ? hub.graph.getBySlug(args.trim()) : undefined;
			const lines = n
				? hub.graph.lifecycleEvents({ nodeId: n.id, includeUndone: true }).map((e) => `${e.id} · ${e.at.slice(0, 16).replace("T", " ")} · ${hub.lifecycle.describe(e)}${e.undone_at ? " · undone" : ""}`)
				: hub.lifecycle.recent({ limit: 40, includeUndone: true });
			showView(pi, "Session changes", lines.length ? lines : ["No changes yet."]);
		},
	});

	pi.registerCommand("undo", {
		description: "Undo one change of the session management: /undo <id> (ids from /changes)",
		handler: async (args, ctx) => {
			if (!requireHub(st, ctx)) return;
			try {
				ctx.ui.notify(st.hub.lifecycle.undo(args.trim()), "info");
				await updateStatus(st);
			} catch (e) {
				report(ctx, e);
			}
		},
	});

	pi.registerCommand("restore", {
		description: "Bring an archived or dormant node back",
		getArgumentCompletions: slugCompletions(st, true),
		handler: async (args, ctx) => {
			if (!requireHub(st, ctx)) return;
			try {
				ctx.ui.notify(st.hub.lifecycle.restore(st.hub.graph.requireSlug(args.trim())), "info");
				await updateStatus(st);
			} catch (e) {
				report(ctx, e);
			}
		},
	});

	pi.registerCommand("archive", {
		description: "Archive a node (status only; nothing is deleted)",
		getArgumentCompletions: slugCompletions(st),
		handler: async (args, ctx) => {
			if (!requireHub(st, ctx)) return;
			try {
				const n = st.hub.graph.requireSlug(args.trim());
				const kids = st.hub.graph.children(n.id).filter((c) => c.status !== "archived");
				const ok = await ctx.ui.confirm(
					`Archive ${n.slug}?`,
					`The node stays in the graph and its session file is kept.${kids.length ? ` Its ${kids.length} child node(s) stay active.` : ""}`,
				);
				if (!ok) return;
				const e = st.hub.lifecycle.setStatus(n, "archived", "by command", false);
				logEvent("routing", { action: "archive", node: n.slug });
				ctx.ui.notify(`Archived ${n.slug}. /undo ${e.id} brings it back.`, "info");
				await updateStatus(st);
			} catch (e) {
				report(ctx, e);
			}
		},
	});
}
