import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { hubPaths } from "./paths.ts";

export type LogStream = "routing" | "rules" | "tasks" | "lifecycle";

/** Appends one JSON line to ~/.pi/hub/log/<stream>.jsonl. Never throws. */
export function logEvent(stream: LogStream, event: Record<string, unknown>): void {
	try {
		const dir = hubPaths.log();
		mkdirSync(dir, { recursive: true });
		appendFileSync(join(dir, `${stream}.jsonl`), `${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`);
	} catch {
		// Logging must never break the hub.
	}
}
