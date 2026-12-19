import { homedir } from "node:os";
/**
 * pi-one hub extension. Thin layer over core/: commands, routing, widget, rendering.
 *
 * Modes:
 * - hub:  started on purpose: `pi --hub` or PI_ONE_HUB=1 (Emacs agent-shell, M-m U). Input goes
 *         to the focused node, or to the hub model when nothing is focused.
 * - node: this pi session is a node's own session (M-m J in Emacs, /open or `pi -r`). Shared tools only; it
 *         holds the node's lock so that the hub does not write the same session meanwhile.
 * - off:  any other pi session, or --no-hub.
 */
import { existsSync } from "node:fs";
import type { Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { GraphError } from "../core/graph/store.ts";
import type { NodeRow } from "../core/graph/types.ts";
import { buildHubMap, CLAUDE_RESULT_TYPE, NODE_REPLY_TYPE, renderTree, trimHubContext } from "../core/hub-context.ts";
import { ResultInbox, resultMessage } from "../core/claude/jobs.ts";
import { logEvent } from "../core/log.ts";
import { readHubState, writeHubState } from "../core/paths.ts";
import { NODE_MARKER, type NodeTurnResult } from "../core/runtime/runtime.ts";
import { flagString, parseArgs } from "./args.ts";
import { type NodeReplyDetails, registerRenderers, setViewSink, showView } from "./render.ts";
import { FOCUS_ENTRY, HubState } from "./state.ts";
import { registerPrivacyCommands, runOnboarding } from "./privacy.ts";
import { registerHubTools } from "./hub-tools.ts";
import { registerJobCommands } from "./jobs.ts";
import { acquireLock, nodeLockName } from "../core/lock.ts";
import type { Hub } from "../core/hub.ts";
import { loadPolicy } from "../core/policy/access.ts";
import { selectNodeTools } from "../core/policy/node-tools.ts";
import { resolveModelClass, type ResolvableClass } from "../core/runtime/models.ts";
import { attachTaskEvents, registerTaskCommands } from "./tasks.ts";
import { takeNotes } from "../core/notes.ts";

const STATUS_WIDGET = "pi-one";
const STREAM_WIDGET = "pi-one-stream";
const KEEP_TURNS = 6;
const IDLE_DISPOSE_MS = 30 * 60_000;
/** How often a hub turn may look for sessions started elsewhere (the sweep looks every 30 min too). */
const DISCOVER_EVERY_MS = 60_000;


/** Switches this pi session to a model class of ~/.pi/hub/models.json (model and thinking level). */
async function applyModelClass(pi: ExtensionAPI, ctx: ExtensionContext, cls: ResolvableClass): Promise<{ ok: boolean; model?: Model<any>; fallback?: string }> {
	const r = resolveModelClass(cls, { getModel: (p: string, id: string) => ctx.modelRegistry.find(p, id) }, undefined);
	const ok = r.model ? await pi.setModel(r.model) : false;
	if (ok && r.thinking) pi.setThinkingLevel(r.thinking);
	return { ok, model: ok ? r.model : undefined, fallback: r.fallback ?? (r.model && !ok ? `no key for ${r.model.provider}` : undefined) };
}

/**
 * A node's own session (M-m J) runs like the hub would run it: on the node's model class, and a
 * private node only on the trusted `private` model and without web tools. When that model is not
 * available, a private node's session refuses input instead of falling back to pi's default.
 */
async function applyNodeClass(pi: ExtensionAPI, st: HubState, ctx: ExtensionContext, node: NodeRow, hub: Hub): Promise<void> {
	const priv = hub.graph.isPrivate(node.id);
	const r = await applyModelClass(pi, ctx, priv ? "private" : node.model_class);
	const ok = r.ok;
	if (priv) {
		const { active } = selectNodeTools(
			pi.getAllTools().map((t) => ({ name: t.name, own: true })),
			{ kindTools: ["*"], extensionTools: ["*"], private: true, policy: loadPolicy().policy },
		);
		pi.setActiveTools(active);
		// Kept there: a frontend's default model (agent-shell) or /model must not move it to another one.
		st.pinnedModel = r.model;
		if (!ok) {
			st.blockInput = `${node.slug} is private and its model class "private" is not usable here (${r.fallback ?? "model not available"}). Set it in ~/.pi/hub/models.json, then reopen this session.`;
			ctx.ui.notify(st.blockInput, "error");
		}
	} else if (!ok && r.fallback) ctx.ui.notify(`pi-one: ${node.slug} runs on pi's current model: ${r.fallback}.`, "warning");
}

export default function piOne(pi: ExtensionAPI): void {
	const st = new HubState(pi);
	pi.registerFlag("hub", { description: "Run this session as the pi-one hub (same as PI_ONE_HUB=1)", type: "boolean", default: false });
	pi.registerFlag("no-hub", { description: "Disable pi-one for this session", type: "boolean", default: false });
	registerRenderers(pi);
	registerNodeCommands(pi, st);
	registerTaskCommands(pi, st, slugCompletions(st));
	registerPrivacyCommands(pi, st, slugCompletions(st), () => updateStatus(st));
	registerJobCommands(pi, st);
	pi.on("session_start", async (_e, ctx) => {
		setViewSink(ctx.mode === "tui" ? undefined : (v) => (st.ctx ?? ctx).ui.notify([v.title, ...v.lines].join("\n"), v.level ?? "info"));
	});

	pi.on("session_start", async (_event, ctx) => {
		if (pi.getFlag("no-hub")) return;
		const marker = ctx.sessionManager
			.getEntries()
			.find((e) => e.type === "custom" && (e as { customType?: string }).customType === NODE_MARKER) as { data?: { nodeId?: string } } | undefined;
		const file = ctx.sessionManager.getSessionFile();
		// Decide the mode before opening heavy services.
		const probe = st.open(ctx, false);
		const self = (marker?.data?.nodeId && probe.graph.getNode(marker.data.nodeId)) || (file ? probe.graph.getBySessionFile(file) : undefined);
		if (self) {
			st.mode = "node";
			st.self = self;
			for (const t of probe.sharedTools(self)) pi.registerTool(t);
			ctx.ui.setStatus(STATUS_WIDGET, `◆ node ${self.slug}`);
			await applyNodeClass(pi, st, ctx, self, probe);
			// While this session is open, the hub neither sends turns here nor compacts it.
			const own = acquireLock(nodeLockName(self.id), "direct");
			if (own.ok) st.releaseLock = own.release;
			else {
				const who = own.holder.owner === "direct" ? "another session of this node" : "the hub (a turn in this node)";
				ctx.ui.notify(`pi-one: ${who} is running (pid ${own.holder.pid}). Wait until it is done before you continue here.`, "warning");
			}
			return;
		}
		await st.close();
		const wanted = pi.getFlag("hub") === true || process.env.PI_ONE_HUB === "1";
		if (!wanted) return;
		// One hub at a time: two hubs would run the same node sessions together.
		const lock = acquireLock("hub", ctx.mode);
		if (!lock.ok) {
			ctx.ui.notify(`pi-one: another hub (${lock.holder.owner}) is running (pid ${lock.holder.pid}). This session runs without the hub; close the other one first.`, "warning");
			return;
		}
		st.releaseLock = lock.release;
		const hub = st.open(ctx, true);
		st.mode = "hub";
		// The hub sees every node, so it runs on the trusted model: the private class of models.json.
		const model = await applyModelClass(pi, ctx, "private");
		if (!model.ok) ctx.ui.notify(`pi-one: the hub could not switch to your private model (${model.fallback ?? "not set in ~/.pi/hub/models.json"}); it runs on pi's current model.`, "warning");
		if (file) writeHubState({ hubSessionFile: file });
		for (const t of hub.sharedTools(undefined)) pi.registerTool(t);
		registerHubTools(pi, st);
		// Restore focus from the last focus entry.
		const last = ctx.sessionManager
			.getEntries()
			.filter((e) => e.type === "custom" && (e as { customType?: string }).customType === FOCUS_ENTRY)
			.at(-1) as { data?: { nodeId?: string | null } } | undefined;
		const id = last?.data?.nodeId;
		const n = id ? hub.graph.getNode(id) : undefined;
		st.focusId = n && n.status !== "archived" ? n.id : undefined;
		hub.events.on("notice", ({ level, text }) => st.ctx?.ui.notify(text, level));
		attachTaskEvents(pi, st, () => updateStatus(st));
		// Tell the user once if bd is missing; everything else keeps working.
		void hub.tasks().catch((e: Error) => ctx.ui.notify(e.message, "warning"));
		// Automatic session management: never touches the focused node or nodes with Claude Code jobs.
		hub.lifecycle.protect = () => [st.focusId, ...hub.claude.activeNodeIds()];
		// Claude Code jobs of the hub come back as messages that start (or follow up) a hub turn.
		st.inbox = new ResultInbox({
			state: () => {
				if (st.mode !== "hub" || !st.ctx) return "hold";
				if (st.ctx.isIdle()) return "idle";
				return st.streaming ? "running" : "hold";
			},
			send: (job, trigger, followUp) =>
				pi.sendMessage(
					{ customType: CLAUDE_RESULT_TYPE, content: resultMessage(job), display: true, details: hub.claude.info(job) },
					trigger ? { triggerTurn: true, deliverAs: followUp ? "followUp" : undefined } : undefined,
				),
		});
		hub.claude.events.on("finished", (job) => {
			st.inbox?.push(job);
			if (job.origin === "user" && job.state === "failed") (st.ctx ?? ctx).ui.notify(`${job.harness.label} ${job.id} in ${job.slug} failed: ${job.error ?? "error"}`, "error");
		});
		let statusTimer: NodeJS.Timeout | undefined;
		hub.claude.events.on("changed", () => {
			statusTimer ??= setTimeout(() => {
				statusTimer = undefined;
				void updateStatus(st);
			}, 1000);
		});
		hub.events.on("graph_changed", ({ events, text }) => {
			// Undo reports itself through the command or tool that asked for it.
			if (events.length) (st.ctx ?? ctx).ui.notify(`Sessions: ${text}. /changes lists all, /undo <id> reverts.`, "info");
			void updateStatus(st);
		});
		const sweep = () => void hub.lifecycle.enqueue("sweep", () => hub.lifecycle.sweep());
		st.timers.push(setTimeout(sweep, 15_000));
		st.timers.push(setInterval(sweep, hub.lifecycle.config().sweepMinutes * 60_000));
		hub.approver = (node, folder) =>
			(st.ctx ?? ctx).ui.confirm(`Allow node "${node.slug}" to write in ${folder}?`, "It wants to change files outside its own folder. A yes is remembered for this folder.");
		// First start: set up private folders and import existing sessions (every step asks first).
		if (!readHubState().onboarded && !hub.graph.listNodes().length) {
			setTimeout(() => void runOnboarding(pi, st, st.ctx ?? ctx).then(() => updateStatus(st)), 300);
		}
		st.timers.push(setInterval(() => hub.runtime?.disposeIdle(IDLE_DISPOSE_MS), 5 * 60_000));
		await updateStatus(st);
	});

	pi.on("agent_start", async () => {
		st.streaming = true;
	});
	pi.on("agent_settled", async () => {
		st.streaming = false;
		// Results that arrived while the hub could not take them (e.g. a compaction) go now.
		st.inbox?.flush();
	});
	pi.on("session_compact", async () => {
		st.inbox?.flush();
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
		if (st.mode !== "hub" || event.source === "extension") return { action: "continue" };
		const focus = st.focus;
		if (!focus) {
			logEvent("routing", { action: "route", to: "hub", chars: event.text.length });
			return { action: "continue" };
		}
		const rt = st.hub!.runtime!;
		if (rt.busy) {
			if (rt.activeNodeId === focus.id) {
				await rt.steer(event.text);
				logEvent("routing", { action: "steer", to: focus.slug, chars: event.text.length });
				ctx.ui.notify(`Queued for ${focus.slug} (steer).`, "info");
			} else {
				ctx.ui.notify("Another node is still working. Wait, or press Escape to abort it.", "warning");
			}
			return { action: "handled" };
		}
		logEvent("routing", { action: "route", to: focus.slug, chars: event.text.length });
		void runNodeTurn(pi, st, focus, event.text, ctx);
		return { action: "handled" };
	});

	pi.on("before_agent_start", async (event) => {
		if (st.mode === "hub" && st.hub) {
			// Sessions started elsewhere since the last look, so this turn already knows them (cheap:
			// only files written since then are read). Synchronous, so it cannot interleave with a merge's writes.
			if (Date.now() - st.lastDiscover > DISCOVER_EVERY_MS) {
				st.lastDiscover = Date.now();
				try {
					st.hub.lifecycle.discover();
				} catch (e) {
					logEvent("lifecycle", { action: "failed", task: "discover", error: (e as Error).message });
				}
			}
			const { tasks, note } = await st.hub.readyTasks().catch(() => ({ tasks: [], note: "(tasks unavailable)" }));
			event.systemPromptOptions.sections ??= {};
			event.systemPromptOptions.sections["hub-map"] = buildHubMap({
				graph: st.hub.graph,
				focus: st.focus,
				ready: tasks,
				tasksNote: note,
				changes: st.hub.lifecycle.recent({ since: new Date(Date.now() - 86_400_000).toISOString(), limit: 8 }),
				jobs: st.hub.claude.describeActive(),
				untracked: st.hub.lifecycle.untracked(),
			});
			const notes = takeNotes(st.hub.graph, null);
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

	pi.on("context", async (event) => {
		if (st.mode !== "hub") return;
		const trimmed = trimHubContext(event.messages as never[], KEEP_TURNS);
		if (trimmed !== (event.messages as never[])) return { messages: trimmed };
	});

	pi.on("model_select", async (_e, ctx) => {
		st.ctx = ctx;
	});
}

// ------------------------------------------------------------------ routing

export async function runNodeTurn(
	pi: ExtensionAPI,
	st: HubState,
	node: NodeRow,
	text: string,
	ctx: ExtensionContext,
	opts: { tools?: string[]; quiet?: boolean } = {},
): Promise<NodeTurnResult | undefined> {
	const hub = st.hub!;
	const rt = hub.runtime!;
	let streamed = "";
	let current = "";
	const tools: string[] = [];
	let requestRender: (() => void) | undefined;
	if (ctx.hasUI) {
		ctx.ui.setWidget(STREAM_WIDGET, (tui, theme) => {
			requestRender = () => tui.requestRender();
			return {
				render(width: number): string[] {
					const head = theme.fg("accent", `◆ ${node.slug} working`) + theme.fg("dim", " · esc to abort · typing steers the node");
					const body = wrapTextWithAnsi(streamed.trimEnd(), Math.max(10, width - 2)).slice(-8).map((l) => theme.fg("muted", `  ${l}`));
					const tool = current ? [theme.fg("dim", `  ⚙ ${current}`)] : [];
					return [head, ...body, ...tool].map((l) => truncateToWidth(l, width));
				},
				invalidate() {},
			};
		});
	}
	const unsubEsc = ctx.hasUI
		? ctx.ui.onTerminalInput((data) => {
				if (data === "\x1b") {
					void rt.abort();
					return { consume: true };
				}
				return undefined;
			})
		: () => {};
	try {
		const result = await rt.prompt(node.id, text, (e) => {
			if (e.type === "text_delta") streamed += e.delta;
			else if (e.type === "tool_start") {
				tools.push(e.name);
				current = `${e.name} ${summarizeArgs(e.args)}`;
			} else if (e.type === "tool_end") current = "";
			requestRender?.();
		}, opts);
		const details: NodeReplyDetails = {
			slug: node.slug,
			title: node.title,
			kind: node.kind,
			prompt: text,
			aborted: result.aborted,
			error: result.error,
			toolCalls: result.toolCalls,
			tools,
			model: rt.modelOf(node.id),
			modelNote: result.modelNote,
		};
		// quiet: called from a hub tool; the reply becomes the tool result instead of a message.
		if (!opts.quiet) {
			const reply = result.text || (result.aborted ? "(aborted)" : "(no text reply)");
			pi.sendMessage({ customType: NODE_REPLY_TYPE, content: reply, display: true, details });
			// ACP front ends (agent-shell via pi-acp) show no custom messages, only notifications.
			if (ctx.mode !== "tui") ctx.ui.notify(`◆ ${node.slug}:\n${reply}`, result.error ? "error" : "info");
		}
		logEvent("routing", { action: "reply", from: node.slug, aborted: result.aborted, error: result.error ?? null, toolCalls: result.toolCalls });
		return result;
	} catch (e) {
		ctx.ui.notify(`${node.slug}: ${(e as Error).message}`, "error");
		return undefined;
	} finally {
		unsubEsc();
		if (ctx.hasUI) ctx.ui.setWidget(STREAM_WIDGET, undefined);
		await updateStatus(st);
	}
}

function summarizeArgs(args: unknown): string {
	if (!args || typeof args !== "object") return "";
	const a = args as Record<string, unknown>;
	const v = a.command ?? a.path ?? a.file_path ?? a.pattern ?? a.query ?? a.title ?? Object.values(a)[0];
	return typeof v === "string" ? v.split("\n")[0]!.slice(0, 80) : "";
}

export async function updateStatus(st: HubState): Promise<void> {
	const ctx = st.ctx;
	// The status line is a terminal widget.
	if (!ctx?.hasUI || ctx.mode !== "tui" || st.mode !== "hub" || !st.hub) return;
	const { tasks } = await st.hub.readyTasks().catch(() => ({ tasks: [] as unknown[] }));
	const f = st.focus;
	let line: string;
	if (f) {
		const u = st.hub.runtime?.usage(f.id);
		const tokens = u?.tokens ?? f.tokens;
		const usage = u?.contextWindow ? `${fmtK(tokens ?? 0)}/${fmtK(u.contextWindow)} (${Math.round(u.percent ?? 0)}%)` : `${fmtK(tokens)} tok`;
		line = `◆ ${f.slug} · ${f.kind} · ${usage} · ready ${tasks.length}`;
	} else {
		line = `◆ hub · ${st.hub.graph.listNodes({ status: ["active", "dormant"] }).length} nodes · ready ${tasks.length}`;
	}
	const jobs = st.hub.claude.active();
	if (jobs.length) {
		const running = jobs.filter((j) => j.state === "running").length;
		line += ` · Claude Code ${running} running${jobs.length > running ? `, ${jobs.length - running} queued` : ""}`;
	}
	ctx.ui.setWidget(STATUS_WIDGET, [ctx.ui.theme.fg("accent", line)]);
}

function fmtK(n: number): string {
	return n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n);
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
	ctx.ui.notify(st.mode === "node" ? "This is a node session. Use /hub to return to the hub." : "The hub is disabled in this session.", "warning");
	return false;
}

function report(ctx: ExtensionContext, e: unknown): void {
	const msg = e instanceof GraphError ? `${e.message} (rule ${e.rule})` : (e as Error).message;
	ctx.ui.notify(msg, "error");
}

/** Leaving a node: refresh its summary and let the session management look at it (background). */
export async function leaveFocus(st: HubState): Promise<void> {
	const prev = st.focus;
	const hub = st.hub;
	if (!prev || !hub) return;
	const id = prev.id;
	// Runs after the focus changed, so the node is no longer protected.
	setTimeout(() => void hub.lifecycle.enqueue(`maintain ${prev.slug}`, () => hub.lifecycle.maintainNode(id)), 0);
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
				await leaveFocus(st);
				st.setFocus(node, "new");
				ctx.ui.notify(`Created ${node.slug} (${node.kind}${node.cwd ? ` in ${node.cwd}` : ""}). Focus is on it now.`, "info");
				await updateStatus(st);
			} catch (e) {
				report(ctx, e);
			}
		},
	});

	pi.registerCommand("focus", {
		description: "Focus a node: your input goes to it",
		getArgumentCompletions: slugCompletions(st),
		handler: async (args, ctx) => {
			if (!requireHub(st, ctx)) return;
			const slug = args.trim();
			if (!slug) return ctx.ui.notify("Usage: /focus <slug>", "warning");
			try {
				const n = st.hub.graph.getBySlug(slug) ?? st.hub.graph.search(slug, 2).filter((x) => x.status !== "archived")[0];
				if (!n) return ctx.ui.notify(`No node "${slug}".`, "error");
				st.hub.graph.assertFocusable(n.id);
				if (st.focusId !== n.id) await leaveFocus(st);
				st.setFocus(n, "command");
				ctx.ui.notify(`Focus: ${n.slug} (${n.kind}). /hub to leave.`, "info");
				await updateStatus(st);
			} catch (e) {
				report(ctx, e);
			}
		},
	});

	pi.registerCommand("where", {
		description: "Show the current focus",
		handler: async (_a, ctx) => {
			if (st.mode === "node" && st.self) return ctx.ui.notify(`Node session ${st.self.slug}. /hub returns to the hub.`, "info");
			if (!requireHub(st, ctx)) return;
			const f = st.focus;
			if (!f) return ctx.ui.notify("No focus: the hub model answers.", "info");
			const path = st.hub.graph.path(f.id).map((n) => n.slug).join(" / ");
			ctx.ui.notify(`Focus: ${path} (${f.kind})${f.cwd ? ` · ${f.cwd}` : ""}`, "info");
		},
	});

	pi.registerCommand("up", {
		description: "Move focus to the parent node (or back to the hub at the root)",
		handler: async (_a, ctx) => {
			if (!requireHub(st, ctx)) return;
			const f = st.focus;
			if (!f) return ctx.ui.notify("Already at the hub.", "info");
			await leaveFocus(st);
			const parent = f.parent_id ? st.hub.graph.getNode(f.parent_id) : undefined;
			const target = parent && parent.status !== "archived" ? parent : undefined;
			st.setFocus(target, "up");
			ctx.ui.notify(target ? `Focus: ${target.slug}` : "Back at the hub.", "info");
			await updateStatus(st);
		},
	});

	pi.registerCommand("hub", {
		description: "Leave the focused node (in a node session: switch back to the hub session)",
		handler: async (_a, ctx) => {
			if (st.mode === "node") {
				const file = readHubState().hubSessionFile;
				if (file && existsSync(file)) await ctx.switchSession(file);
				else await ctx.newSession();
				return;
			}
			if (!requireHub(st, ctx)) return;
			await leaveFocus(st);
			if (st.focusId) st.setFocus(undefined, "hub");
			ctx.ui.notify("Hub: the hub model answers.", "info");
			await updateStatus(st);
		},
	});

	pi.registerCommand("graph", {
		description: "Show the node hierarchy with one-line summaries",
		handler: async (args, ctx) => {
			if (!requireHub(st, ctx)) return;
			const all = args.includes("--all");
			showView(pi, "Graph", renderTree(st.hub.graph, { includeArchived: all, focusId: st.focusId }));
		},
	});

	pi.registerCommand("open", {
		description: "Switch into a node's own pi session (escape hatch; /hub returns)",
		getArgumentCompletions: slugCompletions(st),
		handler: async (args, ctx) => {
			if (!requireHub(st, ctx)) return;
			try {
				const n = st.hub.graph.assertFocusable(st.hub.graph.requireSlug(args.trim()).id);
				if (st.hub.runtime?.busy) return ctx.ui.notify("A node is still working. Wait or abort first.", "warning");
				if (!n.session_file || !existsSync(n.session_file)) {
					// pi writes a session file only once it has a conversation.
					const first = await ctx.ui.input(`${n.slug} has no conversation yet. First message:`, "");
					if (!first?.trim()) return;
					await st.hub.runtime!.prompt(n.id, first.trim());
				}
				st.hub.runtime?.dispose(n.id);
				const file = st.hub.graph.requireNode(n.id).session_file!;
				logEvent("routing", { action: "open", to: n.slug });
				await ctx.switchSession(file);
			} catch (e) {
				report(ctx, e);
			}
		},
	});

	pi.registerCommand("summarize", {
		description: "Regenerate L0 and L1 summaries of a node (default: the focused node)",
		getArgumentCompletions: slugCompletions(st),
		handler: async (args, ctx) => {
			if (!requireHub(st, ctx)) return;
			try {
				const n = args.trim() ? st.hub.graph.requireSlug(args.trim()) : st.focus;
				if (!n) return ctx.ui.notify("Usage: /summarize <slug> (or focus a node)", "warning");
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
		description: "What the automatic session management did (merge, compact, merged sessions, archive), with ids for /undo",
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
				if (st.focusId === n.id) st.setFocus(undefined, "archive");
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
