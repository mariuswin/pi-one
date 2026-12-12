/** Claude Code as a harness: `claude -p` with stream-json (core/claude/code.ts). */
import { claudeSessionFile, findClaude, runClaudeCode } from "../claude/code.ts";
import { readClaudeSession } from "../import/sessions.ts";
import type { Harness } from "./types.ts";

export const CLAUDE_ID = "claude";

export function claudeHarness(): Harness {
	return {
		id: CLAUDE_ID,
		label: "Claude Code",
		jobPrefix: "cc",
		external: true,
		canResume: true,
		transcripts: true,
		available: () => (findClaude() ? undefined : "Claude Code (`claude`) is not installed or not on PATH."),
		run: runClaudeCode,
		// Claude Code writes its own session file (~/.claude/projects/…/<session>.jsonl) once the session starts.
		transcriptFile: (job) => job.knownFile ?? (job.sessionId ? claudeSessionFile(job.sessionId) : undefined),
		readTranscript: (path) => readClaudeSession(path)?.lines ?? [],
	};
}
