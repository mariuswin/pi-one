import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Root of all hub state. Override with PI_HUB_DIR (used by tests). */
export function hubDir(): string {
	return process.env.PI_HUB_DIR ?? join(homedir(), ".pi", "hub");
}

export const hubPaths = {
	graph: () => join(hubDir(), "graph.sqlite"),
	models: () => join(hubDir(), "models.json"),
	beads: () => join(hubDir(), "beads", ".beads"),
	rules: () => join(hubDir(), "rules"),
	views: () => join(hubDir(), "views"),
	snapshots: () => join(hubDir(), "views", ".snapshots"),
	log: () => join(hubDir(), "log"),
	/** GUI preferences (zoom); kept here because hubd's port, and so the page's storage, changes per start. */
	guiSettings: () => join(hubDir(), "gui.json"),
};

/** Small JSON state shared by hub and node-mode instances (e.g. the hub session file for /hub). */
export interface HubStateFile {
	hubSessionFile?: string;
	/** Set when the first-start setup ran. */
	onboarded?: string;
}

export function readHubState(): HubStateFile {
	try {
		return JSON.parse(readFileSync(join(hubDir(), "state.json"), "utf8")) as HubStateFile;
	} catch {
		return {};
	}
}

export function writeHubState(patch: HubStateFile): void {
	mkdirSync(hubDir(), { recursive: true });
	writeFileSync(join(hubDir(), "state.json"), JSON.stringify({ ...readHubState(), ...patch }, null, 2));
}
