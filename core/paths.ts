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
};
