import { describe, expect, it } from "vitest";
import { GraphStore } from "../core/graph/store.ts";
import { buildHubMap, NODE_REPLY_TYPE, renderTree, trimHubContext } from "../core/hub-context.ts";
import { parseArgs, tokenize } from "../extension/args.ts";

describe("args", () => {
	it("tokenizes quotes and parses flags", () => {
		expect(tokenize(`My "big project" --cwd '/a b'`)).toEqual(["My", "big project", "--cwd", "/a b"]);
		const p = parseArgs("Web shop redesign --kind coding --parent work --cwd=/tmp/x --force", ["force"]);
		expect(p.positional.join(" ")).toBe("Web shop redesign");
		expect(p.flags).toEqual({ kind: "coding", parent: "work", cwd: "/tmp/x", force: true });
	});
});

describe("hub map", () => {
	it("renders the tree with L0, focus, ready tasks and vaults", () => {
		const g = new GraphStore(":memory:");
		const work = g.createNode({ kind: "area", title: "Work" });
		const app = g.createNode({ kind: "coding", title: "App", parentId: work.id });
		g.updateNode(app.id, { summaryL0: "Refactoring auth." });
		const old = g.createNode({ kind: "general", title: "Old" });
		g.archive(old.id);
		expect(renderTree(g, { focusId: app.id })).toEqual(["- work [area]: Work", "  ▶ app [coding]: App — Refactoring auth."]);
		const map = buildHubMap({ graph: g, focus: app, ready: [{ id: "hub-1", title: "Ship", owner: "app" }], vaults: [] });
		expect(map).toContain("app (coding)");
		expect(map).toContain("- hub-1 Ship @app");
		expect(map).not.toContain("Old");
	});
});

describe("trimHubContext", () => {
	const u = (t: string) => ({ role: "user", content: t });
	const a = (t: string) => ({ role: "assistant", content: t });
	const r = (t: string) => ({ role: "custom", customType: NODE_REPLY_TYPE, content: t });

	it("keeps only the last N turns", () => {
		const msgs = [u("1"), a("1a"), u("2"), a("2a"), r("3"), u("4"), a("4a")];
		expect(trimHubContext(msgs, 2).map((m) => m.content)).toEqual(["3", "4", "4a"]);
	});

	it("shortens long node replies and returns the same array when nothing changes", () => {
		const msgs = [u("1"), r("x".repeat(1000))];
		const out = trimHubContext(msgs, 10, 100);
		expect(String(out[1]!.content).length).toBeLessThan(200);
		const small = [u("1"), a("2")];
		expect(trimHubContext(small, 10)).toBe(small);
	});
});
