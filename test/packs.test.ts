import { cpSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { discoverPacks, loadPack, PACKAGE_RULES_DIR } from "../core/rules/packs.ts";

describe("rule packs", () => {
	it("discovers the bundled packs", () => {
		const packs = discoverPacks([PACKAGE_RULES_DIR]).map((p) => `${p.name}@${p.version}`);
		expect(packs).toEqual(["core@1.0.0", "iso13849-plr@0.1.0"]);
	});

	it("loads bundled packs because their tests pass", async () => {
		for (const p of discoverPacks([PACKAGE_RULES_DIR])) {
			const pack = await loadPack(p.dir);
			expect(pack.tests.filter((t) => !t.ok)).toEqual([]);
			expect(pack.loaded).toBe(true);
		}
	});

	it("does not load a pack whose tests fail", async () => {
		const root = mkdtempSync(join(tmpdir(), "packs-"));
		const dir = join(root, "iso13849-plr", "0.1.1");
		cpSync(join(PACKAGE_RULES_DIR, "iso13849-plr", "0.1.0"), dir, { recursive: true });
		// Break the risk graph: S2 F2 P1 now yields PL c instead of d.
		writeFileSync(join(dir, "rules", "broken.lp"), `rule_meta("plr.broken", "test").\nplr(N, c) :- prop(N, "pl.s", "s2"), prop(N, "pl.f", "f2"), prop(N, "pl.p", "p1").\n`);
		const pack = await loadPack(dir);
		expect(pack.loaded).toBe(false);
		expect(pack.tests.find((t) => t.name === "f-known")?.problems.join(" ")).toMatch(/unique-plr|plr-evidence-c/);
	});

	it("rejects rule files without rule ids", async () => {
		const root = mkdtempSync(join(tmpdir(), "packs-"));
		const dir = join(root, "x", "1.0.0");
		cpSync(join(PACKAGE_RULES_DIR, "core", "1.0.0"), dir, { recursive: true });
		writeFileSync(join(dir, "rules", "anon.lp"), "foo.\n");
		const pack = await loadPack(dir);
		expect(pack.loaded).toBe(false);
		expect(pack.error).toMatch(/rule_meta/);
	});
});
