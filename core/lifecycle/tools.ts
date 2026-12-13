import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Hub } from "../hub.ts";
import { ok, ToolRuleError } from "../tools.ts";

/** Hub-only tools to show and undo what the automatic session management did. */
export function lifecycleTools(hub: Hub): ToolDefinition[] {
	return [
		{
			name: "graph_changes",
			label: "Graph changes",
			description:
				"What the automatic session management did to the nodes (merged, compacted, archived; older entries may show split or dormant), newest first, " +
				"with ids for graph_undo. Use it when the user asks what happened to a session or node.",
			promptSnippet: "List automatic changes to the node graph",
			parameters: Type.Object({
				node: Type.Optional(Type.String({ description: "Only changes of this node (slug)" })),
				limit: Type.Optional(Type.Number({ description: "Default 20" })),
			}),
			async execute(_id, params) {
				const p = params as { node?: string; limit?: number };
				const n = p.node ? hub.graph.requireSlug(p.node) : undefined;
				const lines = n
					? hub.graph.lifecycleEvents({ nodeId: n.id, includeUndone: true, limit: p.limit ?? 20 }).map((e) => `${e.id} · ${e.at.slice(0, 16)} · ${hub.lifecycle.describe(e)}${e.undone_at ? " · undone" : ""}`)
					: hub.lifecycle.recent({ limit: p.limit ?? 20, includeUndone: true });
				return ok(lines.length ? lines.join("\n") : "No changes recorded.");
			},
		},
		{
			name: "graph_undo",
			label: "Undo graph change",
			description: "Undo one change of the automatic session management by its id (from graph_changes). Only when the user asks for it.",
			promptSnippet: "Undo a change to the node graph",
			parameters: Type.Object({ id: Type.String() }),
			async execute(_id, params) {
				try {
					return ok(hub.lifecycle.undo((params as { id: string }).id.trim()));
				} catch (e) {
					throw new ToolRuleError("undo", (e as Error).message);
				}
			},
		},
		{
			name: "node_restore",
			label: "Restore node",
			description: "Bring an archived or dormant node back (undoes the archive or merge that put it there). Use it when the user wants to work in such a node again.",
			promptSnippet: "Bring an archived or dormant node back",
			parameters: Type.Object({ slug: Type.String() }),
			async execute(_id, params) {
				const n = hub.graph.requireSlug((params as { slug: string }).slug.trim());
				try {
					return ok(hub.lifecycle.restore(n));
				} catch (e) {
					throw new ToolRuleError("undo", (e as Error).message);
				}
			},
		},
	];
}
