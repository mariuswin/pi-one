/**
 * The harnesses the hub can delegate to: Claude Code (built in) and the ones configured in
 * ~/.pi/hub/harnesses.json. A broken file or entry is reported in `errors` and left out; the rest
 * keeps working.
 */
import { existsSync, readFileSync } from "node:fs";
import { setHarnessTranscriptReader } from "../import/sessions.ts";
import { hubPaths } from "../paths.ts";
import { CLAUDE_ID, claudeHarness } from "./claude.ts";
import { cliHarness, HarnessConfigError, validateCliConfig } from "./cli.ts";
import type { Harness } from "./types.ts";

export interface HarnessRegistry {
	/** Claude Code first, then the configured ones in file order. */
	list: Harness[];
	get(id: string): Harness | undefined;
	/** Problems with harnesses.json (shown to the user; the broken entries are left out). */
	errors: string[];
}

export function harnessRegistry(list: Harness[], errors: string[] = []): HarnessRegistry {
	return { list, errors, get: (id) => list.find((h) => h.id === id) };
}

// Sessions of configured harnesses (session_sources.tool = their id) are read by their harness.
setHarnessTranscriptReader((path, tool) => loadHarnesses().get(tool)?.readTranscript(path) ?? []);

export function loadHarnesses(path = hubPaths.harnesses()): HarnessRegistry {
	const list: Harness[] = [claudeHarness()];
	const errors: string[] = [];
	if (!existsSync(path)) return harnessRegistry(list, errors);
	let raw: { harnesses?: Record<string, unknown> };
	try {
		raw = JSON.parse(readFileSync(path, "utf8"));
	} catch (e) {
		return harnessRegistry(list, [`${path}: ${(e as Error).message}`]);
	}
	const entries = raw && typeof raw === "object" && raw.harnesses && typeof raw.harnesses === "object" ? Object.entries(raw.harnesses) : [];
	if (!entries.length && raw?.harnesses === undefined) errors.push(`${path}: expected { "harnesses": { "<id>": { … } } }.`);
	const prefixes = new Set(list.map((h) => h.jobPrefix));
	for (const [id, cfg] of entries) {
		if (id === CLAUDE_ID) {
			errors.push(`${path}: "claude" is built in and cannot be redefined.`);
			continue;
		}
		try {
			const h = cliHarness(id, validateCliConfig(id, cfg));
			if (prefixes.has(h.jobPrefix)) throw new HarnessConfigError(`harness "${id}": job prefix "${h.jobPrefix}" is taken; set "jobPrefix".`);
			prefixes.add(h.jobPrefix);
			list.push(h);
		} catch (e) {
			if (!(e instanceof HarnessConfigError)) throw e;
			errors.push(`${path}: ${e.message}`);
		}
	}
	return harnessRegistry(list, errors);
}
