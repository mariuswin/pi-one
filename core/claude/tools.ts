import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Hub } from "../hub.ts";
import { readClaudeSession } from "../import/sessions.ts";
import { logEvent } from "../log.ts";
import { nodeAccess } from "../policy/access.ts";
import { ok, ToolRuleError } from "../tools.ts";
import { type ClaudePermissionMode, claudeSessionFile, runClaudeCode } from "./code.ts";

/** Hub tool: delegate work in a node's folder to Claude Code (headless, sandboxed). */
export function claudeCodeTool(hub: Hub): ToolDefinition {
	return {
		name: "claude_code",
		label: "Claude Code",
		description:
			"Delegate a task to Claude Code, running headless in the folder of a node (sandboxed like the node). " +
			"By default it continues the node's latest Claude Code session, so earlier context is kept. " +
			"Returns Claude Code's final answer. Not allowed for private nodes (Claude Code is an external model). " +
			"Read the delegate-to-claude-code skill before writing the prompt.",
		promptSnippet: "Delegate coding work in a node's folder to Claude Code",
		promptGuidelines: [
			"Use claude_code for substantial coding work in a project (implementing, debugging, refactoring, reviewing), with a self-contained brief.",
			"Never put content from private nodes or private folders into a claude_code prompt.",
		],
		parameters: Type.Object({
			node: Type.String({ description: "Slug of the node whose folder Claude Code works in" }),
			prompt: Type.String({ description: "The complete brief for Claude Code" }),
			new_session: Type.Optional(Type.Boolean({ description: "Start a fresh Claude Code session instead of continuing the latest one" })),
			model: Type.Optional(Type.String({ description: "Claude Code model alias or id, e.g. opus, sonnet, haiku (default: Claude Code's setting)" })),
			permission_mode: Type.Optional(
				StringEnum(["auto", "acceptEdits", "plan"] as const, { description: "auto (default): Claude Code decides with its safety checks; plan: read-only planning" }),
			),
		}),
		async execute(_id, params, signal, onUpdate) {
			const p = params as { node: string; prompt: string; new_session?: boolean; model?: string; permission_mode?: ClaudePermissionMode };
			const node = hub.graph.requireSlug(p.node);
			if (hub.graph.isPrivate(node.id)) {
				throw new ToolRuleError("private-node", `Node "${node.slug}" is private; Claude Code is an external model. Work on it with the node itself (/focus ${node.slug}).`);
			}
			if (node.status === "archived") throw new ToolRuleError("no-focus-archived", `Node "${node.slug}" is archived.`);
			const access = nodeAccess(hub.graph, node);
			const previous = p.new_session ? undefined : (hub.graph.sessionSources(node.id).find((s) => s.tool === "claude" && s.session_id)?.session_id ?? undefined);
			let progress = `Claude Code in ${node.slug}${previous ? ` (continuing ${previous.slice(0, 8)})` : " (new session)"} …`;
			const update = (line: string) => {
				progress = `${progress.split("\n").slice(-12).join("\n")}\n${line}`;
				onUpdate?.({ content: [{ type: "text", text: progress }], details: {} });
			};
			const started = Date.now();
			const r = await runClaudeCode({
				prompt: p.prompt,
				cwd: access.root,
				access,
				resume: previous,
				model: p.model,
				permissionMode: p.permission_mode,
				signal,
				onEvent: (e) => {
					if (e.type === "tool") update(`⚙ ${e.name} ${e.detail ?? ""}`);
					else if (e.type === "text") update(e.text.split("\n")[0]!.slice(0, 160));
				},
			});
			if (r.sessionId) {
				const file = claudeSessionFile(r.sessionId);
				const info = file ? readClaudeSession(file)?.info : undefined;
				if (file) {
					hub.graph.addSessionSource({
						path: file,
						tool: "claude",
						session_id: r.sessionId,
						node_id: node.id,
						cwd: access.root,
						title: info?.title ?? null,
						first_prompt: info?.firstPrompt ?? p.prompt.slice(0, 200),
						started_at: info?.startedAt ?? null,
						updated_at: new Date().toISOString(),
						messages: info?.messages ?? 0,
						adopted: 1,
					});
				}
			}
			logEvent("routing", {
				action: "claude_code",
				node: node.slug,
				session: r.sessionId ?? null,
				resumed: !!previous,
				costUsd: r.costUsd ?? null,
				tools: r.tools.length,
				error: r.isError,
				aborted: r.aborted,
				seconds: Math.round((Date.now() - started) / 1000),
			});
			const cost = r.costUsd !== undefined ? ` · $${r.costUsd.toFixed(3)}` : "";
			const head = `[Claude Code · ${node.slug} · session ${r.sessionId?.slice(0, 8) ?? "?"} · ${r.tools.length} tool calls${cost}${r.aborted ? " · aborted" : ""}]`;
			const text = r.text.length > 30_000 ? `${r.text.slice(0, 30_000)}\n[truncated]` : r.text;
			if (r.isError && !r.aborted) throw new Error(`${head}\n${text}`);
			return ok(`${head}\n\n${text}`, { sessionId: r.sessionId, costUsd: r.costUsd, tools: r.tools });
		},
	};
}

/** Hub tool: create a node (non-destructive; private by default inside private folders). */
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
