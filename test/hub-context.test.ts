import { describe, expect, it } from "vitest";
import { GraphStore } from "../core/graph/store.ts";
import { buildHubMap, renderTree } from "../core/hub-context.ts";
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
	it("renders the tree with L0, which sessions run in herdr, and ready tasks", () => {
		const g = new GraphStore(":memory:");
		const work = g.createNode({ kind: "area", title: "Work" });
		const app = g.createNode({ kind: "coding", title: "App", parentId: work.id });
		g.updateNode(app.id, { summaryL0: "Refactoring auth." });
		const old = g.createNode({ kind: "general", title: "Old" });
		g.archive(old.id);
		expect(renderTree(g, { open: new Set([app.id]) })).toEqual(["- work [area]: Work", "  ▶ app [coding]: App — Refactoring auth."]);
		const map = buildHubMap({ graph: g, open: new Set([app.id]), ready: [{ id: "hub-1", title: "Ship", owner: "app", draft: false }] });
		expect(map).toContain("## Nodes (▶ = session running in herdr)");
		expect(map).toContain("▶ app [coding]");
		expect(map).toContain("- hub-1 Ship @app");
		expect(map).toContain("node_send");
		expect(map).toContain("session_open");
		expect(map).not.toContain("Old");
		expect(map).not.toMatch(/claude_code|node_focus/);
		// Without herdr the map does not claim anything is running.
		expect(buildHubMap({ graph: g, ready: [] })).not.toContain("▶");
	});
});
