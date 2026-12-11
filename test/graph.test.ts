import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { GraphError, GraphStore, slugify } from "../core/graph/store.ts";

let g: GraphStore;
beforeEach(() => {
	g = new GraphStore(":memory:");
});

function rule(fn: () => unknown): string | undefined {
	try {
		fn();
	} catch (e) {
		if (e instanceof GraphError) return e.rule;
		throw e;
	}
	return undefined;
}

describe("slugs", () => {
	it("slugifies titles URL-safe", () => {
		expect(slugify("Größere Änderung: API v2!")).toBe("grossere-anderung-api-v2");
		expect(slugify("   ")).toBe("node");
	});

	it("makes generated slugs unique and rejects duplicates or bad explicit slugs", () => {
		const a = g.createNode({ kind: "coding", title: "Web App" });
		const b = g.createNode({ kind: "coding", title: "Web App" });
		expect([a.slug, b.slug]).toEqual(["web-app", "web-app-2"]);
		expect(rule(() => g.createNode({ kind: "area", title: "x", slug: "web-app" }))).toBe("slug-unique");
		expect(rule(() => g.createNode({ kind: "area", title: "x", slug: "Bad Slug" }))).toBe("slug-format");
	});
});

describe("tree", () => {
	it("answers children, ancestors, path and descendants", () => {
		const life = g.createNode({ kind: "area", title: "Life" });
		const home = g.createNode({ kind: "area", title: "Home", parentId: life.id });
		const roof = g.createNode({ kind: "general", title: "Roof", parentId: home.id });
		expect(g.children(null).map((n) => n.slug)).toEqual(["life"]);
		expect(g.children(home.id).map((n) => n.slug)).toEqual(["roof"]);
		expect(g.ancestors(roof.id).map((n) => n.slug)).toEqual(["home", "life"]);
		expect(g.path(roof.id).map((n) => n.slug)).toEqual(["life", "home", "roof"]);
		expect(g.descendants(life.id).map((n) => n.slug)).toEqual(["home", "roof"]);
	});

	it("rejects parent cycles", () => {
		const a = g.createNode({ kind: "area", title: "A" });
		const b = g.createNode({ kind: "area", title: "B", parentId: a.id });
		const c = g.createNode({ kind: "area", title: "C", parentId: b.id });
		expect(rule(() => g.setParent(a.id, c.id))).toBe("no-parent-cycle");
		expect(rule(() => g.setParent(a.id, a.id))).toBe("no-parent-cycle");
		expect(g.setParent(c.id, a.id).parent_id).toBe(a.id);
	});

	it("rejects unknown parents", () => {
		expect(rule(() => g.createNode({ kind: "area", title: "x", parentId: "n_missing" }))).toBe("known-node");
	});
});

describe("search and status", () => {
	it("finds by slug and title", () => {
		g.createNode({ kind: "coding", title: "Pi One Hub" });
		g.createNode({ kind: "notes", title: "Research Notes" });
		expect(g.search("hub").map((n) => n.slug)).toEqual(["pi-one-hub"]);
		expect(g.search("NOTES").map((n) => n.slug)).toEqual(["research-notes"]);
		expect(g.search("%")).toEqual([]);
	});

	it("does not allow focus on archived nodes", () => {
		const n = g.createNode({ kind: "general", title: "Old" });
		expect(g.assertFocusable(n.id).slug).toBe("old");
		g.archive(n.id);
		expect(rule(() => g.assertFocusable(n.id))).toBe("no-focus-archived");
		expect(g.listNodes({ status: "active" })).toEqual([]);
	});

	it("touch reactivates dormant nodes and stores tokens", () => {
		const n = g.createNode({ kind: "general", title: "x" });
		g.updateNode(n.id, { status: "dormant" });
		const t = g.touch(n.id, 1234);
		expect(t.status).toBe("active");
		expect(t.tokens).toBe(1234);
		expect(t.last_active).toBeTruthy();
	});
});

describe("edges, items, rules, vaults", () => {
	it("keeps the hierarchy out of the edge table", () => {
		const a = g.createNode({ kind: "area", title: "A" });
		const b = g.createNode({ kind: "area", title: "B" });
		g.addEdge(a.id, b.id, "depends_on");
		expect(g.edges(b.id)).toHaveLength(1);
		expect(rule(() => g.addEdge(a.id, b.id, "parent" as never))).toBe("edge-type");
	});

	it("supersedes properties with the same key and keeps history", () => {
		const n = g.createNode({ kind: "general", title: "Machine" });
		const unknown = g.addItem({ nodeId: n.id, kind: "property", key: "f", value: null });
		const known = g.addItem({ nodeId: n.id, kind: "property", key: "f", value: "f1" });
		expect(g.listItems({ nodeIds: [n.id] }).map((i) => i.value)).toEqual(["f1"]);
		expect(g.getItem(unknown.id)?.superseded_by).toBe(known.id);
		expect(g.listItems({ nodeIds: [n.id], includeSuperseded: true })).toHaveLength(2);
	});

	it("computes visible items", () => {
		const p = g.createNode({ kind: "area", title: "P" });
		const c = g.createNode({ kind: "general", title: "C", parentId: p.id });
		const o = g.createNode({ kind: "general", title: "O" });
		g.addItem({ nodeId: c.id, kind: "fact", text: "to parent", visibility: "parent" });
		g.addItem({ nodeId: c.id, kind: "fact", text: "private" });
		g.addItem({ nodeId: o.id, kind: "fact", text: "global", visibility: "global" });
		expect(g.visibleItems(p.id).map((i) => i.text).sort()).toEqual(["global", "to parent"]);
	});

	it("resolves rule pins with inheritance", () => {
		const p = g.createNode({ kind: "area", title: "P" });
		const c = g.createNode({ kind: "general", title: "C", parentId: p.id });
		g.pinRules(p.id, "core", "1.0.0");
		g.pinRules(p.id, "iso13849-plr", "0.1.0");
		g.pinRules(c.id, "iso13849-plr", "0.2.0");
		const eff = g.effectiveRules(c.id).sort((a, b) => a.pack.localeCompare(b.pack));
		expect(eff).toEqual([
			{ pack: "core", version: "1.0.0", from: "p" },
			{ pack: "iso13849-plr", version: "0.2.0", from: "c" },
		]);
	});

	it("registers each vault path once and only on notes nodes", () => {
		const n1 = g.createNode({ kind: "notes", title: "V1" });
		const n2 = g.createNode({ kind: "notes", title: "V2" });
		const coding = g.createNode({ kind: "coding", title: "C" });
		const v = g.addVault(n1.id, "/tmp/vault-a", "obsidian");
		expect(v.is_default).toBe(1);
		expect(rule(() => g.addVault(n2.id, "/tmp/vault-a/", "plain"))).toBe("vault-unique");
		expect(rule(() => g.addVault(coding.id, "/tmp/vault-b", "plain"))).toBe("vault-notes-node");
		const v2 = g.addVault(n2.id, "/tmp/vault-b", "plain");
		expect(v2.is_default).toBe(0);
		g.setDefaultVault(v2.id);
		expect(g.defaultVault()?.path).toBe("/tmp/vault-b");
	});
});

describe("persistence", () => {
	it("survives reopening the database file", () => {
		const file = join(mkdtempSync(join(tmpdir(), "graph-")), "graph.sqlite");
		const a = new GraphStore(file);
		a.createNode({ kind: "coding", title: "Persisted" });
		a.close();
		const b = new GraphStore(file);
		expect(b.getBySlug("persisted")?.kind).toBe("coding");
		b.close();
	});
});
