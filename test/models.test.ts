import { chmodSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { pruneBackups, writeJsonWithBackup } from "../core/runtime/json-file.ts";
import { resolveModelClassFresh } from "../core/runtime/models.ts";
import { tempLayout } from "./helpers.ts";

describe("atomic JSON writes with backup", () => {
	it("keeps the old file on failure, leaves no temp file, keeps the mode and prunes backups", () => {
		const l = tempLayout();
		const p = join(l.hub, "x.json");
		writeFileSync(p, '{"a":1}\n');
		chmodSync(p, 0o640);
		const big = { n: BigInt(1) };
		expect(() => writeJsonWithBackup(p, big)).toThrow();
		expect(readFileSync(p, "utf8")).toBe('{"a":1}\n');
		expect(readdirSync(l.hub).filter((f) => f.endsWith(".tmp"))).toEqual([]);
		const backup = writeJsonWithBackup(p, { a: 2 })!;
		expect(JSON.parse(readFileSync(p, "utf8"))).toEqual({ a: 2 });
		expect(readFileSync(backup, "utf8")).toContain('"a":1');
		expect(backup).toMatch(/x\.json\.before-gui-\d{8}-\d{6}/);
		expect(statSync(p).mode & 0o777).toBe(0o640);
		expect(statSync(backup).mode & 0o777).toBe(0o640);
		for (let i = 0; i < 4; i++) writeJsonWithBackup(p, { a: 3 + i });
		pruneBackups(p, 2);
		expect(readdirSync(l.hub).filter((f) => f.startsWith("x.json.before-gui-"))).toHaveLength(2);
		// a new file gets 0600 and no backup
		const fresh = join(l.hub, "new.json");
		expect(writeJsonWithBackup(fresh, {})).toBeUndefined();
		expect(statSync(fresh).mode & 0o777).toBe(0o600);
	});
});

describe("model class resolution after a catalog change", () => {
	it("reloads pi's catalog once per change when a class names an unknown model", async () => {
		const l = tempLayout();
		const cat = join(l.agent, "models.json");
		writeFileSync(cat, "{}");
		writeFileSync(join(l.hub, "models.json"), JSON.stringify({ cheap: { provider: "new", model: "m" } }));
		const known = new Set<string>();
		const refresh = vi.fn(async () => void known.add("new/m"));
		const lookup = { getModel: (p: string, id: string) => (known.has(`${p}/${id}`) ? { id } : undefined), refresh };
		const r = await resolveModelClassFresh("cheap", lookup, undefined, undefined, cat);
		expect(r.model).toEqual({ id: "m" });
		expect(refresh).toHaveBeenCalledTimes(1);
		// still missing (another model) and the catalog unchanged: no second reload
		writeFileSync(join(l.hub, "models.json"), JSON.stringify({ cheap: { provider: "new", model: "other" } }));
		const r2 = await resolveModelClassFresh("cheap", lookup, undefined, undefined, cat);
		expect(r2.missing).toBe(true);
		expect(refresh).toHaveBeenCalledTimes(1);
	});
});
