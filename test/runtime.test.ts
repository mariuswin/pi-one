import { readFileSync } from "node:fs";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { GraphStore } from "../core/graph/store.ts";
import { loadKinds, matchesPattern, parseFrontmatter } from "../core/runtime/kinds.ts";
import { resolveModelClass } from "../core/runtime/models.ts";
import { NODE_MARKER, type NodeEvent, NodeRuntime } from "../core/runtime/runtime.ts";
import { fauxRuntime, tempLayout, writeModels } from "./helpers.ts";

describe("kinds", () => {
	it("parses frontmatter and loads the bundled kinds", () => {
		const { data, body } = parseFrontmatter("---\na: b\nlist: [x, y*]\n---\nBody");
		expect(data).toEqual({ a: "b", list: ["x", "y*"] });
		expect(body).toBe("Body");
		const kinds = loadKinds();
		for (const k of ["coding", "tasks", "notes", "area", "general"]) expect(kinds.has(k)).toBe(true);
		expect(kinds.get("coding")?.modelClass).toBe("strong");
		expect(matchesPattern("task_add", ["read", "task_*"])).toBe(true);
		expect(matchesPattern("bash", ["read", "task_*"])).toBe(false);
	});
});

describe("model classes", () => {
	it("resolves classes and falls back to the current model", async () => {
		const l = tempLayout();
		const { modelRuntime } = await fauxRuntime(l.agent);
		const fb = modelRuntime.getModel("faux", "other-1");
		expect(resolveModelClass("strong", modelRuntime, fb).model?.id).toBe("other-1");
		writeModels(l.hub, { strong: { provider: "faux", model: "strong-1", thinking: "high" }, cheap: { provider: "faux", model: "nope" } });
		const s = resolveModelClass("strong", modelRuntime, fb);
		expect([s.model?.id, s.thinking]).toEqual(["strong-1", "high"]);
		const c = resolveModelClass("cheap", modelRuntime, fb);
		expect(c.model?.id).toBe("other-1");
		expect(c.fallback).toMatch(/not found/);
	});
});

async function setup() {
	const l = tempLayout();
	const { faux, modelRuntime } = await fauxRuntime(l.agent);
	const graph = new GraphStore(":memory:");
	const runtime = new NodeRuntime({
		graph,
		agentDir: l.agent,
		sessionDir: l.sessions,
		modelRuntime: async () => modelRuntime,
		fallbackModel: () => modelRuntime.getModel("faux", "other-1"),
		sharedTools: () => [],
		isHubExtension: () => false,
	});
	return { l, faux, graph, runtime, modelRuntime };
}

describe("NodeRuntime", () => {
	it("creates a session, streams, persists and reopens", async () => {
		const { l, faux, graph, runtime, modelRuntime } = await setup();
		writeModels(l.hub, { strong: { provider: "faux", model: "strong-1" } });
		const node = graph.createNode({ kind: "coding", title: "Repo", cwd: l.work, modelClass: "strong" });
		faux.setResponses([fauxAssistantMessage("first answer")]);
		const events: NodeEvent["type"][] = [];
		const r = await runtime.prompt(node.id, "hello", (e) => events.push(e.type));
		expect(r.text).toBe("first answer");
		expect(r.aborted).toBe(false);
		expect(events[0]).toBe("turn_start");
		expect(events).toContain("text_delta");
		expect(events.at(-1)).toBe("turn_end");
		expect(runtime.modelOf(node.id)).toBe("faux/strong-1");

		const stored = graph.requireNode(node.id);
		expect(stored.session_file).toBeTruthy();
		expect(stored.tokens).toBeGreaterThan(0);
		expect(stored.last_active).toBeTruthy();
		const content = readFileSync(stored.session_file!, "utf8");
		expect(content).toContain(NODE_MARKER);
		expect(content).toContain("[hub] Repo");

		// Switching the class to another provider applies on the next turn of the open node.
		const other = fauxProvider({ provider: "faux-b", models: [{ id: "b-1" }] });
		modelRuntime.registerNativeProvider(other.provider);
		await modelRuntime.setRuntimeApiKey("faux-b", "test");
		writeModels(l.hub, { strong: { provider: "faux-b", model: "b-1" } });
		other.setResponses([fauxAssistantMessage("from b")]);
		expect((await runtime.prompt(node.id, "switch")).text).toBe("from b");
		expect(runtime.modelOf(node.id)).toBe("faux-b/b-1");
		writeModels(l.hub, { strong: { provider: "faux", model: "strong-1" } });

		runtime.dispose(node.id);
		expect(runtime.isOpen(node.id)).toBe(false);
		faux.setResponses([fauxAssistantMessage("second answer")]);
		const r2 = await runtime.prompt(node.id, "again");
		expect(r2.text).toBe("second answer");
		const session = await runtime.openNode(node.id);
		expect(session.messages.filter((m) => m.role === "user")).toHaveLength(3);
		await runtime.disposeAll();
	});

	it("allows only one node turn at a time and supports abort", async () => {
		const { faux, graph, runtime, l } = await setup();
		const a = graph.createNode({ kind: "general", title: "A", cwd: l.work });
		const b = graph.createNode({ kind: "general", title: "B", cwd: l.work });
		faux.setResponses([
			async (_c, opts) => {
				await new Promise((r) => setTimeout(r, 400));
				return opts?.signal?.aborted ? fauxAssistantMessage("", { stopReason: "aborted" }) : fauxAssistantMessage("slow");
			},
		]);
		const p = runtime.prompt(a.id, "slow please");
		await expect(runtime.prompt(b.id, "me too")).rejects.toThrow(/still working/);
		await new Promise((r) => setTimeout(r, 100));
		await runtime.abort();
		const r = await p;
		expect(r.aborted).toBe(true);
		expect(runtime.busy).toBe(false);
		await runtime.disposeAll();
	});

	it("runs tools in the node's cwd and applies the kind tool allowlist", async () => {
		const { faux, graph, runtime, l } = await setup();
		const n = graph.createNode({ kind: "tasks", title: "Plan", cwd: l.work });
		const session = await runtime.openNode(n.id);
		expect(session.getActiveToolNames()).toContain("read");
		expect(session.getActiveToolNames()).not.toContain("bash");

		const c = graph.createNode({ kind: "coding", title: "Code", cwd: l.work });
		faux.setResponses([fauxAssistantMessage(fauxToolCall("bash", { command: "pwd" })), fauxAssistantMessage("done")]);
		const ends: { name: string; isError: boolean }[] = [];
		const r = await runtime.prompt(c.id, "run pwd", (e) => {
			if (e.type === "tool_end") ends.push({ name: e.name, isError: e.isError });
		});
		expect(r.toolCalls).toBe(1);
		expect(ends).toEqual([{ name: "bash", isError: false }]);
		const s = await runtime.openNode(c.id);
		const toolResult = s.messages.find((m) => m.role === "toolResult") as { content: { text?: string }[] } | undefined;
		expect(toolResult?.content.map((x) => x.text).join("")).toContain(l.work);
		await runtime.disposeAll();
	});

	it("refuses to prompt archived nodes", async () => {
		const { graph, runtime, l } = await setup();
		const n = graph.createNode({ kind: "general", title: "Old", cwd: l.work });
		graph.archive(n.id);
		await expect(runtime.prompt(n.id, "hi")).rejects.toThrow(/archived/);
		expect(runtime.busy).toBe(false);
	});
});

describe("NodeRuntime abort text", () => {
	it("does not repeat the previous answer after an aborted turn", async () => {
		const { faux, graph, runtime, l } = await setup();
		const n = graph.createNode({ kind: "general", title: "A", cwd: l.work });
		faux.setResponses([
			fauxAssistantMessage("first"),
			async (_c, opts) => {
				await new Promise((r) => setTimeout(r, 300));
				return opts?.signal?.aborted ? fauxAssistantMessage("", { stopReason: "aborted" }) : fauxAssistantMessage("late");
			},
		]);
		await runtime.prompt(n.id, "one");
		const p = runtime.prompt(n.id, "two");
		await new Promise((r) => setTimeout(r, 80));
		await runtime.abort();
		const r = await p;
		expect(r.aborted).toBe(true);
		expect(r.text).toBe("");
		await runtime.disposeAll();
	});
});

describe("summaries", () => {
	it("parses summary JSON and renders transcripts", async () => {
		const { parseSummary, transcriptText } = await import("../core/runtime/summaries.ts");
		expect(parseSummary('noise {"l0": "A.", "l1": "B."} tail')).toEqual({ l0: "A.", l1: "B." });
		expect(parseSummary("no json")).toBeUndefined();
		const t = transcriptText([{ role: "user", content: "hi", timestamp: 0 }] as never, 100);
		expect(t).toBe("USER: hi");
	});
});
