import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { buildHubMap } from "../core/hub-context.ts";
import { Hub } from "../core/hub.ts";
import type { HcRunner } from "../core/herdr.ts";
import { fauxRuntime, giveSession, tempLayout, writeModels } from "./helpers.ts";

const DAY = 86_400_000;

async function setup(lifecycle: Record<string, unknown> = {}, herdr?: HcRunner) {
	const l = tempLayout();
	const { faux, modelRuntime } = await fauxRuntime(l.agent);
	writeModels(l.hub, { cheap: { provider: "faux", model: "other-1" }, private: { provider: "faux", model: "cheap-1" } });
	writeFileSync(join(l.hub, "lifecycle.json"), JSON.stringify(lifecycle));
	const hub = new Hub({
		modelRuntime: async () => modelRuntime,
		fallbackModel: () => modelRuntime.getModel("faux", "strong-1"),
		graphPath: ":memory:",
		agentDir: l.agent,
		sessionDir: l.sessions,
		bd: { bin: join(l.root, "no-bd") },
		herdr,
	});
	const settle = async () => {
		await new Promise((r) => setTimeout(r, 20));
		await hub.lifecycle.idle();
	};
	const summary = (l0: string) => fauxAssistantMessage(JSON.stringify({ l0, l1: `${l0} in detail.` }));
	return { l, faux, hub, settle, summary };
}

describe("automatic session management", () => {
	it("refreshes summaries in the sweep once a node's session was written and has been quiet, also while it is open", async () => {
		const { faux, hub, summary } = await setup();
		const n = hub.createNode({ kind: "general", title: "Topic" });
		giveSession(hub, n.id, "question", "answer");
		expect(hub.lifecycle.isStale(hub.graph.requireNode(n.id))).toBe(true);
		// Written just now: it waits for idleMinutes.
		expect(await hub.lifecycle.sweep()).toEqual([]);
		expect(hub.graph.requireNode(n.id).summary_l0).toBeNull();
		// Quiet now, and open in a session (protected): summaries only read the file, so it gets one.
		hub.graph.updateNode(n.id, { lastActive: new Date(Date.now() - DAY).toISOString() });
		hub.lifecycle.protect = () => [n.id];
		faux.setResponses([summary("Fresh summary.")]);
		await hub.lifecycle.sweep();
		expect(hub.graph.requireNode(n.id).summary_l0).toBe("Fresh summary.");
		expect(hub.lifecycle.isStale(hub.graph.requireNode(n.id))).toBe(false);
		await hub.dispose();
	});

	it("closes node terminals in herdr that were quiet for closeIdleHours, not busy ones", async () => {
		const killed: string[] = [];
		const terminals = [
			{ address: "t1", state: "live", labels: {} as Record<string, string>, status: { app: "pi", state: "done" } },
			{ address: "t2", state: "live", labels: {} as Record<string, string>, status: { app: "pi", state: "working" } },
			{ address: "t3", state: "live", labels: {} as Record<string, string>, status: { app: "pi", state: "idle" } },
		];
		const hc = async (raw: string[]) => {
			const [cmd, , arg] = raw;
			if (cmd === "ls") return JSON.stringify({ terminals: terminals.map(({ address, state }) => ({ address, state })) });
			if (cmd === "get") return JSON.stringify(terminals.find((t) => t.address === arg));
			if (cmd === "kill") {
				killed.push(raw[1]!);
				return "";
			}
			throw new Error(`unexpected ${raw.join(" ")}`);
		};
		const { hub } = await setup({}, hc);
		const [quiet, busy, fresh] = ["Quiet", "Busy", "Fresh"].map((title) => hub.createNode({ kind: "general", title }));
		for (const [i, n] of [quiet!, busy!, fresh!].entries()) {
			const file = giveSession(hub, n.id, "q", "a");
			terminals[i]!.labels["pi-one-node"] = n.id;
			if (n !== fresh) utimesSync(file, new Date(Date.now() - DAY), new Date(Date.now() - DAY));
		}
		expect(await hub.lifecycle.closeIdleTerminals(Date.now(), 12)).toEqual(["quiet"]);
		expect(killed).toEqual(["t1"]);
		await hub.dispose();
	});

	it("never archives on its own; /archive-style status changes are recorded and undone", async () => {
		const { hub } = await setup();
		const parent = hub.createNode({ kind: "area", title: "Old area" });
		const child = hub.createNode({ kind: "general", title: "Old topic", parentId: parent.id });
		expect(await hub.lifecycle.sweep(Date.now() + 400 * DAY)).toEqual([]);
		expect(hub.graph.requireNode(child.id).status).toBe("active");

		const e = hub.lifecycle.setStatus(hub.graph.requireNode(child.id), "archived", "by command", false);
		expect(buildHubMap({ graph: hub.graph, ready: [] })).toContain("Archived: old-topic");
		expect(hub.lifecycle.restore(hub.graph.requireNode(child.id))).toMatch(/Undone: old-topic archived/);
		expect(hub.graph.requireNode(child.id).status).toBe("active");
		expect(hub.graph.getLifecycleEvent(e.id)!.undone_at).not.toBeNull();
		await hub.dispose();
	});

	it("merges nodes of the same folder, keeps every session readable, never touches session files, and undoes", async () => {
		const { l, hub } = await setup();
		const repo = join(l.work, "repo");
		mkdirSync(repo, { recursive: true });
		const a = hub.createNode({ kind: "coding", title: "Repo", cwd: repo });
		const b = hub.graph.createNode({ kind: "coding", title: "Repo again", cwd: repo });
		giveSession(hub, a.id, "hello", "hi");
		const fileA = hub.graph.requireNode(a.id).session_file!;
		const before = readFileSync(fileA, "utf8");
		hub.graph.addSessionSource({ path: join(l.work, "old.jsonl"), tool: "claude", session_id: "s1", node_id: b.id, cwd: repo, title: "Old", first_prompt: null, started_at: null, updated_at: null, messages: 3, adopted: 1 });
		const kid = hub.graph.createNode({ kind: "general", title: "Kid", parentId: b.id });
		const item = hub.graph.addItem({ nodeId: b.id, kind: "fact", text: "uses pnpm" });
		hub.graph.updateNode(b.id, { summaryL1: "B knows about the build." });

		const [merge] = await hub.lifecycle.sweep();
		expect(hub.lifecycle.describe(merge!)).toBe(`repo-again merged into repo (same folder ${repo})`);
		const loser = hub.graph.requireNode(b.id);
		expect([loser.status, loser.merged_into]).toEqual(["archived", a.id]);
		expect(hub.graph.sessionSources(a.id).map((s) => [s.title, s.adopted])).toEqual([["Old", 0]]);
		expect(hub.graph.requireNode(kid.id).parent_id).toBe(a.id);
		expect(hub.graph.getItem(item.id)!.node_id).toBe(a.id);
		expect(hub.nodeContext(hub.graph.requireNode(a.id))).toContain('Merged in from "Repo again" (repo-again)');
		expect(hub.nodeContext(hub.graph.requireNode(a.id))).toContain("B knows about the build.");
		expect(readFileSync(fileA, "utf8")).toBe(before);

		hub.lifecycle.undo(merge!.id);
		const back = hub.graph.requireNode(b.id);
		expect([back.status, back.merged_into]).toEqual(["active", null]);
		expect(hub.graph.sessionSources(b.id).map((s) => s.adopted)).toEqual([1]);
		expect(hub.graph.requireNode(kid.id).parent_id).toBe(b.id);
		expect(hub.graph.getItem(item.id)!.node_id).toBe(b.id);
		expect(hub.graph.requireNode(a.id).brief).toBeNull();
		// An undone merge is not repeated; a private node of the same folder is never merged with a normal one.
		hub.graph.createNode({ kind: "coding", title: "Private repo", cwd: repo, private: true });
		expect(await hub.lifecycle.sweep()).toEqual([]);
		await hub.dispose();
	});

	it("does nothing structural with auto off, and never touches the focused node", async () => {
		const { l, hub } = await setup({ auto: false });
		const repo = join(l.work, "repo");
		mkdirSync(repo, { recursive: true });
		hub.createNode({ kind: "coding", title: "Repo", cwd: repo });
		const focused = hub.graph.createNode({ kind: "coding", title: "Repo again", cwd: repo });
		expect(await hub.lifecycle.sweep()).toEqual([]);
		writeFileSync(join(process.env.PI_HUB_DIR!, "lifecycle.json"), "{}");
		hub.lifecycle.protect = () => [focused.id];
		expect(await hub.lifecycle.sweep()).toEqual([]);
		hub.lifecycle.protect = () => [];
		expect((await hub.lifecycle.sweep()).map((e) => e.action)).toEqual(["merge"]);
		await hub.dispose();
	});
});
