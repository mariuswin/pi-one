/**
 * Harnesses: coding agents the hub delegates to (docs/harnesses.md). Claude Code is the built-in
 * one; others are configured in ~/.pi/hub/harnesses.json. The job system (jobs.ts) runs any of
 * them the same way.
 */
import type { TranscriptLine } from "../import/sessions.ts";
import type { NodeAccess } from "../policy/access.ts";

export type PermissionMode = "auto" | "acceptEdits" | "plan";

/**
 * Events of a run. `tool` is a complete tool call (with its argument summary); `tool_start` comes
 * earlier, as soon as the agent begins a tool call; `tool_done` when its result is back;
 * `activity` for any other sign of life (a streamed text chunk, a status line).
 */
export type HarnessEvent =
	| { type: "init"; sessionId: string; model?: string }
	| { type: "text"; text: string }
	| { type: "tool"; name: string; detail?: string }
	| { type: "tool_start"; name: string }
	| { type: "tool_done" }
	| { type: "activity"; writing: boolean };

export interface HarnessRunOptions {
	prompt: string;
	cwd: string;
	access: NodeAccess;
	/** Session to continue. */
	resume?: string;
	model?: string;
	/** Claude Code only; other harnesses ignore it. */
	permissionMode?: PermissionMode;
	signal?: AbortSignal;
	onEvent?: (e: HarnessEvent) => void;
	/** Command to run instead of the configured one (tests). */
	bin?: string;
}

export interface HarnessRunResult {
	text: string;
	sessionId?: string;
	isError: boolean;
	costUsd?: number;
	tools: string[];
	aborted: boolean;
	stderr: string;
}

/** What a harness needs to know about a job to place its transcript. */
export interface TranscriptJob {
	id: string;
	sessionId?: string;
	/** Transcript file of the session the job continues (from the graph), if any. */
	knownFile?: string;
}

export interface Harness {
	/** "claude", "codex"; also the session tool name in the graph (session_sources.tool). */
	id: string;
	label: string;
	/** Job ids: <prefix>-<n>. */
	jobPrefix: string;
	/** An external model: refused for private nodes. */
	external: boolean;
	/** Jobs can continue a session; else every job starts a new one. */
	canResume: boolean;
	/** Its sessions have a transcript the GUI can show ("transcript": "none" has not). */
	transcripts: boolean;
	/** Why it cannot run right now (binary missing), or undefined. */
	available(): string | undefined;
	run(o: HarnessRunOptions): Promise<HarnessRunResult>;
	/** Where the conversation of a job's session is (or will be), or undefined (no transcript). */
	transcriptFile(job: TranscriptJob): string | undefined;
	readTranscript(path: string): TranscriptLine[];
	/** Called around a run when pi-one keeps the transcript itself ("record"). */
	record?: { prompt(file: string, text: string): void; answer(file: string, text: string): void };
}
