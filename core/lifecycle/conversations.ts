/**
 * A node's conversations: the sessions you could jump into (M-m J), merging them into one, and
 * noticing sessions you started elsewhere.
 *
 * - open conversations: the node's live pi session plus its Claude Code sessions that were not
 *   merged in yet. A merged session that is written to again (you continued it in Claude Code)
 *   counts as open again.
 * - merging (Lifecycle.mergeSessions) folds them into one fresh pi session that starts with a
 *   briefing written from all of them; the old ones stay readable through past_sessions.
 * - discovery (Lifecycle.discover) reads only session files written since the last pass and
 *   attaches them to their nodes, so the hub knows about work done outside it.
 */
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { GraphStore } from "../graph/store.ts";
import type { NodeRow } from "../graph/types.ts";
import { readTranscript } from "../import/sessions.ts";
import { NODE_MARKER } from "../session-marker.ts";

export interface Conversation {
	tool: "pi" | "claude";
	/** The session id (pi: from its header; Claude Code: its file name). */
	id: string;
	path: string;
	cwd: string;
	title?: string;
	/** Last write (file mtime), ISO. */
	updated?: string;
	/** The node's own pi session. */
	live: boolean;
}

export function mtimeIso(path: string): string | undefined {
	try {
		return statSync(path).mtime.toISOString();
	} catch {
		return undefined;
	}
}

/**
 * The working directory of a Claude Code transcript's latest entry. Claude Code keeps its
 * transcripts in a folder named after the directory it was started in, which for a background
 * session in `.claude/worktrees/<name>` is the worktree, not the node's folder (the source row's
 * cwd is the node folder it was first seen in). M-m J must start agent-shell in the transcript's
 * directory or Claude Code says no session matches.
 */
export function claudeTranscriptCwd(path: string): string | undefined {
	try {
		const size = statSync(path).size;
		const bytes = Math.min(size, 64 * 1024);
		const fd = openSync(path, "r");
		let text: string;
		try {
			const buf = Buffer.alloc(bytes);
			readSync(fd, buf, 0, bytes, size - bytes);
			text = buf.toString("utf8");
		} finally {
			closeSync(fd);
		}
		// The read starts mid-file: drop the cut-off first line so a half-read "cwd" cannot match.
		const nl = text.indexOf("\n");
		if (nl >= 0) text = text.slice(nl + 1);
		const matches = [...text.matchAll(/"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/g)];
		const last = matches.at(-1)?.[1];
		if (!last) return undefined;
		try {
			return JSON.parse(`"${last}"`) as string;
		} catch {
			return last;
		}
	} catch {
		return undefined;
	}
}

/** id and cwd from the first line of a pi session file. */
export function piSessionHeader(path: string): { id?: string; cwd?: string } {
	try {
		const first = readFileSync(path, "utf8").split("\n", 1)[0] ?? "";
		const h = JSON.parse(first) as { type?: string; id?: string; cwd?: string };
		return h.type === "session" ? { id: h.id, cwd: h.cwd } : {};
	} catch {
		return {};
	}
}

/** The node's live pi session and its Claude Code sessions not merged in (or written since), newest first. */
export function openConversations(graph: GraphStore, node: NodeRow, opts: { includeFolded?: boolean } = {}): Conversation[] {
	const out: Conversation[] = [];
	if (node.session_file && existsSync(node.session_file)) {
		const h = piSessionHeader(node.session_file);
		if (h.id) out.push({ tool: "pi", id: h.id, path: node.session_file, cwd: h.cwd ?? node.cwd ?? "", updated: mtimeIso(node.session_file), live: true });
	}
	for (const s of graph.sessionSources(node.id)) {
		if (s.tool !== "claude" || !s.session_id || !existsSync(s.path)) continue;
		const updated = mtimeIso(s.path) ?? s.updated_at ?? undefined;
		if (!opts.includeFolded && s.folded_at && (updated ?? "") <= s.folded_at) continue;
		const cwd = claudeTranscriptCwd(s.path) ?? s.cwd;
		out.push({ tool: "claude", id: s.session_id, path: s.path, cwd, title: s.title ?? undefined, updated, live: false });
	}
	return out.sort((a, b) => (b.updated ?? "").localeCompare(a.updated ?? ""));
}

/** The conversations as one text for the briefing model: newest first, each cut to its latest part. */
export function conversationsText(convs: Conversation[], maxChars = 60_000): string {
	const per = Math.max(4000, Math.floor(maxChars / Math.max(1, convs.length)));
	return convs
		.map((c) => {
			const text = readTranscript(c.path, c.tool)
				.map((l) => `${l.role.toUpperCase()}: ${l.text}`)
				.join("\n\n");
			const cut = text.length > per ? `[… earlier part cut]\n${text.slice(-per)}` : text;
			const head = `<session tool="${c.tool === "pi" ? "pi" : "Claude Code"}" id="${c.id}" last_active="${c.updated ?? "?"}"${c.title ? ` title="${c.title.replace(/"/g, "'")}"` : ""}>`;
			return `${head}\n${cut}\n</session>`;
		})
		.join("\n\n")
		.slice(0, maxChars + 2000);
}

/**
 * Writes the node's new pi session: the briefing as its first exchange, so it carries the merged
 * context however it is opened (by the hub, or directly with M-m J), and a session file exists
 * right away (pi writes one only once a conversation exists).
 */
export function seedNodeSession(node: NodeRow, brief: string, merged: Conversation[], sessionDir?: string): string {
	const list = merged.map((c) => `- ${c.tool === "pi" ? "pi" : "Claude Code"} ${c.id.slice(0, 8)}${c.title ? ` "${c.title}"` : ""}, last active ${(c.updated ?? "?").slice(0, 10)}`);
	return seedSession(
		node,
		`pi-one merged the earlier conversations of "${node.title}" into this session. Briefing:\n\n${brief}\n\nMerged (readable with past_sessions):\n${list.join("\n")}`,
		"Understood. I continue from this briefing; the earlier conversations stay readable with past_sessions.",
		sessionDir,
	);
}

/** A first session for a node that has none yet (opening it in herdr needs a file to point pi at). */
export function seedFreshSession(node: NodeRow, sessionDir?: string): string {
	const summary = node.summary_l1 ? `\n\nWhat the hub knows about it so far: ${node.summary_l1}` : "";
	return seedSession(node, `pi-one opened this as the own session of "${node.title}" (folder ${node.cwd ?? "none"}).${summary}`, "Ready.", sessionDir);
}

/** A node session file with the node marker and one exchange (user text, a fixed acknowledgement). */
export function seedSession(node: NodeRow, userText: string, ack: string, sessionDir?: string): string {
	const sm = SessionManager.create(node.cwd ?? homedir(), sessionDir);
	sm.appendCustomEntry(NODE_MARKER, { nodeId: node.id, slug: node.slug, kind: node.kind });
	sm.appendSessionInfo(`[hub] ${node.title}`);
	const now = Date.now();
	sm.appendMessage({ role: "user", content: [{ type: "text", text: userText }], timestamp: now });
	sm.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: ack }],
		api: "pi-one",
		provider: "pi-one",
		model: "handover",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: now,
	});
	const file = sm.getSessionFile();
	if (!file || !existsSync(file)) throw new Error("pi did not write the new session file");
	return file;
}
