import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { GraphStore } from "../core/graph/store.ts";
import { diffView, parseTasks, renderTasks } from "../core/tasks/markdown.ts";
import { isDraft, parseTaskBody, taskBody } from "../core/tasks/standard.ts";
import { BdClient } from "../core/tasks/bd.ts";
import { TaskService } from "../core/tasks/service.ts";
import type { Task } from "../core/tasks/types.ts";
import { TaskViews } from "../core/tasks/views.ts";
import { tempLayout } from "./helpers.ts";

const hasBd = (() => {
	try {
		execFileSync("bd", ["version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
})();

function task(id: string, p: Partial<Task> = {}): Task {
	return { id, title: id, description: "", status: "open", blockedBy: [], related: [], labels: [], metadata: {}, superseded: false, updatedAt: "t0", ...p };
}

describe("Markdown task view (pure)", () => {
	const tasks = [
		task("hub-1", { title: "Release" }),
		task("hub-1.1", { title: "Docs", parent: "hub-1", due: "2026-12-20" }),
		task("hub-2", { title: "Ship", blockedBy: ["hub-1.1"] }),
		task("hub-3", { title: "Old", superseded: true }),
	];
	const { content, snapshot } = renderTasks("Alpha", tasks);
	const current = new Map(tasks.map((t) => [t.id, t]));

	it("renders the Obsidian Tasks Dataview format with nesting and mapped ids", () => {
		expect(content).toContain("- [ ] Release  [id:: hub-1]");
		expect(content).toContain("\t- [ ] Docs  [id:: hub-1_1]  [due:: 2026-12-20]");
		expect(content).toContain("- [ ] Ship  [id:: hub-2]  [dependsOn:: hub-1_1]");
		expect(content).not.toContain("Old");
		const parsed = parseTasks(content);
		expect(parsed.map((t) => [t.id, t.parent])).toEqual([
			["hub-1", undefined],
			["hub-1.1", "hub-1"],
			["hub-2", undefined],
		]);
	});

	it("turns unambiguous edits into changes and the rest into notices", () => {
		const edited = content
			.replace("- [ ] Docs", "- [x] Docs")
			.replace("Release  [id:: hub-1]", "Release v2  [id:: hub-1]")
			.replace("[dependsOn:: hub-1_1]", "[dependsOn:: hub-1_1,hub-1]")
			.replace(/^- \[ \] Ship.*$/m, (l) => `${l}\n\t- [ ] Announce  [due:: 2026-12-24]\n- [ ] Stray  [id:: hub-99]`);
		const { changes, notices } = diffView(parseTasks(edited), snapshot, current);
		expect(changes).toEqual([
			{ kind: "create", line: expect.any(Number), title: "Announce", parent: "hub-2", parentLine: undefined, due: "2026-12-24", dependsOn: [] },
			{ kind: "update", id: "hub-1", title: "Release v2" },
			{ kind: "link", id: "hub-2", dep: "hub-1" },
			{ kind: "done", id: "hub-1.1" },
		]);
		expect(notices).toEqual([expect.stringMatching(/unknown id hub-99/)]);
	});

	it("never applies deletions or moves, and lets Beads win on conflicts", () => {
		const deleted = content.replace(/^- \[ \] Ship.*\n/m, "");
		expect(diffView(parseTasks(deleted), snapshot, current).notices).toEqual([expect.stringMatching(/"Ship" \(hub-2\) was deleted/)]);

		const moved = content.replace("\t- [ ] Docs", "- [ ] Docs");
		const m = diffView(parseTasks(moved), snapshot, current);
		expect(m.changes).toEqual([]);
		expect(m.notices[0]).toMatch(/moved/);

		const changedInBeads = new Map(current);
		changedInBeads.set("hub-2", { ...current.get("hub-2")!, updatedAt: "t1" });
		const c = diffView(parseTasks(content.replace("- [ ] Ship", "- [x] Ship")), snapshot, changedInBeads);
		expect(c.changes).toEqual([]);
		expect(c.notices[0]).toMatch(/Beads wins/);
	});

	it("creates nested new lines under a new parent and checks children before parents", () => {
		const edited = `${content}- [ ] New epic\n\t- [ ] New child\n`.replace("- [ ] Release", "- [x] Release").replace("- [ ] Docs", "- [x] Docs");
		const { changes } = diffView(parseTasks(edited), snapshot, current);
		const kinds = changes.map((c) => (c.kind === "done" ? `done ${c.id}` : c.kind === "create" ? `create ${c.title}` : c.kind));
		expect(kinds).toEqual(["create New epic", "create New child", "done hub-1.1", "done hub-1"]);
		expect(changes[1]).toMatchObject({ parentLine: (changes[0] as { line: number }).line });
	});
});

describe("Markdown task view: the task text", () => {
	const spec = { goal: "Jobs run as pi sessions.", doneWhen: ["npm run check passes", "a lane resumes"], context: "See core/harness.\n\nTwo paragraphs." };
	const tasks = [
		task("hub-1", { title: "Pi harness", description: taskBody(spec) }),
		task("hub-1.1", { title: "Child", parent: "hub-1", description: "Old free text\n- [ ] with a box" }),
		task("hub-2", { title: "Closed", status: "closed", description: taskBody(spec) }),
	];
	const { content, snapshot } = renderTasks("Alpha", tasks);
	const current = new Map(tasks.map((t) => [t.id, t]));

	it("shows goal, checks and context indented under open tasks, never as checkboxes", () => {
		expect(content).toContain("- [ ] Pi harness  [id:: hub-1]\n\tGoal: Jobs run as pi sessions.\n\n\tDone when:\n\t- npm run check passes\n\t- a lane resumes\n\n\tContext:\n\tSee core/harness.\n\n\tTwo paragraphs.\n\t- [ ] Child");
		expect(content).toContain("\t- [ ] Child  [id:: hub-1_1]\n\t\tOld free text\n\t\t- with a box");
		expect(content).not.toMatch(/Closed.*\n\tGoal/);
		const parsed = parseTasks(content);
		expect(parsed.map((t) => t.title)).toEqual(["Pi harness", "Child", "Closed"]);
		expect(parseTaskBody(parsed[0]!.body)).toEqual(spec);
		expect(diffView(parsed, snapshot, current)).toEqual({ changes: [], notices: [] });
	});

	it("applies edited text, takes hand-written new tasks as drafts or complete, and keeps closed tasks closed", () => {
		const edited = content
			.replace("\t- a lane resumes", "\t- a lane resumes\n    - abort kills the job")
			.replace("- [x] Closed  [id:: hub-2]", "- [x] Closed  [id:: hub-2]\n\tGoal: changed")
			+ "- [ ] Write the docs\n\tGoal: Users find the task standard.\n\tDone when:\n\t- docs/architecture.md explains it\n- [ ] Just an idea\n";
		const { changes, notices } = diffView(parseTasks(edited), snapshot, current);
		const upd = changes.find((c) => c.kind === "update")!;
		expect(upd).toMatchObject({ id: "hub-1" });
		expect(parseTaskBody((upd as { description: string }).description)?.doneWhen).toEqual(["npm run check passes", "a lane resumes", "abort kills the job"]);
		const created = changes.filter((c) => c.kind === "create") as { title: string; description?: string }[];
		expect(created.map((c) => [c.title, isDraft(c.description)])).toEqual([["Write the docs", false], ["Just an idea", true]]);
		expect(notices).toEqual([expect.stringMatching(/"Closed": text under a closed task is not applied/)]);
	});
});

describe.skipIf(!hasBd)("TaskViews with bd", () => {
	let views: TaskViews;
	let svc: TaskService;
	let dirs: ReturnType<typeof tempLayout>;

	beforeAll(async () => {
		dirs = tempLayout();
		const graph = new GraphStore(":memory:");
		graph.createNode({ kind: "tasks", title: "Alpha", slug: "alpha" });
		svc = new TaskService(new BdClient({ beadsDir: join(dirs.root, "beads", ".beads"), env: { HOME: dirs.root } }));
		views = new TaskViews(graph, async () => svc);
	}, 60_000);

	it("applies checkbox and new lines, rejects deletions and cycles with a notice block", async () => {
		const a = await svc.add({ owner: "alpha", title: "Design" });
		const b = await svc.add({ owner: "alpha", title: "Build", blockedBy: [a.id] });
		await views.regenerate("alpha");
		const path = views.pathFor("alpha");
		expect(path).toBe(join(dirs.hub, "views", "alpha.md"));
		const content = readFileSync(path, "utf8");
		await views.sync("alpha"); // own write: no-op
		expect(readFileSync(path, "utf8")).toBe(content);

		const edited = content.replace("- [ ] Design", "- [x] Design").replace(/^- \[ \] Build.*$/m, (l) => `${l}\n- [ ] Test it`);
		writeFileSync(path, edited);
		const seen: string[][] = [];
		views.onNotice = (_s, notices, applied) => seen.push([...applied, ...notices]);
		await views.sync("alpha");
		expect((await svc.show(a.id)).status).toBe("closed");
		expect((await svc.list({ owner: "alpha" })).map((t) => t.title)).toContain("Test it");
		expect(seen[0]).toEqual(['new task "Test it"', "checked"]);

		// Delete a line and close a cycle: neither is applied, both show up at the top.
		const now = readFileSync(path, "utf8");
		const aMd = a.id.replace(/\./g, "_");
		const bMd = b.id.replace(/\./g, "_");
		const bad = now
			.replace(/^- \[ \] Test it.*\n/m, "")
			.replace(`[id:: ${aMd}]`, `[id:: ${aMd}]  [dependsOn:: ${bMd}]`);
		writeFileSync(path, bad);
		await views.sync("alpha");
		const restored = readFileSync(path, "utf8");
		expect(restored).toContain("[!warning] Not applied");
		expect(restored).toMatch(/"Test it" .* was deleted/);
		expect(restored).toMatch(/rejected \(no-cycle\)/);
		expect(restored).toMatch(/- \[ \] Test it/);
		expect((await svc.show(a.id)).blockedBy).toEqual([]);
		// Notices survive regenerations and disappear with the next user edit.
		await views.regenerate("alpha");
		expect(readFileSync(path, "utf8")).toContain("Not applied");
		writeFileSync(path, readFileSync(path, "utf8").replace("- [ ] Build", "- [ ] Build it"));
		await views.sync("alpha");
		expect(readFileSync(path, "utf8")).not.toContain("Not applied");
		expect((await svc.show(b.id)).title).toBe("Build it");
	}, 120_000);

	it("writes edited task text and hand-written tasks back to Beads", async () => {
		const t = await svc.add({ owner: "beta", title: "Harness", description: taskBody({ goal: "G1", doneWhen: ["c1"] }) });
		await views.regenerate("beta");
		const path = views.pathFor("beta");
		const content = readFileSync(path, "utf8");
		expect(content).toContain("\tGoal: G1\n\n\tDone when:\n\t- c1");
		writeFileSync(path, content.replace("\t- c1", "\t- c1\n\t- c2") + "- [ ] Idea from me\n\tsome notes\n");
		await views.sync("beta");
		expect(parseTaskBody((await svc.show(t.id)).description)?.doneWhen).toEqual(["c1", "c2"]);
		const idea = (await svc.list({ owner: "beta" })).find((x) => x.title === "Idea from me")!;
		expect(idea.description).toBe("some notes");
		expect(isDraft(idea.description)).toBe(true);
		expect(readFileSync(path, "utf8")).toContain("- [ ] Idea from me");
	}, 120_000);
});
