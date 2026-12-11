import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../bin/pi-one-admin.ts";
import { GraphStore } from "../core/graph/store.ts";
import { Hub } from "../core/hub.ts";
import { moveCwd, reassignSessions, RepairError, reparent, setPrivacy, staleSummaries, undoRepairById } from "../core/lifecycle/repair.ts";
import { NodeRuntime } from "../core/runtime/runtime.ts";
import { fauxRuntime, tempLayout } from "./helpers.ts";

function setup() {
	const l = tempLayout();
	const priv = join(l.work, "private-folder");
	mkdirSync(priv, { recursive: true });
	writeFileSync(join(l.hub, "policy.json"), JSON.stringify({ private: [priv] }));
	const dbPath = join(l.hub, "graph.sqlite");
	const g = new GraphStore(dbPath);
	const at = "2026-12-01T10:00:00.000Z";
	const later = "2026-12-02T10:00:00.000Z";
	const fresh = { summaryL0: "SECRET-SUMMARY text", summaryAt: later, lastActive: at, brief: "SECRET-BRIEF text" };
	const area = g.createNode({ kind: "area", title: "Area" });
	const proj = g.createNode({ kind: "coding", title: "Proj", parentId: area.id, cwd: join(l.work, "proj") });
	const child = g.createNode({ kind: "general", title: "Child", parentId: proj.id });
	const vault = g.createNode({ kind: "notes", title: "Vault", private: true });
	for (const n of [area, proj, child, vault]) g.updateNode(n.id, fresh);
	const run = async (...argv: string[]) => {
		const out: string[] = [];
		const code = await main(argv, { out: (s) => out.push(s), err: (s) => out.push(s) }, dbPath);
		return { code, text: out.join("\n") };
	};
	return { l, g, dbPath, priv, area, proj, child, vault, run, at, later };
}

const stale = (g: GraphStore, id: string) => {
	const n = g.requireNode(id);
	return !!n.last_active && (!n.summary_at || n.summary_at < n.last_active);
};

describe("pi-one-admin repairs", () => {
	it("reparent: moves the subtree, refuses cycles, marks privacy flips stale, and undoes", () => {
		const { g, area, proj, child, vault } = setup();
		expect(() => reparent(g, "area", "child")).toThrow(/cycle/);
		const e = reparent(g, "proj", "vault");
		expect(g.requireNode(proj.id).parent_id).toBe(vault.id);
		expect(g.requireNode(child.id).parent_id).toBe(proj.id);
		// Under a private parent, proj and its child became private: their summaries are refreshed.
		expect(g.isPrivate(child.id)).toBe(true);
		expect(stale(g, proj.id) && stale(g, child.id)).toBe(true);
		expect(e.auto).toBe(0);
		expect(e.other_id).toBe(vault.id);

		undoRepairById(g, e.id);
		expect(g.requireNode(proj.id).parent_id).toBe(area.id);
		expect(g.isPrivate(child.id)).toBe(false);
		expect(stale(g, proj.id) || stale(g, child.id)).toBe(false);
		expect(() => undoRepairById(g, e.id)).toThrow(/already undone/);

		const top = reparent(g, "proj", null);
		expect(g.requireNode(proj.id).parent_id).toBeNull();
		expect(stale(g, proj.id)).toBe(false); // privacy did not change
		expect(() => reparent(g, "proj", null)).toThrow(RepairError);
		undoRepairById(g, top.id);
		expect(g.requireNode(proj.id).parent_id).toBe(area.id);
	});

	it("privacy: flags the subtree stale, refuses inherited and private-folder cases, and undoes", () => {
		const { g, l, priv, proj, child, vault } = setup();
		const e = setPrivacy(g, "proj", true);
		expect(g.isPrivate(child.id)).toBe(true);
		expect(stale(g, proj.id) && stale(g, child.id)).toBe(true);
		expect(() => setPrivacy(g, "proj", true)).toThrow(/already private/);
		expect(() => setPrivacy(g, "child", false)).toThrow(/inherits privacy from proj/);
		undoRepairById(g, e.id);
		expect(g.requireNode(proj.id).private).toBe(0);
		expect(stale(g, proj.id) || stale(g, child.id)).toBe(false);

		// A node in a private folder only becomes public with --force.
		g.updateNode(vault.id, { cwd: priv });
		expect(() => setPrivacy(g, "vault", false)).toThrow(/private folder/);
		const forced = setPrivacy(g, "vault", false, { force: true });
		expect(g.isPrivate(vault.id)).toBe(false);
		undoRepairById(g, forced.id);
		expect(g.isPrivate(vault.id)).toBe(true);
		void l;
	});

	it("reassign-sessions: moves past sessions only, keeps private ones private, and undoes", () => {
		const { g, l, proj, child, vault } = setup();
		const src = (name: string, node: string, adopted = 0, sessionId: string | null = name) =>
			g.addSessionSource({ path: join(l.sessions, `${name}.jsonl`), tool: "pi", session_id: sessionId, node_id: node, cwd: l.work, title: null, first_prompt: null, started_at: null, updated_at: null, messages: 3, adopted });
		src("old-a", proj.id);
		src("old-b", proj.id);
		src("live", proj.id, 1);
		src("secret", vault.id);
		expect(() => reassignSessions(g, "proj", "child", ["live"])).toThrow(/live session/);
		expect(() => reassignSessions(g, "proj", "child", ["nope"])).toThrow(/no past session/);
		expect(() => reassignSessions(g, "vault", "proj", ["secret"])).toThrow(/private/);
		// One bad id rolls back the whole command.
		expect(() => reassignSessions(g, "proj", "child", ["old-a", "nope"])).toThrow();
		expect(g.sessionSources(child.id)).toHaveLength(0);

		const e = reassignSessions(g, "proj", "child", ["old-a", join(l.sessions, "old-b.jsonl")]);
		expect(g.sessionSources(child.id).map((s) => s.session_id).sort()).toEqual(["old-a", "old-b"]);
		expect(g.sessionSources(child.id).every((s) => s.adopted === 0)).toBe(true);
		expect(e.node_id).toBe(child.id);
		expect(e.other_id).toBe(proj.id);
		undoRepairById(g, e.id);
		expect(g.sessionSources(child.id)).toHaveLength(0);
		expect(g.sessionSources(proj.id)).toHaveLength(3);
	});

	it("move-cwd: needs an existing folder, carries grants inside the old folder, and undoes", () => {
		const { g, l, priv, proj } = setup();
		const oldDir = join(l.work, "proj");
		const newDir = join(l.work, "proj2");
		mkdirSync(join(newDir, "docs"), { recursive: true });
		g.grantPath(proj.id, join(oldDir, "docs"), "rw");
		g.grantPath(proj.id, "/opt/shared", "ro");
		expect(() => moveCwd(g, "proj", join(l.work, "missing"))).toThrow(/not an existing folder/);
		expect(() => moveCwd(g, "proj", priv)).toThrow(/private folder/);
		const e = moveCwd(g, "proj", newDir);
		expect(g.requireNode(proj.id).cwd).toBe(newDir);
		expect(g.ownGrants(proj.id).map((x) => x.path).sort()).toEqual(["/opt/shared", join(newDir, "docs")]);
		undoRepairById(g, e.id);
		expect(g.requireNode(proj.id).cwd).toBe(oldDir);
		expect(g.ownGrants(proj.id).map((x) => x.path).sort()).toEqual(["/opt/shared", join(oldDir, "docs")]);
	});

	it("undo order: a later change on the same node must be undone first", () => {
		const { g } = setup();
		const a = staleSummaries(g, "proj");
		const b = reparent(g, "proj", null);
		expect(() => undoRepairById(g, a.id)).toThrow(new RegExp(b.id));
		undoRepairById(g, b.id);
		undoRepairById(g, a.id);
	});
});

describe("pi-one-admin CLI", () => {
	it("runs commands, prints identifiers only, and logs no content", async () => {
		const { run, l, g, proj } = setup();
		g.close();
		const show = await run("show", "proj");
		expect(show.code).toBe(0);
		expect(show.text).toMatch(/parent\s+area/);
		expect(show.text).toMatch(/effectiveModelClass\s+medium/);
		const json = JSON.parse((await run("show", "child", "--json")).text);
		expect(json).toMatchObject({ slug: "child", parent: "proj", private: false });

		const r = await run("privacy", "proj", "--private");
		expect(r.code).toBe(0);
		const id = /Recorded (\S+):/.exec(r.text)![1]!;
		expect((await run("show", "child", "--json")).text).toContain('"privateInheritedFrom": "proj"');
		expect((await run("reparent", "proj", "-")).code).toBe(0);
		expect((await run("privacy", "proj")).code).toBe(2);
		expect((await run("reparent", "nope", "-")).text).toMatch(/No node with slug/);
		expect((await run("frobnicate")).code).toBe(2);
		expect((await run("undo", id)).text).toMatch(/later change/);

		const all = [show.text, JSON.stringify(json), r.text];
		const logs = readdirSync(join(l.hub, "log")).map((f) => readFileSync(join(l.hub, "log", f), "utf8"));
		for (const t of [...all, ...logs]) expect(t).not.toMatch(/SECRET-/);
		expect(logs.join("\n")).toContain("pi-one-admin");
		void proj;
	});

	it("refuses a missing graph instead of creating one", async () => {
		const out: string[] = [];
		const code = await main(["show", "x"], { out: (s) => out.push(s), err: (s) => out.push(s) }, "/nonexistent/graph.sqlite");
		expect(code).toBe(1);
		expect(out.join()).toMatch(/No graph/);
	});
});

describe("repairs and the running hub", () => {
	it("are listed and undone by the hub's lifecycle (/changes, /undo)", async () => {
		const l = tempLayout();
		const { modelRuntime } = await fauxRuntime(l.agent);
		const hub = new Hub({
			modelRuntime: async () => modelRuntime,
			fallbackModel: () => modelRuntime.getModel("faux", "strong-1"),
			isHubExtension: () => false,
			withRuntime: true,
			graphPath: ":memory:",
			agentDir: l.agent,
			sessionDir: l.sessions,
			bd: { bin: join(l.root, "no-bd") },
		});
		const a = hub.createNode({ kind: "area", title: "A" });
		const b = hub.createNode({ kind: "general", title: "B" });
		const e = reparent(hub.graph, b.slug, a.slug);
		expect(hub.lifecycle.recent()[0]).toMatch(new RegExp(`${e.id} .*b moved under a .*repair.*by command`));
		hub.lifecycle.undo(e.id);
		expect(hub.graph.requireNode(b.id).parent_id).toBeNull();
		expect(hub.lifecycle.recent({ includeUndone: true })[0]).toMatch(/undone/);
	});

	it("an open node session is rebuilt when its folder changed underneath", async () => {
		const l = tempLayout();
		const { modelRuntime } = await fauxRuntime(l.agent);
		const g = new GraphStore(":memory:");
		const rt = new NodeRuntime({ graph: g, agentDir: l.agent, sessionDir: l.sessions, modelRuntime: async () => modelRuntime, fallbackModel: () => modelRuntime.getModel("faux", "other-1"), sharedTools: () => [], isHubExtension: () => false });
		const n = g.createNode({ kind: "general", title: "N", cwd: l.work });
		const s1 = await rt.openNode(n.id);
		expect(await rt.openNode(n.id)).toBe(s1);
		const other = join(l.root, "elsewhere");
		mkdirSync(other);
		moveCwd(g, n.slug, other);
		const s2 = await rt.openNode(n.id);
		expect(s2).not.toBe(s1);
		expect(await rt.openNode(n.id)).toBe(s2);
		await rt.disposeAll();
	});
});
