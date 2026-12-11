import { describe, expect, it } from "vitest";
import { solve } from "../core/rules/solver.ts";
import { atomsOf, parseAtom, q } from "../core/rules/terms.ts";

describe("terms", () => {
	it("parses and quotes clingo atoms", () => {
		expect(parseAtom(`need_task("n","k","A \\"B\\"",r1)`)).toEqual({ name: "need_task", args: ["n", "k", 'A "B"', "r1"] });
		expect(parseAtom("at(t(1),-2)")).toEqual({ name: "at", args: [{ name: "t", args: [1] }, -2] });
		expect(parseAtom("flag")).toEqual({ name: "flag", args: [] });
		expect(q('a"b\\')).toBe('"a\\"b\\\\"');
		expect(atomsOf(["p(1)", "pp(2)", "p(1,2)"], "p", 1)).toEqual([[1]]);
	});
});

describe("solver", () => {
	const choice = "{a;b}. c :- a. c :- b. :- not c.";

	it("computes cautious and brave consequences", async () => {
		expect((await solve(choice, { mode: "cautious" })).atoms.sort()).toEqual(["c"]);
		expect((await solve(choice, { mode: "brave" })).atoms.sort()).toEqual(["a", "b", "c"]);
	});

	it("enumerates and optimizes", async () => {
		const e = await solve(choice, { mode: "enumerate" });
		expect(e.models).toHaveLength(3);
		const o = await solve(`${choice} #minimize { 1,a : a; 2,b : b }.`, { mode: "optimal" });
		expect(o.status).toBe("optimum");
		expect(o.atoms.sort()).toEqual(["a", "c"]);
		expect(o.costs).toEqual([1]);
	});

	it("reports unsat and syntax errors", async () => {
		expect((await solve("a. :- a.", { mode: "brave" })).status).toBe("unsat");
		const err = await solve("a :- b(.", { mode: "brave" });
		expect(err.status).toBe("error");
		expect(err.error).toMatch(/syntax error/);
	});

	it("stops hard problems with a timeout and keeps working afterwards", async () => {
		const hard = "p(1..13). h(1..12). 1{in(P,H):h(H)}1 :- p(P). :- in(P1,H), in(P2,H), P1<P2.";
		const r = await solve(hard, { mode: "brave", timeoutMs: 400 });
		expect(r.status).toBe("timeout");
		expect((await solve("x.", { mode: "brave" })).atoms).toEqual(["x"]);
		const ac = new AbortController();
		const p = solve(hard, { mode: "brave", signal: ac.signal, timeoutMs: 10_000 });
		setTimeout(() => ac.abort(), 200);
		expect((await p).status).toBe("aborted");
		expect((await solve(hard, { mode: "brave", solveLimit: 5000 })).status).toBe("unknown");
	});
});
