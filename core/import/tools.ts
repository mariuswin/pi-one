import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { NodeRow } from "../graph/types.ts";
import type { Hub } from "../hub.ts";
import { ok, scopeOf, ToolRuleError } from "../tools.ts";
import { readTranscript } from "./sessions.ts";

/**
 * past_sessions: earlier pi and Claude Code sessions imported into this node (and its child nodes).
 * A node never sees the sessions of other areas.
 */
export function pastSessionTools(hub: Hub, owner: NodeRow | undefined): ToolDefinition[] {
	const sources = () => {
		const scope = scopeOf(hub, owner);
		return hub.graph.sessionSources().filter((s) => !scope || scope.has(hub.graph.getNode(s.node_id)?.slug ?? ""));
	};
	return [
		{
			name: "past_sessions",
			label: "Past sessions",
			description:
				"Earlier pi and Claude Code sessions of this project (imported with /onboard). " +
				"Without `session`: lists them (newest first). With `session` (number from the list): returns its conversation text, " +
				"optionally only the messages that contain `query`.",
			promptSnippet: "Read earlier pi / Claude Code sessions of this project",
			promptGuidelines: ["Use past_sessions when the user refers to earlier work on this project that is not in the current conversation."],
			parameters: Type.Object({
				session: Type.Optional(Type.Number({ description: "Number from the list (1 = newest)" })),
				query: Type.Optional(Type.String({ description: "Only messages containing this text (case-insensitive)" })),
				offset: Type.Optional(Type.Number({ description: "Skip this many characters of the result (paging)" })),
			}),
			async execute(_id, params) {
				const p = params as { session?: number; query?: string; offset?: number };
				const list = sources();
				if (!list.length) return ok("No earlier sessions are imported for this node.");
				if (p.session === undefined) {
					return ok(
						list
							.map((s, i) => `${i + 1}. [${s.tool === "pi" ? "pi" : s.tool === "claude" ? "Claude Code" : s.tool}] ${s.updated_at?.slice(0, 10) ?? "?"} · ${s.messages} msgs · ${s.title ?? s.first_prompt ?? "(untitled)"}`)
							.join("\n"),
					);
				}
				const src = list[p.session - 1];
				if (!src) throw new ToolRuleError("unknown-session", `There is no session ${p.session}; the list has ${list.length}.`);
				const q = p.query?.toLowerCase();
				const lines = readTranscript(src.path, src.tool).filter((l) => !q || l.text.toLowerCase().includes(q));
				const text = lines.map((l) => `${l.role.toUpperCase()}${l.at ? ` (${l.at.slice(0, 16)})` : ""}: ${l.text}`).join("\n\n");
				const offset = p.offset ?? 0;
				const page = text.slice(offset, offset + 12_000);
				const more = text.length > offset + 12_000 ? `\n\n[… ${text.length - offset - 12_000} more characters; call again with offset ${offset + 12_000}]` : "";
				return ok(page ? page + more : "No matching messages.");
			},
		},
	];
}
