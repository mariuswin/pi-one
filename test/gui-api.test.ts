import { describe, expect, it } from "vitest";
import { composerClass, modelButton, shortModel } from "../gui/src/model-label.ts";

describe("composer model name", () => {
	const entry = { provider: "redpill", model: "big-1", thinking: null };

	it("picks the class the composer runs on: private for the hub and private nodes", () => {
		expect(composerClass()).toBe("private");
		expect(composerClass({ private: true, modelClass: "strong" })).toBe("private");
		expect(composerClass({ private: false, modelClass: "cheap" })).toBe("cheap");
	});

	it("labels the button with the model, the hub with the model its session reports", () => {
		expect(modelButton("medium", entry, { node: { private: false, slug: "n" } }).label).toBe("redpill/big-1");
		expect(modelButton("private", entry, { node: { private: true, slug: "n" } }).label).toBe("🔒 redpill/big-1");
		expect(modelButton("private", entry, { hubModel: "local/small" }).label).toBe("local/small");
		expect(modelButton("private", entry).label).toBe("redpill/big-1");
		expect(modelButton("cheap", undefined, { node: { private: false, slug: "n" } }).label).toBe("not set");
		expect(shortModel(undefined)).toBe("not set");
	});

	it("says in the title which class it is", () => {
		const t = modelButton("strong", entry, { node: { private: false, slug: "plan" } }).title;
		expect(t).toContain("plan");
		expect(t).toContain("strong class");
	});
});
