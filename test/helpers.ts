import { seedSession } from "../core/lifecycle/conversations.ts";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

/** Isolated temp layout: hub dir, agent dir, session dir, a work dir. */
export function tempLayout() {
	const root = mkdtempSync(join(tmpdir(), "pi-one-test-"));
	const dirs = {
		root,
		hub: join(root, "hub"),
		agent: join(root, "agent"),
		sessions: join(root, "sessions"),
		work: join(root, "work"),
	};
	for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
	process.env.PI_HUB_DIR = dirs.hub;
	return dirs;
}

export async function fauxRuntime(agentDir: string) {
	const faux = fauxProvider({
		provider: "faux",
		models: [{ id: "strong-1", contextWindow: 200_000 }, { id: "cheap-1", contextWindow: 50_000 }, { id: "other-1" }],
	});
	const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, allowModelNetwork: false });
	modelRuntime.registerNativeProvider(faux.provider);
	await modelRuntime.setRuntimeApiKey("faux", "test");
	return { faux, modelRuntime };
}

export function writeModels(hub: string, map: unknown) {
	writeFileSync(join(hub, "models.json"), JSON.stringify(map));
}

/** Gives a node a pi session file with one exchange (what a turn in its herdr session would leave). */
export function giveSession(hub: import("../core/hub.ts").Hub, nodeId: string, user: string, assistant: string): string {
	const node = hub.graph.requireNode(nodeId);
	const file = seedSession(node, user, assistant, hub.opts.sessionDir);
	hub.graph.updateNode(nodeId, { sessionFile: file, lastActive: new Date().toISOString() });
	return file;
}
