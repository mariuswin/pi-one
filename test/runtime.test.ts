import { describe, expect, it } from "vitest";
import { loadKinds, matchesPattern, parseFrontmatter } from "../core/runtime/kinds.ts";
import { resolveModelClass } from "../core/runtime/models.ts";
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

describe("summaries", () => {
	it("parses summary JSON and renders transcripts", async () => {
		const { parseSummary, transcriptText } = await import("../core/runtime/summaries.ts");
		expect(parseSummary('noise {"l0": "A.", "l1": "B."} tail')).toEqual({ l0: "A.", l1: "B." });
		expect(parseSummary("no json")).toBeUndefined();
		const t = transcriptText([{ role: "user", content: "hi", timestamp: 0 }] as never, 100);
		expect(t).toBe("USER: hi");
	});
});
