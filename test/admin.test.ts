import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main, type OwnerLabels } from "../bin/pi-one-admin.ts";
import { GraphStore } from "../core/graph/store.ts";
import { Hub } from "../core/hub.ts";
import { classifySessions, moveCwd, reassignSessions, renameNode, RepairError, reparent, setPrivacy, staleSummaries, undoRepairById } from "../core/lifecycle/repair.ts";
import { workspaceOf } from "../core/policy/access.ts";
import { BdClient } from "../core/tasks/bd.ts";
import { TaskService } from "../core/tasks/service.ts";
import { viewFiles } from "../core/tasks/views.ts";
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

	it("privacy: also sets kind and model class in one undoable change", () => {
		const { g, proj, child } = setup();
		expect(() => setPrivacy(g, "proj", null, { kind: "nonsense" })).toThrow(/Unknown kind/);
		expect(() => setPrivacy(g, "proj", null, { modelClass: "private" as never })).toThrow(/Unknown model class/);
		expect(() => setPrivacy(g, "proj", null, {})).toThrow(/Nothing to change/);
		expect(() => setPrivacy(g, "proj", null, { kind: "coding" })).toThrow(/already of kind coding/);

		const e = setPrivacy(g, "proj", true, { kind: "general", modelClass: "cheap" });
		expect(g.requireNode(proj.id)).toMatchObject({ private: 1, kind: "general", model_class: "cheap" });
		expect(stale(g, child.id)).toBe(true);
		expect(e.reason).toMatch(/made private; kind coding → general; model class medium → cheap/);
		undoRepairById(g, e.id);
		expect(g.requireNode(proj.id)).toMatchObject({ private: 0, kind: "coding", model_class: "medium" });
		expect(stale(g, child.id)).toBe(false);

		// Kind alone keeps the flag and the summaries.
		const k = setPrivacy(g, "proj", null, { kind: "general" });
		expect(g.requireNode(proj.id)).toMatchObject({ private: 0, kind: "general" });
		expect(stale(g, proj.id)).toBe(false);
		undoRepairById(g, k.id);
		expect(g.requireNode(proj.id).kind).toBe("coding");
	});

	it("classify-sessions: sorts sessions by topic from message text, counts only", () => {
		const { g, l, proj } = setup();
		const session = (name: string, texts: string[], adopted = 0) => {
			const path = join(l.sessions, `${name}.jsonl`);
			const head = { type: "session", id: name, cwd: "/home/x/nixos", timestamp: "2026-12-01T10:00:00.000Z" };
			const msgs = texts.map((t, i) => ({ type: "message", timestamp: "2026-12-01T10:00:00.000Z", message: { role: i % 2 ? "assistant" : "user", content: [{ type: "text", text: t }] } }));
			writeFileSync(path, [head, ...msgs].map((x) => JSON.stringify(x)).join("\n"));
			g.addSessionSource({ path, tool: "pi", session_id: name, node_id: proj.id, cwd: "/home/x/nixos", title: null, first_prompt: null, started_at: null, updated_at: null, messages: texts.length, adopted });
		};
		session("only", ["SECRET-A move the ETF from ING-DiBA", "SECRET-B to IBKR"]);
		session("mixed", ["SECRET-C ETF transfer", "SECRET-D then nixos-rebuild"]);
		session("upkeep", ["SECRET-E update the flake"]);
		session("none", ["SECRET-F getField netfilter"]); // no whole-word ETF; the cwd metadata says nixos
		session("live", ["SECRET-G IBKR"], 1);
		const c = classifySessions(g, "proj", ["ETF", "ING-DiBA", "IBKR"], ["nixos(-rebuild)?", "flake"]);
		const by = Object.fromEntries(c.map((x) => [x.sessionId, x]));
		expect(by.only).toMatchObject({ verdict: "topic", topicHits: 2, otherHits: 0, live: false });
		expect(by.mixed).toMatchObject({ verdict: "mixed", topicHits: 1, otherHits: 1 });
		expect(by.upkeep!.verdict).toBe("other");
		expect(by.none!.verdict).toBe("none");
		expect(by.live).toMatchObject({ verdict: "topic", live: true });
		expect(JSON.stringify(c)).not.toMatch(/SECRET-/);
		expect(() => classifySessions(g, "proj", [])).toThrow(/topic pattern/);
		expect(() => classifySessions(g, "proj", ["("])).toThrow(/Bad pattern/);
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

	it("reassign-sessions --match moves topic-only past sessions, keeps mixed and live ones, prints no text", async () => {
		const { run, l, g, proj, child } = setup();
		const session = (name: string, texts: string[], adopted = 0) => {
			const path = join(l.sessions, `${name}.jsonl`);
			const head = { type: "session", id: name, cwd: l.work, timestamp: "2026-12-01T10:00:00.000Z" };
			const msgs = texts.map((t) => ({ type: "message", timestamp: "2026-12-01T10:00:00.000Z", message: { role: "user", content: t } }));
			writeFileSync(path, [head, ...msgs].map((x) => JSON.stringify(x)).join("\n"));
			g.addSessionSource({ path, tool: "pi", session_id: name, node_id: proj.id, cwd: l.work, title: null, first_prompt: null, started_at: null, updated_at: null, messages: texts.length, adopted });
		};
		session("only-a", ["SECRET-1 ETF"]);
		session("only-b", ["SECRET-2 IBKR"]);
		session("mixed", ["SECRET-3 ETF and flake"]);
		session("live", ["SECRET-4 ETF"], 1);
		g.close();
		expect((await run("reassign-sessions", "proj", "child", "--match", "ETF")).text).toMatch(/needs at least one --other/);
		const dry = await run("reassign-sessions", "proj", "child", "--match", "ETF", "--match", "IBKR", "--other", "flake", "--dry-run");
		expect(dry.code).toBe(0);
		expect(dry.text).toMatch(/2 topic-only session\(s\) to move, 1 mixed/);
		expect(dry.text).toMatch(/live session of proj touches the topic \(live\)/);
		const r = await run("reassign-sessions", "proj", "child", "--match", "ETF", "--match", "IBKR", "--other", "flake");
		expect(r.code).toBe(0);
		const id = /Recorded (\S+):/.exec(r.text)![1]!;
		const g2 = new GraphStore(join(l.hub, "graph.sqlite"));
		expect(g2.sessionSources(child.id).map((s) => s.session_id).sort()).toEqual(["only-a", "only-b"]);
		expect(g2.sessionSources(proj.id).map((s) => s.session_id).sort()).toEqual(["live", "mixed"]);
		g2.close();
		const again = await run("reassign-sessions", "proj", "child", "--match", "ETF", "--other", "flake");
		expect(again.text).toMatch(/No topic-only past session/);
		expect((await run("undo", id)).code).toBe(0);
		const cls = await run("classify-sessions", "proj", "--match", "ETF");
		expect(cls.text.split("\n")).toHaveLength(4);
		const pr = await run("privacy", "proj", "--kind", "general", "--model-class", "cheap");
		expect(pr.text).toMatch(/kind coding → general; model class medium → cheap/);
		for (const t of [dry.text, r.text, again.text, cls.text]) expect(t).not.toMatch(/SECRET-/);
	});

	it("rename: validates the slug, keeps the id, moves what is named by slug, and undoes", () => {
		const { g, l, proj, child, vault } = setup();
		g.db.prepare("UPDATE node SET status = 'archived' WHERE id = ?").run(vault.id);
		for (const bad of ["Notes", "-notes", "no tes", "notes/x", "nötes", "", "notes_x"]) expect(() => renameNode(g, "child", bad)).toThrow(/not a valid slug/);
		expect(() => renameNode(g, "child", "proj")).toThrow(/taken by another node/);
		expect(() => renameNode(g, "child", "vault")).toThrow(/taken by an archived node/);
		expect(() => renameNode(g, "child", "child")).toThrow(/already has that slug/);
		expect(() => renameNode(g, "nope", "x")).toThrow(/No node/);

		// child works in its hub workspace (as nodes without a folder do); a grandchild shares a subfolder.
		const ws = workspaceOf("child");
		mkdirSync(join(ws, "sub"), { recursive: true });
		writeFileSync(join(ws, "sub", "file.txt"), "x");
		g.updateNode(child.id, { cwd: ws, sessionFile: join(l.sessions, "s.jsonl") });
		const grand = g.createNode({ kind: "general", title: "Grand", parentId: child.id, cwd: join(ws, "sub") });
		g.grantPath(proj.id, join(ws, "sub"), "ro");
		const files = viewFiles(g, "child");
		mkdirSync(join(files.view, ".."), { recursive: true });
		mkdirSync(join(files.snapshot, ".."), { recursive: true });
		writeFileSync(files.view, "- [ ] t");
		writeFileSync(files.snapshot, "{}");

		const e = renameNode(g, "child", "notes");
		const n = g.requireNode(child.id);
		expect(n.slug).toBe("notes");
		expect(g.getBySlug("child")).toBeUndefined();
		expect(n.session_file).toBe(join(l.sessions, "s.jsonl"));
		expect(n.cwd).toBe(workspaceOf("notes"));
		expect(g.requireNode(grand.id).cwd).toBe(join(workspaceOf("notes"), "sub"));
		expect(g.ownGrants(proj.id).map((x) => x.path)).toContain(join(workspaceOf("notes"), "sub"));
		expect(existsSync(join(workspaceOf("notes"), "sub", "file.txt")) && !existsSync(ws)).toBe(true);
		expect(existsSync(viewFiles(g, "notes").view) && existsSync(viewFiles(g, "notes").snapshot)).toBe(true);
		expect(existsSync(files.view) || existsSync(files.snapshot)).toBe(false);
		expect(e).toMatchObject({ action: "rename", auto: 0, node_id: child.id });
		expect(e.reason).toMatch(/renamed child → notes; workspace folder moved; 2 node folder\(s\) updated; task view moved/);

		undoRepairById(g, e.id);
		expect(g.requireNode(child.id)).toMatchObject({ slug: "child", cwd: ws });
		expect(g.requireNode(grand.id).cwd).toBe(join(ws, "sub"));
		expect(g.ownGrants(proj.id).map((x) => x.path)).toContain(join(ws, "sub"));
		expect(existsSync(join(ws, "sub", "file.txt")) && existsSync(files.view) && existsSync(files.snapshot)).toBe(true);
		expect(existsSync(workspaceOf("notes"))).toBe(false);

		// Undo is refused once the old slug is taken again.
		const again = renameNode(g, "child", "notes");
		g.createNode({ kind: "general", title: "Child", slug: "child" });
		expect(() => undoRepairById(g, again.id)).toThrow(/used by another node now/);
		expect(g.requireNode(child.id).slug).toBe("notes");
	});

	it("rename: refuses to overwrite an existing folder or view of the new slug, changing nothing", () => {
		const { g, child } = setup();
		mkdirSync(workspaceOf("child"), { recursive: true });
		mkdirSync(workspaceOf("notes"), { recursive: true });
		expect(() => renameNode(g, "child", "notes")).toThrow(/exists already/);
		expect(g.requireNode(child.id).slug).toBe("child");
		expect(existsSync(workspaceOf("child"))).toBe(true);
		expect(g.lifecycleEvents({ includeUndone: true })).toHaveLength(0);
	});

	it("rename via the CLI: tasks follow first, undo hands them back, no content printed", async () => {
		const { g, dbPath, child } = setup();
		const calls: string[] = [];
		const labels = new Map<string, number>([["child", 2]]);
		const fake: OwnerLabels = {
			ownedCount: async (s) => labels.get(s) ?? 0,
			renameOwner: async (from, to) => {
				calls.push(`${from}->${to}`);
				const k = labels.get(from) ?? 0;
				labels.delete(from);
				if (k) labels.set(to, (labels.get(to) ?? 0) + k);
				return k;
			},
		};
		const run = async (...argv: string[]) => {
			const out: string[] = [];
			const code = await main(argv, { out: (s) => out.push(s), err: (s) => out.push(s) }, dbPath, () => fake);
			return { code, text: out.join("\n") };
		};
		g.close();
		expect((await run("rename", "child")).code).toBe(2);
		expect((await run("rename", "child", "Bad Slug")).text).toMatch(/not a valid slug/);
		expect(calls).toEqual([]);

		labels.set("taken", 1);
		expect((await run("rename", "child", "taken")).text).toMatch(/tasks labelled node:taken already/);
		expect(calls).toEqual([]);

		const r = await run("rename", "child", "notes");
		expect(r.code).toBe(0);
		expect(r.text).toMatch(/Recorded \S+: notes: renamed child → notes/);
		expect(r.text).toMatch(/2 task\(s\) now owned by notes/);
		expect(r.text).not.toMatch(/SECRET/);
		expect(calls[0]).toBe("child->notes");
		expect(labels.get("notes")).toBe(2);
		const id = /Recorded (\S+):/.exec(r.text)![1]!;

		const u = await run("undo", id);
		expect(u.code).toBe(0);
		expect(u.text).toMatch(/2 task\(s\) owned by child again/);
		expect(labels.get("child")).toBe(2);
		const g2 = new GraphStore(dbPath);
		expect(g2.requireNode(child.id).slug).toBe("child");
		g2.close();
	});

	it("rename via the CLI works without a Beads database", async () => {
		const { g, dbPath, child } = setup();
		g.close();
		const out: string[] = [];
		expect(await main(["rename", "child", "notes"], { out: (s) => out.push(s), err: (s) => out.push(s) }, dbPath, () => null)).toBe(0);
		const g2 = new GraphStore(dbPath);
		expect(g2.requireNode(child.id).slug).toBe("notes");
		g2.close();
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

	it("a rename is undone with pi-one-admin (the hub refuses, the tasks need relabelling), and a node session sees the new slug", async () => {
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
		const n = hub.createNode({ kind: "general", title: "Org" });
		expect(n.cwd).toBe(workspaceOf("org"));
		const s1 = await hub.runtime!.openNode(n.id);
		const e = renameNode(hub.graph, "org", "notes");
		expect(hub.graph.requireNode(n.id).cwd).toBe(workspaceOf("notes"));
		expect(hub.lifecycle.recent()[0]).toMatch(/org|notes: renamed org → notes/);
		expect(() => hub.lifecycle.undo(e.id)).toThrow(/pi-one-admin undo/);
		const s2 = await hub.runtime!.openNode(n.id);
		expect(s2).not.toBe(s1);
		await hub.runtime!.disposeAll();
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

const hasBd = (() => {
	try {
		execFileSync("bd", ["version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
})();

describe.skipIf(!hasBd)("rename and Beads", () => {
	it("renameOwner moves the owner label of all tasks, and back", async () => {
		const dir = mkdtempSync(join(tmpdir(), "beads-rename-"));
		const svc = new TaskService(new BdClient({ beadsDir: join(dir, ".beads"), env: { HOME: dir } }));
		await svc.add({ owner: "org", title: "a" });
		const b = await svc.add({ owner: "org", title: "b" });
		await svc.done(b.id);
		await svc.add({ owner: "other", title: "c" });
		expect(await svc.ownedCount("org")).toBe(2);
		expect(await svc.renameOwner("org", "notes")).toBe(2);
		expect((await svc.list({ owner: "notes", all: true })).map((t) => t.title).sort()).toEqual(["a", "b"]);
		expect(await svc.ownedCount("org")).toBe(0);
		expect(await svc.ownedCount("other")).toBe(1);
		expect(await svc.renameOwner("notes", "org")).toBe(2);
		expect(await svc.ownedCount("org")).toBe(2);
	}, 120_000);
});
