/**
 * The hub's tools for node sessions in herdr: open one for the user (desktop or phone), and send
 * one a message and use the reply.
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Hub } from "./hub.ts";
import { HerdrMissingError } from "./herdr.ts";
import { ok, ToolRuleError } from "./tools.ts";

export function sessionTools(hub: Hub): ToolDefinition[] {
	const open: ToolDefinition = {
		name: "session_open",
		label: "Open session",
		description:
			"Open a node's own pi session in herdr so the user can work in it, on the desktop or from the phone (herdr app). " +
			"Starts it when it is not running (a node without a session gets one). Use it when the user wants to go into a project or topic.",
		promptSnippet: "Open a node's session in herdr for the user (desktop or phone)",
		parameters: Type.Object({ slug: Type.String({ description: "Node slug" }) }),
		async execute(_id, params) {
			const node = hub.graph.requireSlug((params as { slug: string }).slug.trim());
			try {
				const o = await hub.sessions.open(node);
				return ok(
					`${node.slug} ${o.started ? "started" : "is already running"} in herdr as "${o.name}" (${o.terminal.address}). ` +
						`Tell the user: in the herdr app (desktop or phone) pick "${o.name}"; in a terminal: hc attach ${o.name}.`,
					{ terminal: o.terminal.address, name: o.name, started: o.started },
				);
			} catch (e) {
				if (e instanceof HerdrMissingError) throw new ToolRuleError("no-herdr", e.message);
				throw e;
			}
		},
	};
	const send: ToolDefinition = {
		name: "node_send",
		label: "Ask node",
		description:
			"Send one message to a node's own session and get its reply. The node works with its own context, tools and model " +
			"(it may read and edit files in its folder). The session runs in herdr (started if needed), and the message stays in it, " +
			"so the user sees it there. Use it for a question or a task that belongs to a node. A node that is busy, or where the " +
			"user is typing, is not interrupted: you get an error; leave a node_note instead or try later.",
		promptSnippet: "Send a message to a node's session and get its reply",
		parameters: Type.Object({
			slug: Type.String({ description: "Node slug" }),
			message: Type.String({ description: "Self-contained message for the node" }),
			timeout_sec: Type.Optional(Type.Number({ description: "How long to wait for the reply (default 600)" })),
		}),
		async execute(_id, params) {
			const p = params as { slug: string; message: string; timeout_sec?: number };
			const node = hub.graph.assertFocusable(hub.graph.requireSlug(p.slug).id);
			try {
				const r = await hub.sessions.send(node, p.message, Math.max(10, Math.min(3600, p.timeout_sec ?? 600)));
				if (!r.done) return ok(`[${node.slug} · still working]\n${r.text ? `So far: ${r.text}` : "No reply yet."} It continues in its session; ask again later or let the user look there.`);
				return ok(`[${node.slug}]\n${r.text || "(no text reply)"}`);
			} catch (e) {
				if (e instanceof HerdrMissingError) throw new ToolRuleError("no-herdr", e.message);
				throw e;
			}
		},
	};
	return [open, send];
}
