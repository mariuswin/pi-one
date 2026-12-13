import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main, type OwnerLabels } from "../bin/pi-one-admin.ts";
import { GraphStore } from "../core/graph/store.ts";
import { checkTaskSpec, isDraft, parseTaskBody, taskBody } from "../core/tasks/standard.ts";
import type { NewTask, Task } from "../core/tasks/types.ts";
import { tempLayout } from "./helpers.ts";

describe("task standard", () => {
	it("writes goal, done-when checks and context, and reads them back", () => {
		const spec = { goal: "Delegated jobs run as pi sessions.", doneWhen: ["npm run check passes", " a job resumes its lane "], context: "See core/harness." };
		const body = taskBody(spec);
		expect(body).toBe("Goal: Delegated jobs run as pi sessions.\n\nDone when:\n- npm run check passes\n- a job resumes its lane\n\nContext:\nSee core/harness.");
		expect(parseTaskBody(body)).toEqual({ ...spec, doneWhen: ["npm run check passes", "a job resumes its lane"] });
		expect(parseTaskBody(taskBody({ goal: "G", doneWhen: ["x"] }))).toEqual({ goal: "G", doneWhen: ["x"], context: undefined });
		expect(parseTaskBody("free text from before the standard")).toBeUndefined();
		// The first version stored checks as "- [ ]"; hand-written text may skip the blank lines.
		expect(parseTaskBody("Goal: G\n\nDone when:\n- [ ] a\n- [x] b")?.doneWhen).toEqual(["a", "b"]);
		expect(parseTaskBody("Goal: G\nDone when:\n- a\nContext: see x")).toEqual({ goal: "G", doneWhen: ["a"], context: "see x" });
		expect(isDraft("Goal: G\nDone when:\n")).toBe(true);
		expect(isDraft("")).toBe(true);
	});

	it("rejects tasks without a goal, without checks, or with a novel as title", () => {
		expect(() => checkTaskSpec("Do it", { goal: "", doneWhen: ["x"] })).toThrow(/goal/);
		expect(() => checkTaskSpec("Do it", { goal: "G", doneWhen: [" "] })).toThrow(/done_when/);
		expect(() => checkTaskSpec("x".repeat(81), { goal: "G", doneWhen: ["x"] })).toThrow(/under 80/);
		expect(() => checkTaskSpec("Do it", { goal: "G", doneWhen: ["x"] })).not.toThrow();
	});

	it("pi-one-admin task-add creates a standard task for a node", async () => {
		const l = tempLayout();
		const dbPath = join(l.hub, "graph.sqlite");
		const g = new GraphStore(dbPath);
		g.createNode({ kind: "coding", title: "Proj", cwd: join(l.work, "proj") });
		g.close();
		const added: NewTask[] = [];
		const fake: OwnerLabels = {
			ownedCount: async () => 0,
			renameOwner: async () => 0,
			add: async (input) => {
				added.push(input);
				return { id: "hub-1", title: input.title, owner: input.owner, due: input.due } as Task;
			},
		};
		const run = async (...argv: string[]) => {
			const out: string[] = [];
			const code = await main(argv, { out: (s) => out.push(s), err: (s) => out.push(s) }, dbPath, () => fake);
			return { code, text: out.join("\n") };
		};
		const ok = await run("task-add", "proj", "--title", "Ship it", "--goal", "It ships.", "--done", "tag v1 exists", "--done", "CI green", "--due", "2027-01-10");
		expect(ok.code).toBe(0);
		expect(ok.text).toContain("Created hub-1 Ship it (@proj, due 2027-01-10)");
		expect(added[0]).toMatchObject({ owner: "proj", title: "Ship it", due: "2027-01-10" });
		expect(parseTaskBody(added[0]!.description)?.doneWhen).toEqual(["tag v1 exists", "CI green"]);
		const bad = await run("task-add", "proj", "--title", "Ship it", "--goal", "It ships.");
		expect(bad.code).toBe(2);
		expect(bad.text).toMatch(/done_when/);
		expect(added).toHaveLength(1);
	});
});
