import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GraphStore } from "../core/graph/store.ts";
import { acquireLock, lockHolder } from "../core/lock.ts";
import { checkFile, FileAccessError, listMarkdown } from "../hubd/files.ts";
import { cleanGuiSettings, createHubd, graphJson, stripThinking, toClient } from "../hubd/server.ts";
import { tempLayout } from "./helpers.ts";

function status(fn: () => unknown): number | undefined {
	try {
		fn();
	} catch (e) {
		if (e instanceof FileAccessError) return e.status;
		throw e;
	}
	return undefined;
}

describe("hub lock", () => {
	it("lets one live process hold it and takes over stale locks", async () => {
		tempLayout();
		const a = acquireLock("hub", "tui");
		expect(a.ok).toBe(true);
		// A live other process (a child we start) cannot take it while it is held by us…
		const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},10000)"]);
		try {
			const b = acquireLock("hub", "gui", child.pid!);
			expect(b.ok).toBe(false);
			if (!b.ok) expect(b.holder.owner).toBe("tui");
			if (a.ok) a.release();
			expect(lockHolder("hub")).toBeUndefined();
			const c = acquireLock("hub", "gui", child.pid!);
			expect(c.ok).toBe(true);
			expect(lockHolder("hub")?.owner).toBe("gui");
		} finally {
			child.kill();
			await new Promise((r) => child.once("exit", r));
		}
		// …and once that process is dead the lock is stale and can be taken.
		expect(lockHolder("hub")).toBeUndefined();
		expect(acquireLock("hub", "tui").ok).toBe(true);
	});
});

describe("hubd file access", () => {
	function setup() {
		const l = tempLayout();
		const g = new GraphStore(":memory:");
		const proj = join(l.work, "proj");
		mkdirSync(join(proj, ".hidden"), { recursive: true });
		mkdirSync(join(proj, "docs"), { recursive: true });
		writeFileSync(join(proj, "docs", "a.md"), "# A");
		writeFileSync(join(proj, ".hidden", "b.md"), "# B");
		writeFileSync(join(proj, "pic.png"), "png");
		writeFileSync(join(proj, "id_rsa.png"), "x");
		writeFileSync(join(proj, "code.ts"), "x");
		writeFileSync(join(l.root, "outside.md"), "x");
		const node = g.createNode({ kind: "coding", title: "Proj", cwd: proj });
		return { l, g, proj, node };
	}

	it("opens Markdown and images below node folders only", () => {
		const { l, g, proj } = setup();
		expect(checkFile(g, join(proj, "docs", "a.md"), "read")).toContain("a.md");
		expect(checkFile(g, join(proj, "pic.png"), "asset")).toContain("pic.png");
		expect(status(() => checkFile(g, "docs/a.md", "read"))).toBe(400);
		expect(status(() => checkFile(g, join(l.root, "outside.md"), "read"))).toBe(403);
		expect(status(() => checkFile(g, join(proj, "..", "..", "outside.md"), "read"))).toBe(403);
		expect(status(() => checkFile(g, join(proj, ".hidden", "b.md"), "read"))).toBe(403);
		expect(status(() => checkFile(g, join(proj, "id_rsa.png"), "asset"))).toBe(403);
		expect(status(() => checkFile(g, join(proj, "code.ts"), "read"))).toBe(403);
		expect(status(() => checkFile(g, join(proj, "pic.png"), "write"))).toBe(403);
	});

	it("does not count archived nodes or a node in the home folder", () => {
		const { g, proj, node } = setup();
		g.updateNode(node.id, { status: "archived" });
		expect(status(() => checkFile(g, join(proj, "docs", "a.md"), "read"))).toBe(403);
		g.createNode({ kind: "general", title: "Home", cwd: process.env.HOME });
		expect(status(() => checkFile(g, join(process.env.HOME!, "notes.md"), "read"))).toBe(403);
	});

	it("lists Markdown files without hidden folders", () => {
		const { proj } = setup();
		expect(listMarkdown(proj).map((f) => f.rel)).toEqual([join("docs", "a.md")]);
	});
});

describe("hubd protocol mapping", () => {
	it("strips thinking and maps records for the GUI", () => {
		const msg = { role: "assistant", content: [{ type: "thinking", thinking: "secret plan" }, { type: "text", text: "hi" }] };
		expect(stripThinking(msg).content).toEqual([{ type: "text", text: "hi" }]);
		expect(JSON.stringify(toClient({ type: "message_end", message: msg }))).not.toContain("secret plan");
		expect(toClient({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "x" } })).toBeUndefined();
		expect(toClient({ type: "message_update", assistantMessageEvent: { type: "thinking_start" } })).toEqual({ type: "pi", record: { type: "thinking" } });
		expect(toClient({ type: "tool_execution_update", toolCallId: "1" })).toBeUndefined();
		const gui = toClient({ type: "extension_ui_request", id: "1", method: "setWidget", widgetKey: "pi-one-gui", widgetLines: ['{"type":"done","slug":"a"}'] });
		expect(gui).toEqual({ type: "gui", event: { type: "done", slug: "a" } });
		expect(toClient({ type: "extension_ui_request", id: "2", method: "setWidget", widgetKey: "other", widgetLines: ["x"] })).toBeUndefined();
		expect(toClient({ type: "extension_ui_request", id: "3", method: "confirm", title: "Sure?" })?.type).toBe("ui");
		const long = toClient({ type: "tool_execution_start", toolCallId: "1", toolName: "write", args: { content: "x".repeat(5000) } });
		expect(String((long as unknown as { record: { args: string } }).record.args).length).toBeLessThan(2100);
	});
});

describe("hubd http", () => {
	let close: (() => Promise<void>) | undefined;
	afterEach(async () => {
		await close?.();
		close = undefined;
	});

	async function start(pi?: { running: boolean; command: (type: string, fields?: Record<string, unknown>) => Promise<unknown> }) {
		const l = tempLayout();
		const g = new GraphStore(":memory:");
		const proj = join(l.work, "proj");
		mkdirSync(proj, { recursive: true });
		writeFileSync(join(proj, "note.md"), "old");
		g.createNode({ kind: "coding", title: "Proj", cwd: proj });
		const hubd = createHubd({ graph: g, pi: () => pi as never, token: "t0k3n", staticDir: join(l.root, "no-dist"), restartPi: async () => "no pi", piError: () => "no pi" });
		const fakePi = new EventEmitter();
		hubd.attachPi(fakePi as never);
		await new Promise<void>((r) => hubd.server.listen(0, "127.0.0.1", r));
		const port = (hubd.server.address() as AddressInfo).port;
		close = () => new Promise((r) => hubd.server.close(() => r()));
		const base = `http://127.0.0.1:${port}`;
		const call = (path: string, init: RequestInit & { headers?: Record<string, string> } = {}) =>
			fetch(base + path, { ...init, redirect: "manual", headers: { authorization: "Bearer t0k3n", ...init.headers } });
		return { base, call, proj, port, fakePi, g, l };
	}

	it("switches a node's model class as a recorded, undoable change", async () => {
		const { call, g } = await start();
		const put = (body: unknown) => call("/api/node/model-class", { method: "PUT", body: JSON.stringify(body) });
		expect((await (await call("/api/node?slug=proj")).json()).modelClass).toBe("medium");
		const r = await put({ slug: "proj", modelClass: "strong" });
		expect(r.status).toBe(200);
		const { id, text } = await r.json();
		expect(text).toMatch(/proj: model class medium → strong/);
		expect(g.requireSlug("proj").model_class).toBe("strong");
		expect(g.getLifecycleEvent(id)).toMatchObject({ action: "privacy", auto: 0 });
		expect((await put({ slug: "proj", modelClass: "strong" })).status).toBe(400);
		expect((await put({ slug: "proj", modelClass: "private" })).status).toBe(400);
		expect((await put({ slug: "nope", modelClass: "cheap" })).status).toBe(400);
		const foreign = await call("/api/node/model-class", { method: "PUT", body: JSON.stringify({ slug: "proj", modelClass: "cheap" }), headers: { origin: "http://evil.example" } });
		expect(foreign.status).toBe(403);
	});

	it("reads and sets the effort (thinking level) per class in models.json; the private class also goes to the hub", async () => {
		const sent: unknown[] = [];
		const { call, l } = await start({ running: true, command: async (type, fields) => void sent.push({ type, ...fields }) });
		const models = join(l.hub, "models.json");
		writeFileSync(models, JSON.stringify({ strong: { provider: "p", model: "big", thinking: "high" }, private: { provider: "tee", model: "glm" }, note: "kept" }));
		const got = await (await call("/api/models")).json();
		expect(got.classes.strong).toEqual({ provider: "p", model: "big", thinking: "high" });
		expect(got.classes.private.thinking).toBeNull();
		expect(got.levels).toContain("xhigh");
		const put = (body: unknown) => call("/api/models/effort", { method: "PUT", body: JSON.stringify(body) });
		expect((await put({ cls: "strong", level: "low" })).status).toBe(200);
		expect(sent).toEqual([]);
		expect((await put({ cls: "private", level: "max" })).status).toBe(200);
		expect(sent).toEqual([{ type: "set_thinking_level", level: "max" }]);
		const raw = JSON.parse(readFileSync(models, "utf8"));
		expect(raw).toEqual({ strong: { provider: "p", model: "big", thinking: "low" }, private: { provider: "tee", model: "glm", thinking: "max" }, note: "kept" });
		expect((await put({ cls: "strong", level: null })).status).toBe(200);
		expect(JSON.parse(readFileSync(models, "utf8")).strong.thinking).toBeUndefined();
		expect((await put({ cls: "strong", level: "huge" })).status).toBe(400);
		expect((await put({ cls: "cheap", level: "low" })).status).toBe(400); // no cheap class configured
		expect((await put({ cls: "nonsense", level: "low" })).status).toBe(400);
	});

	it("needs the token, the right host and the right origin", async () => {
		const { base, call, port } = await start();
		expect((await fetch(`${base}/api/state`)).status).toBe(401);
		expect((await call("/api/state", { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
		const state = await call("/api/state");
		expect(state.status).toBe(200);
		expect((await state.json()).pi.running).toBe(false);
		// The start link sets an HttpOnly cookie that then works on its own.
		const link = await fetch(`${base}/?token=t0k3n`, { redirect: "manual" });
		expect(link.status).toBe(302);
		const cookie = link.headers.get("set-cookie")!;
		expect(cookie).toMatch(/HttpOnly/);
		expect((await fetch(`${base}/api/graph`, { headers: { cookie: cookie.split(";")[0]! } })).status).toBe(200);
		// DNS rebinding: another host name is refused (Node's fetch sends Host from the URL).
		const rebind = await new Promise<number>((resolve) => {
			import("node:http").then(({ request }) => {
				const req = request({ host: "127.0.0.1", port, path: "/api/state", headers: { host: `evil.example:${port}`, authorization: "Bearer t0k3n" } }, (res) => {
					res.resume();
					resolve(res.statusCode ?? 0);
				});
				req.end();
			});
		});
		expect(rebind).toBe(421);
		// A page from another origin cannot post commands.
		const post = await call("/api/command", { method: "POST", body: JSON.stringify({ text: "/graph" }), headers: { origin: "http://evil.example", "content-type": "application/json" } });
		expect(post.status).toBe(403);
	});

	it("replays the latest Claude Code job list to pages that connect later", async () => {
		const { port, fakePi } = await start();
		const jobsLine = (state: string) => ({ type: "extension_ui_request", id: "w", method: "setWidget", widgetKey: "pi-one-gui", widgetLines: [JSON.stringify({ type: "jobs", jobs: [{ id: "cc-1", state, lastEventAt: 5, activity: "running npm test" }], at: 7 })] });
		fakePi.emit("record", jobsLine("running"));
		fakePi.emit("record", jobsLine("done"));
		const { WebSocket } = await import("ws");
		const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { authorization: "Bearer t0k3n", origin: `http://127.0.0.1:${port}` } });
		const first = await new Promise<string>((resolve, reject) => {
			ws.once("message", (d) => resolve(String(d)));
			ws.once("error", reject);
		});
		ws.close();
		expect(JSON.parse(first)).toEqual({ type: "gui", event: { type: "jobs", jobs: [{ id: "cc-1", state: "done", lastEventAt: 5, activity: "running npm test" }], at: 7 } });
	});

	it("replays full job prompts that the stream sent only once", async () => {
		const { port, fakePi } = await start();
		const line = (jobs: object[]) => ({ type: "extension_ui_request", id: "w", method: "setWidget", widgetKey: "pi-one-gui", widgetLines: [JSON.stringify({ type: "jobs", jobs, at: 7 })] });
		fakePi.emit("record", line([{ id: "cc-1", state: "running", brief: "Long", prompt: "Long\nbrief" }, { id: "cc-0", state: "done", brief: "Gone", prompt: "Gone\nnow" }]));
		fakePi.emit("record", line([{ id: "cc-1", state: "done", brief: "Long" }, { id: "cc-2", state: "queued", brief: "short" }]));
		const { WebSocket } = await import("ws");
		const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { authorization: "Bearer t0k3n", origin: `http://127.0.0.1:${port}` } });
		const first = await new Promise<string>((resolve, reject) => {
			ws.once("message", (d) => resolve(String(d)));
			ws.once("error", reject);
		});
		ws.close();
		expect(JSON.parse(first).event.jobs).toEqual([
			{ id: "cc-1", state: "done", brief: "Long", prompt: "Long\nbrief" },
			{ id: "cc-2", state: "queued", brief: "short" },
		]);
	});

	it("stores the GUI zoom in the hub folder, clamped", async () => {
		const { call } = await start();
		expect(await (await call("/api/settings")).json()).toEqual({ zoom: 1 });
		const put = await call("/api/settings", { method: "PUT", body: JSON.stringify({ zoom: 1.4, other: "ignored" }) });
		expect(await put.json()).toEqual({ zoom: 1.4 });
		expect(JSON.parse(readFileSync(join(process.env.PI_HUB_DIR!, "gui.json"), "utf8"))).toEqual({ zoom: 1.4 });
		expect(cleanGuiSettings({ zoom: 99 }).zoom).toBe(2.5);
		expect(cleanGuiSettings({ zoom: "x" }).zoom).toBe(1);
		const foreign = await call("/api/settings", { method: "PUT", body: "{}", headers: { origin: "http://evil.example" } });
		expect(foreign.status).toBe(403);
	});

	it("reads and writes Markdown with a conflict check", async () => {
		const { call, proj } = await start();
		const path = encodeURIComponent(join(proj, "note.md"));
		const got = await (await call(`/api/file?path=${path}`)).json();
		expect(got.content).toBe("old");
		const put = await call(`/api/file?path=${path}`, { method: "PUT", body: JSON.stringify({ content: "new", mtime: got.mtime }) });
		expect(put.status).toBe(200);
		expect(readFileSync(join(proj, "note.md"), "utf8")).toBe("new");
		const stale = await call(`/api/file?path=${path}`, { method: "PUT", body: JSON.stringify({ content: "lost", mtime: "2000-01-01T00:00:00.000Z" }) });
		expect(stale.status).toBe(409);
		expect(readFileSync(join(proj, "note.md"), "utf8")).toBe("new");
		const outside = await call(`/api/file?path=${encodeURIComponent("/etc/passwd")}`);
		expect(outside.status).toBe(403);
		expect((await call("/api/hub/prompt", { method: "POST", body: JSON.stringify({ text: "hi" }) })).status).toBe(503);
	});
});

describe("hubd graph json for the Docs view", () => {
	it("lists vaults and the folder each node's Markdown files come from", () => {
		const l = tempLayout();
		const g = new GraphStore(":memory:");
		const notesDir = join(l.work, "notes");
		mkdirSync(notesDir, { recursive: true });
		const proj = g.createNode({ kind: "coding", title: "Proj", cwd: join(l.work, "proj") });
		const notes = g.createNode({ kind: "notes", title: "Notes", private: true });
		g.addVault(notes.id, notesDir, "obsidian");
		const home = g.createNode({ kind: "general", title: "Home", cwd: process.env.HOME });
		const old = g.createNode({ kind: "coding", title: "Old", cwd: join(l.work, "old") });
		g.updateNode(old.id, { status: "archived" });
		const j = graphJson(g);
		const root = (id: string) => j.nodes.find((n) => n.id === id)?.filesRoot;
		expect(root(proj.id)).toBe(join(l.work, "proj"));
		expect(root(notes.id)).toBe(notesDir);
		expect(root(home.id)).toBeNull(); // never the whole home folder
		expect(root(old.id)).toBeNull();
		expect(j.vaults).toEqual([{ slug: "notes", path: notesDir, kind: "obsidian", isDefault: expect.any(Boolean), private: true }]);
		expect(graphJson(new GraphStore(":memory:")).vaults).toEqual([]);
	});
});
