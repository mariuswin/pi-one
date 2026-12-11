import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { NodeRow } from "../graph/types.ts";
import type { Hub } from "../hub.ts";
import { nodeAccess, real, within } from "../policy/access.ts";
import { ok } from "../tools.ts";
import { searchNotes } from "./search.ts";

export function notesTools(hub: Hub, owner: NodeRow | undefined): ToolDefinition[] {
	// Nodes search only vaults inside their allowlist; the hub searches all.
	const readable = (path: string) => {
		if (!owner) return true;
		const a = nodeAccess(hub.graph, owner);
		const p = real(path);
		return [...a.rw, ...a.ro].some((r) => within(p, r));
	};
	return [
		{
			name: "notes_search",
			label: "Search notes",
			description: "Full-text search across the notes vaults this node may read (Markdown). Returns file paths, line numbers and matching lines.",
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
					.filter((v) => !p.vault || v.name === p.vault)
					.filter((v) => readable(v.path));
				if (!vaults.length) {
					return ok(
						owner
							? `This node has no access to any vault. The user can grant one in the hub with /grant ${owner.slug} <vault path>.`
							: "No vaults registered. The user can add one with /vault scan <dir> or /vault new <dir>.",
					);
				}
				const hits = await searchNotes(p.query, vaults, { limit: p.limit, regex: p.regex });
				const text = hits.length ? hits.map((h) => `${h.vault}:${h.file}:${h.line}: ${h.text}`).join("\n") : `No matches for "${p.query}" in ${vaults.length} vault(s).`;
				return ok(text, { hits, vaults: vaults.map((v) => v.path) });
			},
		},
	];
}
