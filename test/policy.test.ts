import { homedir } from "node:os";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { Hub } from "../core/hub.ts";
import { tooBroad } from "../core/policy/access.ts";
import { fauxRuntime, giveSession, tempLayout, writeModels } from "./helpers.ts";

describe("folders", () => {
	it("treats the home folder as too broad to be a project", () => {
		expect(tooBroad(homedir())).toBe(true);
	});
});

describe("private nodes", () => {
	it("are summarized on the private model class, and a private parent's summary stays out of normal children", async () => {
		const l = tempLayout();
		const { faux, modelRuntime } = await fauxRuntime(l.agent);
		writeModels(l.hub, { strong: { provider: "faux", model: "strong-1" }, cheap: { provider: "faux", model: "other-1" }, private: { provider: "faux", model: "cheap-1" } });
		const hub = new Hub({
			modelRuntime: async () => modelRuntime,
			fallbackModel: () => modelRuntime.getModel("faux", "other-1"),
			graphPath: ":memory:",
			agentDir: l.agent,
			sessionDir: l.sessions,
		});
		const area = hub.createNode({ kind: "area", title: "Life", private: true });
		const child = hub.createNode({ kind: "coding", title: "Tool", cwd: l.work, parentId: area.id });
		const open = hub.createNode({ kind: "coding", title: "Open", cwd: l.work });
		expect(hub.createNode({ kind: "notes", title: "Vault", cwd: l.work }).private).toBe(1);
		giveSession(hub, child.id, "hi", "ok");

		// Summary requests go to the model of the private class.
		let model = "";
		faux.setResponses([
			(_ctx, _o, _s, m) => {
				model = m.id;
				return fauxAssistantMessage('{"l0":"Private tool","l1":"…"}');
			},
		]);
		await hub.summarize(child.id);
		expect(hub.graph.requireNode(child.id).summary_l0).toBe("Private tool");
		expect(model).toBe("cheap-1");

		// A private parent's summary is not shown to a normal child.
		hub.graph.updateNode(area.id, { summaryL1: "secret plans" });
		const normalChild = hub.createNode({ kind: "general", title: "Kid", parentId: open.id });
		hub.graph.updateNode(open.id, { summaryL1: "public plans" });
		expect(hub.nodeContext(normalChild)).toContain("public plans");
		expect(hub.nodeContext(child)).toContain("secret plans");
		hub.graph.updateNode(area.id, { private: false });
		hub.graph.updateNode(open.id, { private: true, summaryL1: "now private" });
		expect(hub.nodeContext(normalChild)).toContain("now private"); // child inherits private, so it may see it
		await hub.dispose();
	});

	it("limits tools to the node and its children", async () => {
		const l = tempLayout();
		const { modelRuntime } = await fauxRuntime(l.agent);
		const hub = new Hub({ modelRuntime: async () => modelRuntime, fallbackModel: () => undefined, graphPath: ":memory:" });
		const a = hub.createNode({ kind: "general", title: "A" });
		hub.createNode({ kind: "general", title: "A1", parentId: a.id });
		hub.createNode({ kind: "notes", title: "Diary" });
		const remember = hub.sharedTools(a).find((t) => t.name === "remember")!;
		await expect(remember.execute("1", { kind: "fact", text: "x", node: "diary" }, undefined, undefined, {} as never)).rejects.toThrow(/node-scope/);
		await expect(remember.execute("2", { kind: "fact", text: "x", node: "a1" }, undefined, undefined, {} as never)).resolves.toBeTruthy();
		await hub.dispose();
	});
});
