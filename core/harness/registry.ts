/**
 * The harnesses the hub can delegate to. Today that is Claude Code alone; the Harness interface
 * (types.ts) keeps the job system independent of it.
 */
import { claudeHarness } from "./claude.ts";
import type { Harness } from "./types.ts";

export interface HarnessRegistry {
	list: Harness[];
	get(id: string): Harness | undefined;
}

export function harnessRegistry(list: Harness[]): HarnessRegistry {
	return { list, get: (id) => list.find((h) => h.id === id) };
}

export function loadHarnesses(): HarnessRegistry {
	return harnessRegistry([claudeHarness()]);
}
