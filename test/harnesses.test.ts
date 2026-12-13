import { describe, expect, it } from "vitest";
import { loadHarnesses } from "../core/harness/registry.ts";

describe("harnesses", () => {
	it("is Claude Code", () => {
		expect(loadHarnesses().list.map((h) => h.id)).toEqual(["claude"]);
	});
});
