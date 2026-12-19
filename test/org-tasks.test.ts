import { describe, expect, it } from "vitest";
import { parseOrgTasks, readyTasks } from "../core/org-tasks.ts";

const A = `#+TITLE: Tasks of a
* TODO Parent group
:PROPERTIES:
:ID:       a-1
:END:
** TODO Child one
:PROPERTIES:
:ID:       a-1-1
:END:
** DONE Child two
CLOSED: [2026-12-01 Tue 10:00]
* NEXT [#A] Write it :draft:
DEADLINE: <2027-01-10 Sun>
* TODO Waits for b
:PROPERTIES:
:ID: a-3
:BLOCKED_BY: b-1
:END:
* Notes, not a task
** WAITING Someone else
* TODO Unknown blocker
:PROPERTIES:
:BLOCKED_BY: nowhere-1
:END:
`;
const B = `* DONE Done in b
:PROPERTIES:
:ID: b-1
:END:
* TODO Blocked by a's child
:PROPERTIES:
:ID: b-2
:BLOCKED_BY: a-1-1
:END:
`;

describe("org task files", () => {
	it("parses states, ids, blockers, deadlines, tags and parents", () => {
		const ts = parseOrgTasks(A, "a");
		expect(ts.map((t) => `${t.state} ${t.title}`)).toEqual(["TODO Parent group", "TODO Child one", "DONE Child two", "NEXT Write it", "TODO Waits for b", "WAITING Someone else", "TODO Unknown blocker"]);
		expect(ts[1]).toMatchObject({ id: "a-1-1", parent: 0, level: 2 });
		expect(ts[3]).toMatchObject({ deadline: "2027-01-10", tags: ["draft"] });
		expect(ts[4]!.blockedBy).toEqual(["b-1"]);
		expect(ts[5]!.parent).toBeUndefined();
	});

	it("ready: open, no open child, every known blocker closed (across files), deadlines first", () => {
		const all = [...parseOrgTasks(A, "a"), ...parseOrgTasks(B, "b")];
		const ready = readyTasks(all);
		expect(ready.map((t) => t.title)).toEqual(["Write it", "Child one", "Waits for b", "Unknown blocker"]);
		expect(ready[0]).toMatchObject({ owner: "a", due: "2027-01-10", draft: true });
		expect(readyTasks(all, "b")).toEqual([]);
	});
});
