/**
 * Support for the pi-one GUI. hubd runs this extension in `pi --mode rpc`; the GUI talks to nodes
 * through these commands, and the extension streams progress back as JSON lines on one widget key
 * (RPC forwards string widgets to the client; hubd decodes them).
 *
 * - /ask <slug> <message>          one node turn, reply stays in the node's session (not in the hub's)
 * - /claude <slug> [--new] <brief> Claude Code in the node's folder (same as the claude_code tool)
 * - /gui-open <slug> …             nodes open in GUI tabs: the session management leaves them alone
 * - /abort-node                    aborts the running node turn or Claude Code run
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { claudeCodeTool } from "../core/claude/tools.ts";
import { GUI_WIDGET, type GuiEvent } from "../core/gui-protocol.ts";
import { runNodeTurn, updateStatus } from "./index.ts";
import { setViewSink } from "./render.ts";
import type { HubState } from "./state.ts";

export function emitGui(ctx: ExtensionContext | undefined, e: GuiEvent): void {
	if (!ctx?.hasUI || ctx.mode === "tui") return;
	ctx.ui.setWidget(GUI_WIDGET, [JSON.stringify(e)]);
}

/** Throttled stream updates (at most every 150 ms, the last one always arrives). */
export function guiStream(ctx: ExtensionContext | undefined, target: "node" | "claude", slug: string) {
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

	pi.registerCommand("claude", {
		description: "Claude Code in a node's folder: /claude <slug> [--new] <brief> (used by the GUI)",
		handler: async (args, ctx) => {
			const hub = st.hub;
			if (st.mode !== "hub" || !hub) return ctx.ui.notify("Only the hub can run Claude Code.", "warning");
			let [slug, rest] = splitFirst(args);
			let fresh = false;
			if (slug === "--new") {
				fresh = true;
				[slug, rest] = splitFirst(rest);
			} else if (rest.startsWith("--new")) {
				fresh = true;
				rest = rest.slice(5).trim();
			}
			if (!slug || !rest) return ctx.ui.notify("Usage: /claude <slug> [--new] <brief>", "warning");
			if (st.claudeRun) return ctx.ui.notify("Claude Code is already running. Wait or abort it first.", "warning");
			const ac = new AbortController();
			st.claudeRun = ac;
			const stream = guiStream(ctx, "claude", slug);
			void claudeCodeTool(hub)
				.execute("gui", { node: slug, prompt: rest, new_session: fresh }, ac.signal, (u) => {
					const text = (u.content?.[0] as { text?: string } | undefined)?.text ?? "";
					stream.update(text);
				}, ctx as never)
				.then((r) => stream.done(undefined, (r.content[0] as { text: string }).text))
				.catch((e: Error) => {
					stream.done(e.message);
					ctx.ui.notify(`Claude Code: ${e.message.split("\n")[0]}`, "error");
				})
				.finally(() => {
					st.claudeRun = undefined;
					void updateStatus(st);
				});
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
		description: "Abort the running node turn or Claude Code run",
		handler: async () => {
			st.claudeRun?.abort();
			await st.hub?.runtime?.abort();
		},
	});
}
