/**
 * The hub's tools for nodes: create one, open its session in herdr for the user (desktop or phone),
 * send it a message and use the reply, leave it a note for later.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Hub } from "./hub.ts";
import { HerdrMissingError } from "./herdr.ts";
import { addNote } from "./notes.ts";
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
	const note: ToolDefinition = {
		name: "node_note",
		label: "Leave a note",
		description:
			"Leave a note for a node without running it: the note waits until the node's session runs its next turn " +
			"(the user working in it, or a node_send) and then becomes part of that session. Use it to pass on knowledge " +
			"one node needs from elsewhere (a study, a decision, results in another folder): say what it is, where the " +
			"files are, the key results, and what it means for this node. Point to files rather than pasting them. " +
			"Never put content from a private node into a note for a node that is not private.",
		promptSnippet: "Leave knowledge for a node; it is delivered at the node's next turn",
		parameters: Type.Object({
			slug: Type.String({ description: "Node slug" }),
			text: Type.String({ description: "The note, self-contained" }),
		}),
		async execute(_id, params) {
			const p = params as { slug: string; text: string };
			const node = hub.graph.assertFocusable(hub.graph.requireSlug(p.slug).id);
			const n = addNote(hub.graph, node.id, "hub", p.text);
			const pending = hub.graph.pendingNodeNotes(node.id).length;
			return ok(`Note ${n.id} for ${node.slug} is waiting (${pending} pending); it is delivered at the node's next turn.`);
		},
	};
	return [open, send, note];
}

/** Hub tool: a node for a project folder, an area or a topic. */
export function nodeCreateTool(hub: Hub): ToolDefinition {
	return {
		name: "node_create",
		label: "Create node",
		description:
			"Create a node: a separate pi session with its own context, for a project folder, an area or a topic. " +
			"Use it when the user starts work that does not fit an existing node. Returns the slug.",
		promptSnippet: "Create a node (project, area, topic)",
		parameters: Type.Object({
			title: Type.String(),
			kind: Type.Optional(Type.String({ description: `One of: ${[...hub.kinds.keys()].join(", ")} (default: coding with a git folder, else general)` })),
			cwd: Type.Optional(Type.String({ description: "Folder the node works in (~ allowed). Without it the node gets its own workspace." })),
			parent: Type.Optional(Type.String({ description: "Slug of the parent node" })),
			private: Type.Optional(Type.Boolean({ description: "Run only on the private model. Default: from the folder (policy)." })),
		}),
		async execute(_id, params) {
			const p = params as { title: string; kind?: string; cwd?: string; parent?: string; private?: boolean };
			const cwd = p.cwd?.replace(/^~(?=$|\/)/, homedir());
			if (cwd && !existsSync(cwd)) throw new ToolRuleError("folder-missing", `Folder ${cwd} does not exist.`);
			const existing = cwd ? hub.graph.nodeByCwd(cwd) : undefined;
			if (existing) return ok(`A node for ${cwd} exists already: ${existing.slug}.`, { slug: existing.slug });
			// An archived node of the folder comes back instead of a duplicate.
			const archived = cwd ? hub.graph.listNodes({ status: "archived" }).find((n) => n.cwd === resolve(cwd) && !n.merged_into) : undefined;
			if (archived) return ok(`${hub.lifecycle.restore(archived)} It is the node for ${cwd}.`, { slug: archived.slug });
			const kind = p.kind ?? (cwd && existsSync(join(cwd, ".git")) ? "coding" : "general");
			const parent = p.parent ? hub.graph.requireSlug(p.parent) : undefined;
			const n = hub.createNode({ kind, title: p.title, cwd: cwd ?? null, parentId: parent?.id, private: p.private });
			return ok(`Created node ${n.slug} (${n.kind}${hub.graph.isPrivate(n.id) ? ", private" : ""}${n.cwd ? ` in ${n.cwd}` : ""}).`, { slug: n.slug });
		},
	};
}
