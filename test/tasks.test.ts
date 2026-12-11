import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { BdClient, BdMissingError } from "../core/tasks/bd.ts";
import { checkDeadlines, localDate, TaskRuleError, TaskService, type UnblockedEvent } from "../core/tasks/service.ts";
import type { Task } from "../core/tasks/types.ts";

const hasBd = (() => {
	try {
		execFileSync("bd", ["version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
})();

function task(id: string, p: Partial<Task> = {}): Task {
	return { id, title: id, description: "", status: "open", blockedBy: [], related: [], labels: [], metadata: {}, superseded: false, ...p };
}

describe("pure task rules", () => {
	it("rejects a deadline before a blocker's deadline", () => {
		const snap = new Map([
			["a", task("a", { due: "2026-12-20" })],
			["b", task("b", { due: "2026-12-18", blockedBy: ["a"] })],
		]);
		expect(() => checkDeadlines(snap, ["b"])).toThrow(/deadline-after-blockers/);
		snap.set("b", task("b", { due: "2026-12-21", blockedBy: ["a"] }));
		expect(() => checkDeadlines(snap, ["b"])).not.toThrow();
	});

	it("converts UTC due dates back to local dates", () => {
		const d = new Date(2026, 11, 20); // local midnight, as bd stores it
		expect(localDate(d.toISOString())).toBe("2026-12-20");
		expect(localDate(null)).toBeUndefined();
	});

	it("reports a missing bd binary clearly", async () => {
		const bd = new BdClient({ beadsDir: join(mkdtempSync(join(tmpdir(), "nobd-")), ".beads"), bin: "/nonexistent/bd" });
		await expect(bd.json(["list"])).rejects.toBeInstanceOf(BdMissingError);
	});
});

describe.skipIf(!hasBd)("TaskService with bd", () => {
	let svc: TaskService;
	const unblocked: UnblockedEvent[] = [];
	const changed: string[][] = [];

	beforeAll(async () => {
		const dir = mkdtempSync(join(tmpdir(), "beads-"));
		svc = new TaskService(new BdClient({ beadsDir: join(dir, ".beads"), env: { HOME: dir } }), {
			onUnblocked: (e) => unblocked.push(e),
			onChanged: (owners) => changed.push(owners),
		});
	}, 60_000);

	async function rejected(p: Promise<unknown>): Promise<string> {
		try {
			await p;
		} catch (e) {
			if (e instanceof TaskRuleError) return e.rule;
			throw e;
		}
		throw new Error("expected rejection");
	}

	it("creates nested tasks with owners and deadlines", async () => {
		const epic = await svc.add({ owner: "alpha", title: "Release" });
		const child = await svc.add({ owner: "alpha", title: "Write docs", parent: epic.id, due: "2026-12-20", estimateMinutes: 90 });
		expect(child.parent).toBe(epic.id);
		expect(child.owner).toBe("alpha");
		expect(child.due).toBe("2026-12-20");
		expect(child.estimateMinutes).toBe(90);
		expect((await svc.list({ owner: "alpha" })).map((t) => t.title).sort()).toEqual(["Release", "Write docs"]);
		expect(await rejected(svc.done(epic.id))).toBe("children-first");
	}, 60_000);

	it("rejects cycles, unknown ids and deadline violations", async () => {
		const a = await svc.add({ owner: "alpha", title: "A", due: "2026-12-10" });
		const b = await svc.add({ owner: "alpha", title: "B", blockedBy: [a.id], due: "2026-12-12" });
		expect(await rejected(svc.link(b.id, a.id, "blocks"))).toBe("no-cycle");
		expect(await rejected(svc.link("hub-nope", a.id, "blocks"))).toBe("known-ids");
		expect(await rejected(svc.update(b.id, { due: "2026-12-01" }))).toBe("deadline-after-blockers");
		expect(await rejected(svc.add({ owner: "alpha", title: "C", blockedBy: [a.id], due: "2026-12-01" }))).toBe("deadline-after-blockers");
		expect(await rejected(svc.done(b.id))).toBe("blockers-first");
	}, 60_000);

	it("reports tasks of another node that became ready", async () => {
		const blocker = await svc.add({ owner: "alpha", title: "API ready" });
		const waiting = await svc.add({ owner: "beta", title: "Use API" });
		await svc.link(blocker.id, waiting.id, "blocks");
		expect((await svc.ready("beta")).map((t) => t.id)).not.toContain(waiting.id);
		unblocked.length = 0;
		await svc.done(blocker.id);
		expect(unblocked.map((u) => [u.task.id, u.task.owner, u.byTask, u.byNode])).toEqual([[waiting.id, "beta", blocker.id, "alpha"]]);
		expect((await svc.ready("beta")).map((t) => t.id)).toContain(waiting.id);
		expect(changed.at(-1)?.sort()).toEqual(["alpha", "beta"]);
	}, 60_000);

	it("supersedes without deleting", async () => {
		const t = await svc.add({ owner: "gamma", title: "Old evidence" });
		const s = await svc.supersede(t.id, "rule r1 no longer applies", { metadata: { rule_id: "r1" } });
		expect(s.superseded).toBe(true);
		expect(s.status).toBe("closed");
		expect(s.metadata.rule_id).toBe("r1");
		expect((await svc.list({ owner: "gamma" })).length).toBe(0);
		expect((await svc.list({ owner: "gamma", all: true })).length).toBe(1);
		expect(await rejected(svc.add({ owner: "gamma", title: "x", parent: t.id }))).toBe("known-ids");
	}, 60_000);
});
