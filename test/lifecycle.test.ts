import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { buildHubMap } from "../core/hub-context.ts";
import { Hub } from "../core/hub.ts";
import { fauxRuntime, tempLayout, writeModels } from "./helpers.ts";

const DAY = 86_400_000;

async function setup(lifecycle: Record<string, unknown> = {}) {
	const l = tempLayout();
	const { faux, modelRuntime } = await fauxRuntime(l.agent);
	writeModels(l.hub, { cheap: { provider: "faux", model: "other-1" }, private: { provider: "faux", model: "cheap-1" } });
	writeFileSync(join(l.hub, "lifecycle.json"), JSON.stringify(lifecycle));
	const hub = new Hub({
		modelRuntime: async () => modelRuntime,
		fallbackModel: () => modelRuntime.getModel("faux", "strong-1"),
		isHubExtension: () => false,
		withRuntime: true,
		graphPath: ":memory:",
		agentDir: l.agent,
		sessionDir: l.sessions,
		bd: { bin: join(l.root, "no-bd") },
	});
	const settle = async () => {
		await new Promise((r) => setTimeout(r, 20));
		await hub.lifecycle.idle();
	};
	const summary = (l0: string, extra: object = {}) => fauxAssistantMessage(JSON.stringify({ l0, l1: `${l0} in detail.`, ...extra }));
	return { l, faux, hub, settle, summary };
}

describe("automatic session management", () => {
	it("refreshes summaries after node_send-style turns, and for a focused node only when it is left", async () => {
		const { faux, hub, settle, summary } = await setup();
		const n = hub.createNode({ kind: "general", title: "Topic" });
		faux.setResponses([fauxAssistantMessage("answer"), summary("Fresh summary.")]);
		await hub.runtime!.prompt(n.id, "question");
		await settle();
		expect(hub.graph.requireNode(n.id).summary_l0).toBe("Fresh summary.");
		expect(hub.lifecycle.isStale(hub.graph.requireNode(n.id))).toBe(false);

		// Focused: no background summary per turn …
		hub.lifecycle.protect = () => [n.id];
		faux.setResponses([fauxAssistantMessage("more")]);
		await hub.runtime!.prompt(n.id, "follow-up");
		await settle();
		expect(hub.graph.requireNode(n.id).summary_l0).toBe("Fresh summary.");
		expect(hub.lifecycle.isStale(hub.graph.requireNode(n.id))).toBe(true);
		// … until the user leaves it.
		hub.lifecycle.protect = () => [];
		faux.setResponses([summary("Second summary.")]);
		await hub.lifecycle.maintainNode(n.id);
		expect(hub.graph.requireNode(n.id).summary_l0).toBe("Second summary.");
		await hub.dispose();
	});

	it("sets quiet nodes dormant, archives them later, and undoes it", async () => {
		const { hub } = await setup();
		const parent = hub.createNode({ kind: "area", title: "Old area" });
		const child = hub.createNode({ kind: "general", title: "Old topic", parentId: parent.id });
		const vault = hub.registerVault(join(tempLayout().work, "vault"), "plain").node;
		const changed: string[] = [];
		hub.events.on("graph_changed", ({ text }) => changed.push(text));

		const dormant = await hub.lifecycle.sweep(Date.now() + 20 * DAY);
		expect(dormant.map((e) => e.action)).toEqual(["dormant", "dormant", "dormant"]);
		expect(hub.graph.requireNode(parent.id).status).toBe("dormant");
		expect(changed[0]).toMatch(/old-area set to dormant \(no activity for 20 days\)/);

		// The parent waits for its child; the vault node is never archived.
		await hub.lifecycle.sweep(Date.now() + 100 * DAY);
		expect(hub.graph.requireNode(child.id).status).toBe("archived");
		expect(hub.graph.requireNode(parent.id).status).toBe("dormant");
		expect(hub.graph.requireNode(vault.id).status).toBe("dormant");
		const second = await hub.lifecycle.sweep(Date.now() + 100 * DAY);
		expect(second.map((e) => [e.action, e.node_id])).toEqual([["archive", parent.id]]);
		expect(buildHubMap({ graph: hub.graph, ready: [], vaults: [] })).toContain("Archived: old-area, old-topic");

		// Undo in reverse order; an older change cannot be undone first.
		const [archiveChild] = hub.graph.lifecycleEvents({ nodeId: child.id }).filter((e) => e.action === "archive");
		const [dormantChild] = hub.graph.lifecycleEvents({ nodeId: child.id }).filter((e) => e.action === "dormant");
		expect(() => hub.lifecycle.undo(dormantChild!.id)).toThrow(/Undo the later change/);
		hub.lifecycle.undo(archiveChild!.id);
		expect(hub.graph.requireNode(child.id).status).toBe("dormant");
		expect(hub.lifecycle.restore(hub.graph.requireNode(child.id))).toMatch(/Undone: old-topic set to dormant/);
		expect(hub.graph.requireNode(child.id).status).toBe("active");
		// The node is fresh again, so the next sweep leaves it alone.
		expect((await hub.lifecycle.sweep(Date.now() + DAY)).some((e) => e.node_id === child.id)).toBe(false);
		await hub.dispose();
	});

	it("merges nodes of the same folder, keeps every session readable, never touches session files, and undoes", async () => {
		const { l, faux, hub, settle, summary } = await setup();
		const repo = join(l.work, "repo");
		mkdirSync(repo, { recursive: true });
		const a = hub.createNode({ kind: "coding", title: "Repo", cwd: repo });
		const b = hub.graph.createNode({ kind: "coding", title: "Repo again", cwd: repo });
		faux.setResponses([fauxAssistantMessage("hi"), summary("Repo work.")]);
		await hub.runtime!.prompt(a.id, "hello");
		await settle();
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

	it("merges topic nodes that a model finds to be the same work, once per day and within one privacy class", async () => {
		const { faux, hub } = await setup();
		const t1 = hub.createNode({ kind: "general", title: "Plan trip" });
		const t2 = hub.createNode({ kind: "general", title: "Trip planning" });
		const diary = hub.createNode({ kind: "general", title: "Diary", private: true });
		for (const [n, l0] of [[t1, "Planning a trip to Rome."], [t2, "Rome trip: hotels and trains."], [diary, "Private diary."]] as const) {
			hub.graph.updateNode(n.id, { summaryL0: l0, summaryAt: new Date(Date.now() + DAY).toISOString() });
		}
		// The most recently active node survives the merge.
		hub.graph.updateNode(t1.id, { lastActive: new Date(Date.now() + 60_000).toISOString() });
		// A pair across the privacy boundary is ignored even when the model names it.
		faux.setResponses([fauxAssistantMessage('{"same": [["plan-trip", "trip-planning"], ["plan-trip", "diary"]]}')]);
		const events = await hub.lifecycle.sweep();
		expect(events.map((e) => hub.lifecycle.describe(e))).toEqual(["trip-planning merged into plan-trip (same work (model check))"]);
		expect(hub.graph.requireNode(diary.id).status).toBe("active");
		// No second model call on the same day (the faux queue is empty and would fail).
		expect(await hub.lifecycle.sweep()).toEqual([]);
		await hub.dispose();
	});

	it("splits a session that mixes separate projects into child nodes, once", async () => {
		const { faux, hub, settle, summary } = await setup({ splitMinMessages: 2 });
		const n = hub.createNode({ kind: "general", title: "Misc" });
		const topics = [
			{ title: "Garden shed", summary: "Building a garden shed. Next: buy wood." },
			{ title: "Tax return", summary: "Tax return 2026. Next: collect receipts." },
		];
		faux.setResponses([fauxAssistantMessage("ok"), summary("Shed and taxes.", { topics })]);
		await hub.runtime!.prompt(n.id, "shed and taxes");
		await settle();
		const [split] = hub.graph.lifecycleEvents({ nodeId: n.id });
		expect(hub.lifecycle.describe(split!)).toBe("misc split into garden-shed, tax-return");
		const kids = hub.graph.children(n.id);
		expect(kids.map((k) => [k.title, k.summary_l0, k.cwd])).toEqual([
			["Garden shed", "Building a garden shed.", n.cwd],
			["Tax return", "Tax return 2026.", n.cwd],
		]);
		expect(hub.nodeContext(kids[0]!)).toContain('split off from "Misc"');
		expect(hub.lifecycle.canSplit(hub.graph.requireNode(n.id))).toBe(false);

		hub.lifecycle.undo(split!.id);
		expect(hub.graph.children(n.id).map((k) => [k.status, k.merged_into])).toEqual([["archived", n.id], ["archived", n.id]]);
		// Not proposed again for the same session.
		expect(hub.lifecycle.canSplit(hub.graph.requireNode(n.id))).toBe(false);
		await hub.dispose();
	});

	it("compacts an oversized session into a fresh one with a brief; the old one stays readable and unchanged", async () => {
		const { l, faux, hub, settle, summary } = await setup({ compactTokens: 1 });
		const n = hub.createNode({ kind: "general", title: "Long" });
		faux.setResponses([fauxAssistantMessage("long answer"), summary("Long work."), fauxAssistantMessage("BRIEF: goal X, next step Y.")]);
		await hub.runtime!.prompt(n.id, "go");
		await settle();
		const [compact] = hub.graph.lifecycleEvents({ nodeId: n.id });
		expect(compact!.action).toBe("compact");
		const old = (JSON.parse(compact!.undo) as { sessionFile: string }).sessionFile;
		const oldContent = readFileSync(old, "utf8");
		let node = hub.graph.requireNode(n.id);
		expect([node.session_file, node.tokens, node.brief]).toEqual([null, 0, "BRIEF: goal X, next step Y."]);
		expect(hub.graph.sessionSources(n.id).map((s) => [s.path, s.adopted])).toEqual([[old, 0]]);
		const past = hub.sharedTools(node).find((t) => t.name === "past_sessions")!;
		expect(((await past.execute("1", {}, undefined, undefined, {} as never)).content[0] as { text: string }).text).toMatch(/\[pi\].*Long \(until/);

		// The next turn starts a fresh session that carries the brief.
		writeFileSync(join(l.hub, "lifecycle.json"), JSON.stringify({ compactTokens: 10_000_000 }));
		faux.setResponses([fauxAssistantMessage("fresh"), summary("Long work, continued.")]);
		await hub.runtime!.prompt(n.id, "continue");
		await settle();
		node = hub.graph.requireNode(n.id);
		expect(node.session_file).not.toBe(old);
		expect(hub.nodeContext(node)).toContain("BRIEF: goal X");
		expect(readFileSync(old, "utf8")).toBe(oldContent);

		// Undo: the old session is live again, the newer one becomes a past session.
		const fresh = node.session_file!;
		hub.lifecycle.undo(compact!.id);
		node = hub.graph.requireNode(n.id);
		expect([node.session_file, node.brief]).toEqual([old, null]);
		expect(hub.graph.sessionSources(n.id).map((s) => s.path)).toEqual([fresh]);
		await hub.dispose();
	});

	it("does nothing structural with auto off, and never touches the focused node", async () => {
		const { hub } = await setup({ auto: false });
		hub.createNode({ kind: "general", title: "Quiet" });
		expect(await hub.lifecycle.sweep(Date.now() + 200 * DAY)).toEqual([]);
		writeFileSync(join(process.env.PI_HUB_DIR!, "lifecycle.json"), "{}");
		const focused = hub.createNode({ kind: "general", title: "Focused" });
		hub.lifecycle.protect = () => [focused.id];
		const events = await hub.lifecycle.sweep(Date.now() + 20 * DAY);
		expect(events.some((e) => e.node_id === focused.id)).toBe(false);
		expect(events.length).toBe(1);
		await hub.dispose();
	});
});
