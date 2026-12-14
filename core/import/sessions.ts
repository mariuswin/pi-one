/**
 * Import of existing pi and Claude Code sessions: one node per project folder, the newest pi
 * session becomes the node's own session, everything else stays readable history (past_sessions).
 * Reads session files only; never changes or deletes them.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import type { GraphStore } from "../graph/store.ts";
import type { NodeRow } from "../graph/types.ts";
import { privateByPath, tooBroad, within } from "../policy/access.ts";
import { hubDir, readHubState } from "../paths.ts";
import { NODE_MARKER } from "../runtime/runtime.ts";

/** "pi", "claude", or the id of a configured harness (core/harness). */
export type SessionTool = "pi" | "claude" | (string & {});

export interface FoundSession {
	path: string;
	tool: SessionTool;
	sessionId?: string;
	cwd: string;
	title?: string;
	firstPrompt?: string;
	startedAt?: string;
	updatedAt?: string;
	/** User and assistant messages. */
	messages: number;
	/** A pi-one hub or node session (skipped). */
	hubSession: boolean;
}

export interface TranscriptLine {
	role: "user" | "assistant";
	text: string;
	at?: string;
}

export const piSessionsDir = () => join(homedir(), ".pi", "agent", "sessions");
export const claudeProjectsDir = () => join(homedir(), ".claude", "projects");

function jsonl(path: string): unknown[] {
	const out: unknown[] = [];
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return out;
	}
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			out.push(JSON.parse(line));
		} catch {
			// partial last line of a running session
		}
	}
	return out;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Text of a message content (string or blocks); tool calls and results are left out. */
function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((c: { type?: string; text?: string }) => (c?.type === "text" && typeof c.text === "string" ? c.text : ""))
		.filter(Boolean)
		.join("\n");
}

/** Drops harness noise (system reminders, slash-command wrappers) from Claude Code user text. */
function cleanClaude(text: string): string {
	return text
		.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
		.replace(/<(command-[a-z]+|local-command-[a-z]+)>[\s\S]*?<\/\1>/g, "")
		.trim();
}

// ------------------------------------------------------------------ pi

export function readPiSession(path: string): { info: FoundSession; lines: TranscriptLine[] } | undefined {
	const entries = jsonl(path) as { type?: string; cwd?: string; id?: string; timestamp?: string; name?: string; customType?: string; message?: { role?: string; content?: unknown } }[];
	const head = entries[0];
	if (!head || head.type !== "session" || !head.cwd) return undefined;
	const lines: TranscriptLine[] = [];
	let title: string | undefined;
	let hub = false;
	for (const e of entries) {
		if (e.type === "session_info" && e.name) title = e.name;
		if (e.type === "custom" && (e.customType === NODE_MARKER || e.customType === "pi-one-focus")) hub = true;
		if (e.type === "message" && (e.message?.role === "user" || e.message?.role === "assistant")) {
			const text = contentText(e.message.content).trim();
			if (text) lines.push({ role: e.message.role, text, at: e.timestamp });
		}
	}
	const first = lines.find((l) => l.role === "user");
	return {
		info: {
			path,
			tool: "pi",
			sessionId: head.id,
			cwd: resolve(head.cwd),
			title,
			firstPrompt: first ? clip(first.text.replace(/\s+/g, " "), 200) : undefined,
			startedAt: head.timestamp,
			updatedAt: lines.at(-1)?.at ?? head.timestamp,
			messages: lines.length,
			hubSession: hub || (title?.startsWith("[hub] ") ?? false),
		},
		lines,
	};
}

/** `since`: only files written after this time (ms), so a discovery pass reads just what changed. */
export function scanPiSessions(dir = piSessionsDir(), since = 0): FoundSession[] {
	if (!existsSync(dir)) return [];
	const out: FoundSession[] = [];
	for (const sub of readdirSync(dir)) {
		const d = join(dir, sub);
		if (!statSync(d).isDirectory()) continue;
		for (const f of readdirSync(d)) if (f.endsWith(".jsonl") && changedSince(join(d, f), since)) {
			const s = readPiSession(join(d, f));
			if (s) out.push(s.info);
		}
	}
	return out;
}

function changedSince(path: string, since: number): boolean {
	if (!since) return true;
	try {
		return statSync(path).mtimeMs > since;
	} catch {
		return false;
	}
}

// ------------------------------------------------------------------ Claude Code

export function readClaudeSession(path: string): { info: FoundSession; lines: TranscriptLine[] } | undefined {
	const entries = jsonl(path) as {
		type?: string;
		cwd?: string;
		sessionId?: string;
		timestamp?: string;
		aiTitle?: string;
		summary?: string;
		isMeta?: boolean;
		isSidechain?: boolean;
		message?: { role?: string; content?: unknown };
	}[];
	let cwd: string | undefined;
	let sessionId: string | undefined;
	let title: string | undefined;
	const lines: TranscriptLine[] = [];
	for (const e of entries) {
		cwd ??= e.cwd;
		sessionId ??= e.sessionId;
		if (e.type === "ai-title" && e.aiTitle) title = e.aiTitle;
		if (e.type === "summary" && e.summary && !title) title = e.summary;
		if ((e.type === "user" || e.type === "assistant") && !e.isMeta && !e.isSidechain) {
			const raw = contentText(e.message?.content);
			const text = e.type === "user" ? cleanClaude(raw) : raw.trim();
			if (text) lines.push({ role: e.type, text, at: e.timestamp });
		}
	}
	if (!cwd) return undefined;
	const first = lines.find((l) => l.role === "user");
	return {
		info: {
			path,
			tool: "claude",
			sessionId,
			cwd: resolve(cwd),
			title,
			firstPrompt: first ? clip(first.text.replace(/\s+/g, " "), 200) : undefined,
			startedAt: lines[0]?.at,
			updatedAt: lines.at(-1)?.at,
			messages: lines.length,
			hubSession: false,
		},
		lines,
	};
}

/** Main sessions only: subagent transcripts live in subfolders and are left out. */
export function scanClaudeSessions(dir = claudeProjectsDir(), since = 0): FoundSession[] {
	if (!existsSync(dir)) return [];
	const out: FoundSession[] = [];
	for (const sub of readdirSync(dir)) {
		const d = join(dir, sub);
		if (!statSync(d).isDirectory()) continue;
		for (const f of readdirSync(d)) if (f.endsWith(".jsonl") && changedSince(join(d, f), since)) {
			const s = readClaudeSession(join(d, f));
			if (s) out.push(s.info);
		}
	}
	return out;
}

export function readTranscript(path: string, tool: SessionTool): TranscriptLine[] {
	if (tool === "pi") return readPiSession(path)?.lines ?? [];
	if (tool === "claude") return readClaudeSession(path)?.lines ?? [];
	return [];
}

// ------------------------------------------------------------------ plan

export interface ProjectPlan {
	cwd: string;
	title: string;
	kind: "coding" | "general";
	private: boolean;
	/** Existing node for this folder (sessions are attached to it). */
	existing?: NodeRow;
	/** Folder of the parent project (nearest imported or existing ancestor folder). */
	parentCwd?: string;
	sessions: FoundSession[];
	/** Newest pi session: becomes the node's own session when the node has none. */
	adopt?: FoundSession;
}

export interface ImportPlan {
	projects: ProjectPlan[];
	skipped: { cwd: string; reason: string; sessions: number }[];
	alreadyImported: number;
}

const isTmp = (p: string) => [tmpdir(), "/tmp", "/var/tmp"].some((t) => p === t || p.startsWith(t + sep));

export function isGitRepo(dir: string): boolean {
	return existsSync(join(dir, ".git"));
}

export function planImport(graph: GraphStore, found: FoundSession[], opts: { skipTemp?: boolean } = {}): ImportPlan {
	const hubSessionFile = readHubState().hubSessionFile;
	const skipped = new Map<string, { reason: string; sessions: number }>();
	const skip = (cwd: string, reason: string) => {
		const s = skipped.get(cwd) ?? { reason, sessions: 0 };
		s.sessions++;
		skipped.set(cwd, s);
	};
	let alreadyImported = 0;
	const byCwd = new Map<string, FoundSession[]>();
	for (const s of found) {
		if (graph.getSessionSource(s.path) || graph.getBySessionFile(s.path)) {
			alreadyImported++;
			continue;
		}
		if (s.hubSession || s.path === hubSessionFile || within(s.cwd, hubDir())) skip(s.cwd, "pi-one session");
		else if ((opts.skipTemp ?? true) && isTmp(s.cwd)) skip(s.cwd, "temporary folder");
		else if (!existsSync(s.cwd)) skip(s.cwd, "folder no longer exists");
		else if (s.messages === 0) skip(s.cwd, "empty session");
		else byCwd.set(s.cwd, [...(byCwd.get(s.cwd) ?? []), s]);
	}
	const cwds = [...byCwd.keys()].sort();
	const projects: ProjectPlan[] = cwds.map((cwd) => {
		const sessions = byCwd.get(cwd)!.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
		const existing = graph.nodeByCwd(cwd);
		const home = cwd === homedir();
		// Nest under the nearest ancestor folder that is a project too; the home folder never becomes a parent.
		const parentCwd = [...cwds, ...graph.listNodes().map((n) => n.cwd).filter((c): c is string => !!c)]
			.filter((c) => c !== cwd && !tooBroad(c) && within(cwd, c))
			.sort((a, b) => b.length - a.length)[0];
		return {
			cwd,
			title: home ? "Home" : basename(cwd),
			kind: isGitRepo(cwd) ? "coding" : "general",
			// Home folder sessions and folders listed in policy.json `private` are private.
			private: privateByPath(cwd),
			existing,
			parentCwd,
			sessions,
			adopt: existing?.session_file ? undefined : sessions.find((s) => s.tool === "pi"),
		};
	});
	return { projects, skipped: [...skipped].map(([cwd, s]) => ({ cwd, ...s })), alreadyImported };
}

export function renderPlan(plan: ImportPlan): string[] {
	const home = homedir();
	const short = (p: string) => (p.startsWith(home) ? `~${p.slice(home.length)}` : p);
	const lines: string[] = [];
	const depth = (p: ProjectPlan): number => {
		const parent = plan.projects.find((x) => x.cwd === p.parentCwd);
		return parent ? depth(parent) + 1 : 0;
	};
	for (const p of plan.projects) {
		const pi = p.sessions.filter((s) => s.tool === "pi").length;
		const cc = p.sessions.length - pi;
		const what = p.existing ? `→ existing node ${p.existing.slug}` : `new ${p.kind} node${p.private ? ", private" : ""}`;
		lines.push(`${"  ".repeat(depth(p))}${short(p.cwd)}  ${what}  (pi ${pi}, Claude Code ${cc}${p.adopt ? ", continues the newest pi session" : ""})`);
	}
	if (plan.skipped.length) {
		lines.push("", "Skipped:");
		for (const s of plan.skipped) lines.push(`  ${short(s.cwd)}: ${s.reason} (${s.sessions})`);
	}
	if (plan.alreadyImported) lines.push("", `${plan.alreadyImported} session(s) were imported before.`);
	return lines;
}

export interface ImportResult {
	created: NodeRow[];
	attached: number;
}

/** Applies a plan: creates nodes (parents first) and records every session as a source. */
export function applyImport(
	graph: GraphStore,
	plan: ImportPlan,
	createNode: (input: { kind: string; title: string; cwd: string; parentId?: string; private: boolean; sessionFile?: string }) => NodeRow,
): ImportResult {
	const created: NodeRow[] = [];
	const nodeFor = new Map<string, NodeRow>();
	let attached = 0;
	// Parents have shorter paths: sorting by length creates them first.
	for (const p of [...plan.projects].sort((a, b) => a.cwd.length - b.cwd.length)) {
		const parent = p.parentCwd ? (nodeFor.get(p.parentCwd) ?? graph.nodeByCwd(p.parentCwd)) : undefined;
		let node = p.existing;
		if (!node) {
			node = createNode({ kind: p.kind, title: p.title, cwd: p.cwd, parentId: parent?.id, private: p.private, sessionFile: p.adopt?.path });
			const s = p.sessions[0];
			const l0 = s?.title ?? s?.firstPrompt;
			if (l0) node = graph.updateNode(node.id, { summaryL0: clip(l0.replace(/\s+/g, " "), 160) });
			created.push(node);
		} else if (p.adopt) {
			node = graph.updateNode(node.id, { sessionFile: p.adopt.path });
		}
		nodeFor.set(p.cwd, node);
		for (const s of p.sessions) {
			graph.addSessionSource({
				path: s.path,
				tool: s.tool,
				session_id: s.sessionId ?? null,
				node_id: node.id,
				cwd: s.cwd,
				title: s.title ?? null,
				first_prompt: s.firstPrompt ?? null,
				started_at: s.startedAt ?? null,
				updated_at: s.updatedAt ?? null,
				messages: s.messages,
				adopted: s.path === p.adopt?.path ? 1 : 0,
			});
			attached++;
		}
	}
	return { created, attached };
}

