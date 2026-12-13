/**
 * Delegated jobs by hand (the hub starts them with the claude_code tool):
 *
 * - /claude <slug> [--new | --session <id>] <brief>   a Claude Code job in the node's folder (queued like the tool's)
 * - /claude-abort <job id>         aborts a queued or running job
 * - /abort-node                    aborts the running node turn (for front ends without Esc, like agent-shell)
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { HubState } from "./state.ts";

function splitFirst(args: string): [string, string] {
	const t = args.trim();
	const i = t.search(/\s/);
	return i < 0 ? [t, ""] : [t.slice(0, i), t.slice(i).trim()];
}

export function registerJobCommands(pi: ExtensionAPI, st: HubState): void {
	/** A job by hand: "<slug> [--new | --session <id>] <brief>" for the given harness. */
	const dispatch = (harness: string, args: string, usage: string, ctx: ExtensionContext) => {
		const hub = st.hub;
		if (st.mode !== "hub" || !hub) return ctx.ui.notify("Only the hub can delegate.", "warning");
		let [slug, rest] = splitFirst(args);
		let session: string | undefined;
		// Options may come before or after the slug.
		const opts = () => {
			for (;;) {
				if (slug === "--new" || rest.startsWith("--new ")) {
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
			hub.claude.dispatch({ harness, node: hub.graph.requireSlug(slug), prompt: rest, session, origin: "user" });
		} catch (e) {
			ctx.ui.notify(`${hub.claude.harnesses.get(harness)?.label ?? harness}: ${(e as Error).message}`, "error");
		}
	};

	pi.registerCommand("claude", {
		description: "A Claude Code job in a node's folder: /claude <slug> [--new | --session <id>] <brief> (queues behind the session's running job)",
		handler: async (args, ctx) => dispatch("claude", args, "/claude <slug> [--new | --session <id>] <brief>", ctx),
	});

	pi.registerCommand("claude-abort", {
		description: "Abort a queued or running delegated job (any harness): /claude-abort <job id> (ids from the claude_jobs tool)",
		handler: async (args, ctx) => {
			const id = args.trim();
			if (!st.hub?.claude.abort(id, "user")) ctx.ui.notify(`No queued or running job "${id}".`, "warning");
		},
	});

	pi.registerCommand("abort-node", {
		description: "Abort the running node turn",
		handler: async () => {
			await st.hub?.runtime?.abort();
		},
	});
}
