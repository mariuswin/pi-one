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
	const summary = (l0: string) => fauxAssistantMessage(JSON.stringify({ l0, l1: `${l0} in detail.` }));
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
