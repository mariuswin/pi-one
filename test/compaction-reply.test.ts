import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { GraphStore } from "../core/graph/store.ts";
import { NodeRuntime } from "../core/runtime/runtime.ts";
import { fauxRuntime, tempLayout, writeModels } from "./helpers.ts";

describe("node reply across pi's auto-compaction", () => {
	it("returns the node's answer when pi compacts the session during the turn", async () => {
		const l = tempLayout();
		const { faux, modelRuntime } = await fauxRuntime(l.agent);
		writeModels(l.hub, { cheap: { provider: "faux", model: "cheap-1" } });
		const graph = new GraphStore(":memory:");
		const runtime = new NodeRuntime({
			graph,
			agentDir: l.agent,
			sessionDir: l.sessions,
			modelRuntime: async () => modelRuntime,
			fallbackModel: () => modelRuntime.getModel("faux", "cheap-1"),
			sharedTools: () => [],
			isHubExtension: () => false,
		});
		const n = graph.createNode({ kind: "general", title: "Big", cwd: l.work, modelClass: "cheap" });
		const big = (i: number) => `${i} ${"lorem ipsum dolor sit amet ".repeat(2500)}`;
		faux.setResponses([1, 2, 3, 4, 5].map((i) => fauxAssistantMessage(big(i))));
		for (const i of [1, 2, 3, 4, 5]) await runtime.prompt(n.id, `question ${i} ${"x ".repeat(2000)}`);
		const session = await runtime.openNode(n.id);
		const before = session.messages.length;
		// The node's answer, then the summaries of the compaction pi runs because the context is over its limit.
		faux.setResponses([fauxAssistantMessage("the real answer"), fauxAssistantMessage("## Goal\nsummary"), fauxAssistantMessage("## Goal\nsummary")]);
		const r = await runtime.prompt(n.id, "final question");
		// pi compacted the session during the turn: its message list is shorter than before.
		expect(session.messages.length).toBeLessThan(before);
		expect(r.text).toBe("the real answer");
		expect(r.error).toBeUndefined();
		await runtime.disposeAll();
	});
});
