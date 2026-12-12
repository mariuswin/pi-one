/**
 * Support for the pi-one GUI. hubd runs this extension in `pi --mode rpc`; the GUI talks to nodes
 * through these commands, and the extension streams progress back as JSON lines on one widget key
 * (RPC forwards string widgets to the client; hubd decodes them).
 *
 * - /ask <slug> <message>          one node turn, reply stays in the node's session (not in the hub's)
 * - /claude <slug> [--new | --session <id>] [--worktree] <brief>   a Claude Code job in the node's folder (queued like the claude_code tool's)
 * - /delegate <harness> <slug> [--new | --session <id>] [--worktree] <brief>   the same for any harness (docs/harnesses.md)
 * - /claude-abort <job id>         aborts a queued or running job of any harness
 * - /gui-open <slug> …             nodes open in GUI tabs: the session management leaves them alone
 * - /abort-node                    aborts the running node turn
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { GUI_WIDGET, type GuiEvent } from "../core/gui-protocol.ts";
import { runNodeTurn } from "./index.ts";
import { setViewSink } from "./render.ts";
import type { HubState } from "./state.ts";

export function emitGui(ctx: ExtensionContext | undefined, e: GuiEvent): void {
	if (!ctx?.hasUI || ctx.mode === "tui") return;
	ctx.ui.setWidget(GUI_WIDGET, [JSON.stringify(e)]);
}

/** Throttled stream updates (at most every 150 ms, the last one always arrives). */
export function guiStream(ctx: ExtensionContext | undefined, target: "node", slug: string) {
	let pending: GuiEvent | undefined;
	let timer: NodeJS.Timeout | undefined;
	const flush = () => {
		timer = undefined;
		if (pending) emitGui(ctx, pending);
		pending = undefined;
	};
	return {
		update(text: string, tool?: string) {
			pending = { type: "stream", target, slug, text, tool };
			timer ??= setTimeout(flush, 150);
		},
		done(error?: string, text?: string) {
			if (timer) clearTimeout(timer);
			flush();
			emitGui(ctx, { type: "done", target, slug, error, text });
		},
	};
}

function splitFirst(args: string): [string, string] {
	const t = args.trim();
	const i = t.search(/\s/);
	return i < 0 ? [t, ""] : [t.slice(0, i), t.slice(i).trim()];
}

export function registerGuiCommands(pi: ExtensionAPI, st: HubState): void {
	pi.on("session_start", async (_e, ctx) => {
		setViewSink(ctx.mode === "rpc" ? (v) => emitGui(st.ctx ?? ctx, { type: "view", ...v }) : undefined);
	});
	pi.registerCommand("ask", {
		description: "Send one message to a node without changing focus: /ask <slug> <message> (used by the GUI)",
		handler: async (args, ctx) => {
			const hub = st.hub;
			if (st.mode !== "hub" || !hub?.runtime) return ctx.ui.notify("Only the hub can send to nodes.", "warning");
			const [slug, message] = splitFirst(args);
			if (!slug || !message) return ctx.ui.notify("Usage: /ask <slug> <message>", "warning");
			const node = hub.graph.getBySlug(slug);
			if (!node) return ctx.ui.notify(`No node "${slug}".`, "error");
			if (hub.runtime.busy) return ctx.ui.notify("Another node is still working. Wait or abort it first.", "warning");
			// Runs in the background so that the GUI can abort or open other things meanwhile.
			void runNodeTurn(pi, st, node, message, ctx, { quiet: true }).then((r) => {
				if (!r) emitGui(ctx, { type: "done", target: "node", slug, error: "failed (see notification)" });
			});
		},
	});

	/** A job from the GUI: "<slug> [--new | --session <id>] [--worktree] <brief>" for the given harness. */
	const dispatch = (harness: string, args: string, usage: string, ctx: ExtensionContext) => {
		const hub = st.hub;
		if (st.mode !== "hub" || !hub) return ctx.ui.notify("Only the hub can delegate.", "warning");
		let [slug, rest] = splitFirst(args);
		let session: string | undefined;
		let worktree = false;
		// Options may come before or after the slug.
		const opts = () => {
			for (;;) {
				if (slug === "--worktree" || rest.startsWith("--worktree ")) {
					worktree = true;
					if (slug === "--worktree") [slug, rest] = splitFirst(rest);
					else rest = rest.slice(10).trim();
				} else if (slug === "--new" || rest.startsWith("--new ")) {
					session = "new";
					if (slug === "--new") [slug, rest] = splitFirst(rest);
					else rest = rest.slice(5).trim();
				} else if (slug === "--session" || rest.startsWith("--session ")) {
					if (slug === "--session") {
						[session, rest] = splitFirst(rest);
						[slug, rest] = splitFirst(rest);
					} else [session, rest] = splitFirst(rest.slice(9));
				} else return;
			}
		};
		opts();
		if (!slug || !rest) return ctx.ui.notify(`Usage: ${usage}`, "warning");
		try {
			hub.claude.dispatch({ harness, node: hub.graph.requireSlug(slug), prompt: rest, session, origin: "gui", worktree });
		} catch (e) {
			ctx.ui.notify(`${hub.claude.harnesses.get(harness)?.label ?? harness}: ${(e as Error).message}`, "error");
		}
	};

	pi.registerCommand("claude", {
		description: "A Claude Code job in a node's folder: /claude <slug> [--new | --session <id>] [--worktree] <brief> (used by the GUI; queues behind the session's running job)",
		handler: async (args, ctx) => dispatch("claude", args, "/claude <slug> [--new | --session <id>] [--worktree] <brief>", ctx),
	});

	pi.registerCommand("delegate", {
		description: "A job of any harness in a node's folder: /delegate <harness> <slug> [--new | --session <id>] [--worktree] <brief> (used by the GUI)",
		handler: async (args, ctx) => {
			const [harness, rest] = splitFirst(args);
			if (!harness) return ctx.ui.notify("Usage: /delegate <harness> <slug> [--new | --session <id>] [--worktree] <brief>", "warning");
			dispatch(harness, rest, "/delegate <harness> <slug> [--new | --session <id>] [--worktree] <brief>", ctx);
		},
	});

	pi.registerCommand("claude-abort", {
		description: "Abort a queued or running delegated job (any harness): /claude-abort <job id> (ids from the claude_jobs tool or the GUI)",
		handler: async (args, ctx) => {
			const id = args.trim();
			if (!st.hub?.claude.abort(id, "user")) ctx.ui.notify(`No queued or running job "${id}".`, "warning");
		},
	});

	pi.registerCommand("gui-open", {
		description: "Nodes that are open in the GUI (the session management does not touch them): /gui-open <slug> … (used by the GUI)",
		handler: async (args) => {
			const hub = st.hub;
			if (!hub) return;
			const ids = new Set(args.split(/\s+/).filter(Boolean).map((s) => hub.graph.getBySlug(s)?.id).filter((x): x is string => !!x));
			// Nodes that were closed get their summary refresh now.
			for (const id of st.guiOpen) {
				if (!ids.has(id)) setTimeout(() => void hub.lifecycle.enqueue("maintain after GUI", () => hub.lifecycle.maintainNode(id)), 0);
			}
			st.guiOpen = ids;
		},
	});

	pi.registerCommand("abort-node", {
		description: "Abort the running node turn",
		handler: async () => {
			await st.hub?.runtime?.abort();
		},
	});
}

/** Sends the job list to the GUI whenever a job changes (at most every 150 ms, the last state always arrives). */
export function streamJobs(st: HubState): () => void {
	const hub = st.hub;
	if (!hub) return () => {};
	let timer: NodeJS.Timeout | undefined;
	/** Jobs whose full prompt this stream already sent: later lists leave it out (they come every 150 ms while a job runs). */
	let sent = new Set<string>();
	const flush = () => {
		timer = undefined;
		const list = hub.claude.snapshot();
		const jobs = list.map((j) => {
			if (j.prompt === undefined || !sent.has(j.id)) return j;
			const { prompt: _, ...rest } = j;
			return rest;
		});
		sent = new Set(list.filter((j) => j.prompt !== undefined).map((j) => j.id));
		emitGui(st.ctx, { type: "jobs", jobs, at: Date.now() });
	};
	const changed = () => {
		timer ??= setTimeout(flush, 150);
	};
	hub.claude.events.on("changed", changed);
	return () => {
		if (timer) clearTimeout(timer);
		hub.claude.events.off("changed", changed);
	};
}
