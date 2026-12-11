/**
 * Claude Code as a sub-agent: runs `claude -p` headless in a node's folder, inside the node's
 * sandbox (plus Claude Code's own state in ~/.claude), and parses its stream-json output.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { NodeAccess } from "../policy/access.ts";
import { killGroup, SANDBOX_MISSING, spawnSandboxed } from "../policy/sandbox.ts";

export type ClaudePermissionMode = "auto" | "acceptEdits" | "plan";

export interface ClaudeRunOptions {
	prompt: string;
	cwd: string;
	access: NodeAccess;
	/** Session to continue (`--resume`). */
	resume?: string;
	model?: string;
	permissionMode?: ClaudePermissionMode;
	signal?: AbortSignal;
	onEvent?: (e: ClaudeEvent) => void;
	/** Command to run instead of `claude` (tests). */
	bin?: string;
}

/**
 * Events of a run. `tool` is a complete tool call (with its argument summary); `tool_start` comes
 * earlier, as soon as Claude Code begins a tool call (partial messages); `tool_done` when its result
 * is back; `activity` for any other sign of life (a streamed text chunk, a status line).
 */
export type ClaudeEvent =
	| { type: "init"; sessionId: string; model?: string }
	| { type: "text"; text: string }
	| { type: "tool"; name: string; detail?: string }
	| { type: "tool_start"; name: string }
	| { type: "tool_done" }
	| { type: "activity"; writing: boolean };

export interface ClaudeRunResult {
	text: string;
	sessionId?: string;
	isError: boolean;
	costUsd?: number;
	tools: string[];
	aborted: boolean;
	stderr: string;
}

let claudePath: string | null | undefined;
const partialSupport = new Map<string, boolean>();

/**
 * Whether this `claude` streams partial messages (`--include-partial-messages`): events while the
 * model writes or starts a tool call, not only whole messages. Asked once per binary via --help.
 */
export function supportsPartialMessages(bin: string): boolean {
	let ok = partialSupport.get(bin);
	if (ok === undefined) {
		const r = spawnSync(bin, ["--help"], { encoding: "utf8", timeout: 15_000 });
		ok = r.status === 0 && /--include-partial-messages/.test(r.stdout ?? "");
		partialSupport.set(bin, ok);
	}
	return ok;
}

/** Absolute path of the `claude` CLI, or null. */
export function findClaude(): string | null {
	if (process.env.PI_HUB_CLAUDE_BIN) return process.env.PI_HUB_CLAUDE_BIN;
	if (claudePath !== undefined) return claudePath;
	const r = spawnSync("sh", ["-c", "command -v claude"], { encoding: "utf8" });
	claudePath = r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
	return claudePath;
}

/** Claude Code's own state: login, settings, session files. Read-write inside the sandbox. */
export const claudeStatePaths = () => [join(homedir(), ".claude"), join(homedir(), ".claude.json")];

/** Path of a Claude Code session file, found by its id. */
export function claudeSessionFile(sessionId: string): string | undefined {
	const root = join(homedir(), ".claude", "projects");
	if (!existsSync(root)) return undefined;
	for (const d of readdirSync(root)) {
		const f = join(root, d, `${sessionId}.jsonl`);
		if (existsSync(f)) return f;
	}
	return undefined;
}

export function runClaudeCode(o: ClaudeRunOptions): Promise<ClaudeRunResult> {
	return new Promise((resolve) => {
		const bin = o.bin ?? findClaude();
		const done = (r: Partial<ClaudeRunResult>) => resolve({ text: "", isError: true, tools: [], aborted: false, stderr: "", ...r });
		if (!bin) return done({ text: "Claude Code (`claude`) is not installed or not on PATH." });
		const argv = [bin, "-p", o.prompt, "--output-format", "stream-json", "--verbose", "--permission-mode", o.permissionMode ?? "auto"];
		if (o.resume) argv.push("--resume", o.resume);
		if (o.model) argv.push("--model", o.model);
		// Only the installed CLI is asked; a test double (o.bin, PI_HUB_CLAUDE_BIN) gets plain stream-json.
		if (!o.bin && !process.env.PI_HUB_CLAUDE_BIN && supportsPartialMessages(bin)) argv.push("--include-partial-messages");
		const child =
			o.access.policy.sandbox === "off"
				? spawn(argv[0]!, argv.slice(1), { cwd: o.cwd, stdio: ["ignore", "pipe", "pipe"], detached: true })
				: spawnSandboxed(o.access, o.cwd, argv, { extraRw: claudeStatePaths().filter((p) => existsSync(p)) });
		if (!child) return done({ text: SANDBOX_MISSING });
		const r: ClaudeRunResult = { text: "", isError: false, tools: [], aborted: false, stderr: "" };
		let lastText = "";
		let buf = "";
		const kill = () => {
			r.aborted = true;
			killGroup(child);
		};
		if (o.signal?.aborted) kill();
		else o.signal?.addEventListener("abort", kill, { once: true });
		const line = (l: string) => {
			let d: {
				type?: string;
				subtype?: string;
				session_id?: string;
				model?: string;
				message?: { content?: unknown };
				result?: string;
				is_error?: boolean;
				total_cost_usd?: number;
				event?: { type?: string; content_block?: { type?: string; name?: string }; delta?: { type?: string } };
			};
			try {
				d = JSON.parse(l);
			} catch {
				return;
			}
			if (d.type === "system" && d.subtype === "init" && d.session_id) {
				r.sessionId = d.session_id;
				o.onEvent?.({ type: "init", sessionId: d.session_id, model: d.model });
			} else if (d.type === "assistant" && Array.isArray(d.message?.content)) {
				for (const c of d.message.content as { type: string; text?: string; name?: string; input?: Record<string, unknown> }[]) {
					if (c.type === "text" && c.text) {
						lastText = c.text;
						o.onEvent?.({ type: "text", text: c.text });
					} else if (c.type === "tool_use" && c.name) {
						r.tools.push(c.name);
						const i = c.input ?? {};
						const detail = String(i.command ?? i.file_path ?? i.path ?? i.pattern ?? i.description ?? "").split("\n")[0]!.slice(0, 80);
						o.onEvent?.({ type: "tool", name: c.name, detail });
					}
				}
			} else if (d.type === "stream_event" && d.event) {
				const ev = d.event;
				if (ev.type === "content_block_start" && ev.content_block?.type === "tool_use" && ev.content_block.name) o.onEvent?.({ type: "tool_start", name: ev.content_block.name });
				else o.onEvent?.({ type: "activity", writing: ev.type === "content_block_delta" && ev.delta?.type === "text_delta" });
			} else if (d.type === "user" && Array.isArray(d.message?.content) && (d.message.content as { type?: string }[]).some((c) => c.type === "tool_result")) {
				o.onEvent?.({ type: "tool_done" });
			} else if (d.type === "result") {
				r.text = d.result ?? lastText;
				r.isError = !!d.is_error || d.subtype !== "success";
				r.costUsd = d.total_cost_usd;
				r.sessionId = d.session_id ?? r.sessionId;
			}
		};
		child.stdout!.on("data", (chunk: Buffer) => {
			buf += chunk.toString();
			let i: number;
			while ((i = buf.indexOf("\n")) >= 0) {
				line(buf.slice(0, i));
				buf = buf.slice(i + 1);
			}
		});
		child.stderr!.on("data", (chunk: Buffer) => {
			r.stderr = (r.stderr + chunk.toString()).slice(-4000);
		});
		child.on("error", (e) => done({ text: e.message }));
		child.on("close", (code) => {
			o.signal?.removeEventListener("abort", kill);
			if (buf.trim()) line(buf);
			if (!r.text) {
				r.text = lastText || (r.aborted ? "(aborted)" : `Claude Code exited with code ${code}. ${r.stderr.trim().split("\n").slice(-5).join("\n")}`);
				if (!lastText) r.isError = true;
			}
			resolve(r);
		});
	});
}
