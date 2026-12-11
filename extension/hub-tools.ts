/**
 * Tools of the hub model that act on the TUI state: focus a node, or send it a message and use the
 * reply. Registered in hub mode only. (Creating nodes and Claude Code live in core.)
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ok, ToolRuleError } from "../core/tools.ts";
import { leaveFocus, runNodeTurn, updateStatus } from "./index.ts";
import type { HubState } from "./state.ts";

export function registerHubTools(pi: ExtensionAPI, st: HubState): void {
	pi.registerTool({
		name: "node_focus",
		label: "Focus node",
		description:
			"Switch the conversation to a node: from the user's next message on, their input goes to that node directly. " +
			"Use it when the user wants to work in a node for a while. Pass an empty slug to return to the hub.",
		promptSnippet: "Hand the conversation over to a node (or back to the hub)",
		parameters: Type.Object({ slug: Type.String({ description: "Node slug; empty string = back to the hub" }) }),
		async execute(_id, params) {
			const hub = st.hub;
			if (!hub) throw new ToolRuleError("hub-only", "Only the hub can change focus.");
			const slug = (params as { slug: string }).slug.trim();
			await leaveFocus(st);
			if (!slug) {
				st.setFocus(undefined, "hub-tool");
				await updateStatus(st);
				return ok("Focus is back on the hub.");
			}
			const node = hub.graph.assertFocusable(hub.graph.requireSlug(slug).id);
			st.setFocus(node, "hub-tool");
			await updateStatus(st);
			return ok(`Focus is on ${node.slug} now: the user's next messages go to it. Tell the user briefly; they return with /hub.`);
		},
	});

	pi.registerTool({
		name: "node_send",
		label: "Ask node",
		description:
			"Send one message to a node and get its reply, without changing focus. The node works with its own context, " +
			"tools and model (it may read and edit files in its folder). Use it for a question or a task that belongs to a node.",
		promptSnippet: "Send a message to a node and get its reply",
		parameters: Type.Object({
			slug: Type.String({ description: "Node slug" }),
			message: Type.String({ description: "Self-contained message for the node" }),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const hub = st.hub;
			if (!hub?.runtime) throw new ToolRuleError("hub-only", "Only the hub can send to nodes.");
			const p = params as { slug: string; message: string };
			const node = hub.graph.assertFocusable(hub.graph.requireSlug(p.slug).id);
			if (hub.runtime.busy) throw new ToolRuleError("node-busy", "Another node is working right now. Wait for it to finish.");
			const r = await runNodeTurn(pi, st, node, p.message, (ctx as ExtensionContext | undefined) ?? st.ctx!, { quiet: true });
			if (!r) throw new Error(`${node.slug} did not answer (see the notification).`);
			const flags = [r.aborted ? "aborted" : "", r.error ? `error: ${r.error}` : "", r.toolCalls ? `${r.toolCalls} tool calls` : ""].filter(Boolean).join(", ");
			return ok(`[${node.slug}${flags ? ` · ${flags}` : ""}]\n${r.text || "(no text reply)"}`);
		},
	});
}
