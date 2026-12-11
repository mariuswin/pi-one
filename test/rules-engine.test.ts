import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { GraphStore } from "../core/graph/store.ts";
import { formatPlan, RuleEngine } from "../core/rules/engine.ts";
import { PACKAGE_RULES_DIR } from "../core/rules/packs.ts";
import { BdClient } from "../core/tasks/bd.ts";
import { TaskService } from "../core/tasks/service.ts";

const hasBd = (() => {
	try {
		execFileSync("bd", ["version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
})();

describe.skipIf(!hasBd)("rule engine end to end (ISO 13849 PLr example)", () => {
	let graph: GraphStore;
	let svc: TaskService;
	let engine: RuleEngine;
	const unblocked: string[] = [];

	beforeAll(() => {
		const dir = mkdtempSync(join(tmpdir(), "rules-"));
		process.env.PI_HUB_DIR = join(dir, "hub");
		graph = new GraphStore(":memory:");
		svc = new TaskService(new BdClient({ beadsDir: join(dir, ".beads"), env: { HOME: dir } }), { onUnblocked: (e) => unblocked.push(e.task.id) });
		engine = new RuleEngine(graph, async () => svc, [PACKAGE_RULES_DIR]);
	});

	it("derives a clarification and conditional evidence, then supersedes the unneeded one", async () => {
		const machine = graph.createNode({ kind: "area", title: "Press line" });
		const guard = graph.createNode({ kind: "general", title: "Light curtain", parentId: machine.id });
		graph.pinRules(machine.id, "iso13849-plr", "0.1.0");
		graph.addItem({ nodeId: machine.id, kind: "property", key: "pl.s", value: "S2" }); // inherited
		graph.addItem({ nodeId: guard.id, kind: "property", key: "pl.p", value: "p1" });
		graph.addItem({ nodeId: guard.id, kind: "property", key: "pl.f", value: null }); // unknown

		const r1 = await engine.run(guard.slug);
		expect(r1.status).toBe("ok");
		expect(r1.packs.map((p) => `${p.pack}@${p.version}`)).toEqual(["core@1.0.0", "iso13849-plr@0.1.0"]);
		const kinds = Object.fromEntries(r1.derived.map((d) => [d.key, d.kind]));
		expect(kinds).toEqual({
			"plr-risk-assessment": "required",
			"clarify:pl.f": "clarification",
			"plr-evidence-c": "conditional",
			"plr-evidence-d": "conditional",
		});
		expect(r1.derived.find((d) => d.key === "plr-evidence-c")?.condition).toBe("pl.f = f1");
		expect(r1.diff.created).toHaveLength(4);

		const tasks = await svc.list({ owner: guard.slug });
		const byKey = Object.fromEntries(tasks.map((t) => [t.metadata.rule_key as string, t]));
		const clarify = byKey["clarify:pl.f"]!;
		expect(byKey["plr-evidence-c"]!.blockedBy).toEqual([clarify.id]);
		expect((await svc.ready(guard.slug)).map((t) => t.id)).not.toContain(byKey["plr-evidence-c"]!.id);

		// Idempotent: a second run changes nothing.
		const r2 = await engine.run(guard.slug);
		expect(r2.diff).toEqual({ created: [], superseded: [], promoted: [], resolved: [] });

		// Set F: exactly one evidence task remains, the other one is superseded.
		graph.addItem({ nodeId: guard.id, kind: "property", key: "pl.f", value: "F2" });
		unblocked.length = 0;
		const r3 = await engine.run(guard.slug);
		expect(unblocked).toEqual([byKey["plr-evidence-d"]!.id]);
		expect(r3.diff.superseded).toEqual([byKey["plr-evidence-c"]!.id]);
		expect(r3.diff.promoted).toEqual([byKey["plr-evidence-d"]!.id]);
		expect(r3.diff.resolved).toEqual([clarify.id]);
		const open = await svc.list({ owner: guard.slug });
		expect(open.map((t) => t.metadata.rule_key).sort()).toEqual(["plr-evidence-d", "plr-risk-assessment"]);
		expect((await svc.ready(guard.slug)).map((t) => t.metadata.rule_key)).toContain("plr-evidence-d");

		const why = (await engine.why(byKey["plr-evidence-c"]!.id)).join("\n");
		expect(why).toMatch(/Rule: plr\.evidence — ISO 13849-1:2023/);
		expect(why).toMatch(/Pack: iso13849-plr@0\.1\.0/);
		expect(why).toMatch(/applies if pl\.f = f1/);
		expect(why).toMatch(/Facts at derivation: pl\.s=s2, pl\.p=p1, pl\.f=\?/);
		expect(why).toMatch(/Superseded/);
	}, 120_000);

	it("reports conflicting decisions", async () => {
		const n = graph.createNode({ kind: "general", title: "Stack" });
		graph.addItem({ nodeId: n.id, kind: "decision", key: "db", value: "postgres" });
		graph.addItem({ nodeId: n.id, kind: "decision", key: "db", value: "sqlite" });
		const r = await engine.run(n.slug);
		expect(r.conflicts.map((c) => [c.key, c.ruleId])).toEqual([["db", "core.decision-conflict"]]);
	}, 60_000);

	it("plans a week and minimizes missed deadlines", async () => {
		const n = graph.createNode({ kind: "tasks", title: "Planning" });
		const today = new Date(2026, 11, 14); // a Monday
		await svc.add({ owner: n.slug, title: "Urgent", estimateMinutes: 240, due: "2026-12-14" });
		await svc.add({ owner: n.slug, title: "Later", estimateMinutes: 240, due: "2026-12-18" });
		await svc.add({ owner: n.slug, title: "Big", estimateMinutes: 600 });
		await svc.add({ owner: n.slug, title: "No estimate" });
		const plan = await engine.planWeek({ capacityHours: 20, owner: n.slug, today });
		expect(plan.minutesPerWorkday).toBe(240);
		const where = Object.fromEntries(plan.days.flatMap((d) => d.tasks.map((x) => [x.task.title, d.date])));
		expect(where.Urgent).toBe("2026-12-14");
		expect(where.Later! <= "2026-12-18").toBe(true);
		expect(plan.missedDeadlines).toBe(0);
		expect(plan.unscheduled.map((x) => x.task.title)).toEqual(["Big"]);
		expect(plan.withoutEstimate.map((t) => t.title)).toEqual(["No estimate"]);
		expect(formatPlan(plan).join("\n")).toMatch(/Mon 2026-12-14/);
	}, 60_000);
});
