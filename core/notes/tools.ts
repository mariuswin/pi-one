import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Hub } from "../hub.ts";
import { ok } from "../tools.ts";
import { searchNotes } from "./search.ts";

export function notesTools(hub: Hub): ToolDefinition[] {
	return [
		{
			name: "notes_search",
			label: "Search notes",
			description: "Full-text search across all registered notes vaults (Markdown). Returns file paths, line numbers and matching lines.",
			promptSnippet: "Search all notes vaults (full text)",
			promptGuidelines: ["Use notes_search before answering questions about the user's own notes, plans or past decisions."],
			parameters: Type.Object({
				query: Type.String({ description: "Words to find (case-insensitive, literal unless regex=true)" }),
				vault: Type.Optional(Type.String({ description: "Restrict to one vault (notes node slug)" })),
				regex: Type.Optional(Type.Boolean()),
				limit: Type.Optional(Type.Number({ description: "Max hits (default 30)" })),
			}),
			async execute(_id, params) {
				const p = params as { query: string; vault?: string; regex?: boolean; limit?: number };
				const vaults = hub.graph
					.listVaults()
					.map((v) => ({ name: hub.graph.getNode(v.node_id)?.slug ?? v.node_id, path: v.path }))
					.filter((v) => !p.vault || v.name === p.vault);
				if (!vaults.length) return ok("No vaults registered. The user can add one with /vault scan <dir> or /vault new <dir>.");
				const hits = await searchNotes(p.query, vaults, { limit: p.limit, regex: p.regex });
				const text = hits.length ? hits.map((h) => `${h.vault}:${h.file}:${h.line}: ${h.text}`).join("\n") : `No matches for "${p.query}" in ${vaults.length} vault(s).`;
				return ok(text, { hits, vaults: vaults.map((v) => v.path) });
			},
		},
	];
}
