import { chmodSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GraphStore } from "../core/graph/store.ts";
import { isKeyReference, keyKind } from "../core/runtime/catalog.ts";
import { pruneBackups, writeJsonWithBackup } from "../core/runtime/json-file.ts";
import { resolveModelClassFresh } from "../core/runtime/models.ts";
import { createHubd } from "../hubd/server.ts";
import { tempLayout } from "./helpers.ts";

const CMD_KEY = "!secret-tool lookup service redpill";
const LITERAL = "sk-live-0123456789abcdef";

function catalogFile(agent: string) {
	return join(agent, "models.json");
}

function writeCatalog(agent: string) {
	const p = catalogFile(agent);
	writeFileSync(
		p,
		JSON.stringify({
			providers: {
				redpill: { baseUrl: "https://api.redpill.example/v1", api: "openai-completions", apiKey: CMD_KEY, headers: { "x-keep": "1" }, models: [{ id: "z-ai/glm-5.3", name: "GLM", reasoning: true, contextWindow: 200000 }, { id: "z-ai/glm-5.3-flash" }] },
				lit: { baseUrl: "https://lit.example/v1", api: "openai-completions", apiKey: LITERAL, models: [{ id: "m1" }] },
				local: { baseUrl: "http://127.0.0.1:8080/v1", api: "openai-completions", apiKey: "none", models: [{ id: "qwen" }] },
			},
		}),
	);
	chmodSync(p, 0o600);
	return p;
}

describe("key references", () => {
	it("tells references from literal keys", () => {
		expect(keyKind(CMD_KEY)).toBe("command");
		expect(keyKind("$REDPILL_KEY")).toBe("env");
		expect(keyKind("${REDPILL_KEY}")).toBe("env");
		expect(keyKind("none")).toBe("placeholder");
		expect(keyKind(LITERAL)).toBe("literal");
		expect(keyKind("abc123def456ghi789")).toBe("literal");
		expect(keyKind("$$literal")).toBe("literal");
		expect(keyKind(undefined)).toBe("none");
		expect(isKeyReference(LITERAL)).toBe(false);
		expect(isKeyReference("$KEY")).toBe(true);
	});
});

describe("atomic JSON writes with backup", () => {
	it("keeps the old file on failure, leaves no temp file, keeps the mode and prunes backups", () => {
		const l = tempLayout();
		const p = join(l.hub, "x.json");
		writeFileSync(p, '{"a":1}\n');
		chmodSync(p, 0o640);
		const big = { n: BigInt(1) };
		expect(() => writeJsonWithBackup(p, big)).toThrow();
		expect(readFileSync(p, "utf8")).toBe('{"a":1}\n');
		expect(readdirSync(l.hub).filter((f) => f.endsWith(".tmp"))).toEqual([]);
		const backup = writeJsonWithBackup(p, { a: 2 })!;
		expect(JSON.parse(readFileSync(p, "utf8"))).toEqual({ a: 2 });
		expect(readFileSync(backup, "utf8")).toContain('"a":1');
		expect(backup).toMatch(/x\.json\.before-gui-\d{8}-\d{6}/);
		expect(statSync(p).mode & 0o777).toBe(0o640);
		expect(statSync(backup).mode & 0o777).toBe(0o640);
		for (let i = 0; i < 4; i++) writeJsonWithBackup(p, { a: 3 + i });
		pruneBackups(p, 2);
		expect(readdirSync(l.hub).filter((f) => f.startsWith("x.json.before-gui-"))).toHaveLength(2);
		// a new file gets 0600 and no backup
		const fresh = join(l.hub, "new.json");
		expect(writeJsonWithBackup(fresh, {})).toBeUndefined();
		expect(statSync(fresh).mode & 0o777).toBe(0o600);
	});
});

describe("model class resolution after a catalog change", () => {
	it("reloads pi's catalog once per change when a class names an unknown model", async () => {
		const l = tempLayout();
		const cat = join(l.agent, "models.json");
		writeFileSync(cat, "{}");
		writeFileSync(join(l.hub, "models.json"), JSON.stringify({ cheap: { provider: "new", model: "m" } }));
		const known = new Set<string>();
		const refresh = vi.fn(async () => void known.add("new/m"));
		const lookup = { getModel: (p: string, id: string) => (known.has(`${p}/${id}`) ? { id } : undefined), refresh };
		const r = await resolveModelClassFresh("cheap", lookup, undefined, undefined, cat);
		expect(r.model).toEqual({ id: "m" });
		expect(refresh).toHaveBeenCalledTimes(1);
		// still missing (another model) and the catalog unchanged: no second reload
		writeFileSync(join(l.hub, "models.json"), JSON.stringify({ cheap: { provider: "new", model: "other" } }));
		const r2 = await resolveModelClassFresh("cheap", lookup, undefined, undefined, cat);
		expect(r2.missing).toBe(true);
		expect(refresh).toHaveBeenCalledTimes(1);
	});
});

describe("hubd model catalog endpoints", () => {
	let close: (() => Promise<void>) | undefined;
	const saved = process.env.PI_CODING_AGENT_DIR;
	afterEach(async () => {
		await close?.();
		close = undefined;
		if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = saved;
	});

	async function start(pi?: { running: boolean; command: (type: string, fields?: Record<string, unknown>) => Promise<unknown> }) {
		const l = tempLayout();
		process.env.PI_CODING_AGENT_DIR = l.agent;
		const g = new GraphStore(":memory:");
		const hubd = createHubd({ graph: g, pi: () => pi as never, token: "t0k3n", staticDir: join(l.root, "no-dist"), restartPi: async () => "no pi", piError: () => "no pi" });
		hubd.attachPi(new EventEmitter() as never);
		await new Promise<void>((r) => hubd.server.listen(0, "127.0.0.1", r));
		const base = `http://127.0.0.1:${(hubd.server.address() as AddressInfo).port}`;
		close = () => new Promise((r) => hubd.server.close(() => r()));
		const call = (path: string, init: RequestInit & { headers?: Record<string, string> } = {}) => fetch(base + path, { ...init, headers: { authorization: "Bearer t0k3n", ...init.headers } });
		const put = (path: string, body: unknown, headers: Record<string, string> = {}) => call(path, { method: "PUT", body: JSON.stringify(body), headers });
		const hubModels = join(l.hub, "models.json");
		writeFileSync(hubModels, JSON.stringify({ strong: { provider: "anthropic", model: "big" }, cheap: { provider: "lit", model: "m1", thinking: "low" }, private: { provider: "redpill", model: "z-ai/glm-5.3" } }));
		const cat = writeCatalog(l.agent);
		return { l, call, put, hubModels, cat };
	}

	it("lists providers and models with class assignments, never a literal key", async () => {
		const { call } = await start();
		const res = await call("/api/models/catalog");
		expect(res.status).toBe(200);
		const text = await res.text();
		expect(text).not.toContain(LITERAL);
		const got = JSON.parse(text);
		expect(got.providers.map((p: { name: string }) => p.name)).toEqual(["redpill", "lit", "local"]);
		const red = got.providers[0];
		expect(red).toMatchObject({ baseUrl: "https://api.redpill.example/v1", api: "openai-completions", keyKind: "command", apiKey: CMD_KEY });
		expect(red.models).toEqual([{ id: "z-ai/glm-5.3", name: "GLM" }, { id: "z-ai/glm-5.3-flash" }]);
		expect(got.providers[1]).toMatchObject({ keyKind: "literal", apiKey: null });
		expect(got.providers[2]).toMatchObject({ keyKind: "placeholder", apiKey: "none" });
		expect(got.classes.cheap).toEqual({ provider: "lit", model: "m1", thinking: "low" });
		expect(got.outside).toEqual(["strong"]);
		expect(got.apis).toContain("anthropic-messages");
		expect(got.levels).toContain("high");
	});

	it("sets a class's provider and model with a backup; the private class also switches the hub", async () => {
		const sent: unknown[] = [];
		const { put, hubModels, l } = await start({ running: true, command: async (type, fields) => void sent.push({ type, ...fields }) });
		const before = readFileSync(hubModels, "utf8");
		const r = await put("/api/models/class-model", { cls: "cheap", provider: "redpill", model: "z-ai/glm-5.3-flash" });
		expect(r.status).toBe(200);
		const body = await r.json();
		expect(body.classes.cheap).toEqual({ provider: "redpill", model: "z-ai/glm-5.3-flash", thinking: "low" });
		expect(JSON.parse(readFileSync(hubModels, "utf8")).cheap).toEqual({ provider: "redpill", model: "z-ai/glm-5.3-flash", thinking: "low" });
		expect(readFileSync(body.backup, "utf8")).toBe(before);
		expect(body.backup.startsWith(join(l.hub, "models.json.before-gui-"))).toBe(true);
		expect(sent).toEqual([]);
		expect((await put("/api/models/class-model", { cls: "private", provider: "redpill", model: "z-ai/glm-5.3-flash" })).status).toBe(200);
		expect(sent).toEqual([{ type: "set_model", provider: "redpill", modelId: "z-ai/glm-5.3-flash" }]);
		// only catalog models, only known classes, same-origin only
		expect((await put("/api/models/class-model", { cls: "cheap", provider: "redpill", model: "nope" })).status).toBe(400);
		expect((await put("/api/models/class-model", { cls: "huge", provider: "redpill", model: "z-ai/glm-5.3" })).status).toBe(400);
		expect((await put("/api/models/class-model", { cls: "cheap", provider: "redpill", model: "z-ai/glm-5.3" }, { origin: "http://evil.example" })).status).toBe(403);
		expect(JSON.parse(readFileSync(hubModels, "utf8")).cheap.model).toBe("z-ai/glm-5.3-flash");
	});

	it("adds and edits providers: references only, metadata kept, atomic with backup", async () => {
		const { put, cat, l } = await start();
		const original = readFileSync(cat, "utf8");
		// a literal key is refused and nothing is written
		const lit = await put("/api/models/provider", { name: "acme", baseUrl: "https://acme.example/v1", api: "openai-completions", apiKey: LITERAL, models: ["a"], create: true });
		expect(lit.status).toBe(400);
		expect(await lit.text()).not.toContain(LITERAL);
		expect(readFileSync(cat, "utf8")).toBe(original);
		expect((await put("/api/models/provider", { name: "bad name", baseUrl: "https://x/v1", api: "openai-completions", apiKey: "$K", models: ["a"], create: true })).status).toBe(400);
		expect((await put("/api/models/provider", { name: "acme", baseUrl: "ftp://x", api: "openai-completions", apiKey: "$K", models: ["a"], create: true })).status).toBe(400);
		expect((await put("/api/models/provider", { name: "acme", baseUrl: "https://u:p@x/v1", api: "openai-completions", apiKey: "$K", models: ["a"], create: true })).status).toBe(400);
		expect((await put("/api/models/provider", { name: "acme", baseUrl: "https://x/v1", api: "weird", apiKey: "$K", models: ["a"], create: true })).status).toBe(400);
		expect((await put("/api/models/provider", { name: "acme", baseUrl: "https://x/v1", api: "openai-completions", models: ["a"], create: true })).status).toBe(400);
		expect((await put("/api/models/provider", { name: "redpill", baseUrl: "https://x/v1", api: "openai-completions", apiKey: "$K", models: ["a"], create: true })).status).toBe(400);
		expect((await put("/api/models/provider", { name: "ghost", baseUrl: "https://x/v1", api: "openai-completions", models: ["a"], create: false })).status).toBe(400);
		expect(readFileSync(cat, "utf8")).toBe(original);

		const created = await put("/api/models/provider", { name: "acme", baseUrl: "https://acme.example/v1/", api: "anthropic-messages", apiKey: "${ACME_KEY}", models: ["a", " b ", "a", ""], create: true });
		expect(created.status).toBe(200);
		const cb = await created.json();
		expect(cb.saved).toBe("acme");
		expect(readFileSync(cb.backup, "utf8")).toBe(original);
		const raw1 = JSON.parse(readFileSync(cat, "utf8"));
		expect(raw1.providers.acme).toEqual({ baseUrl: "https://acme.example/v1", api: "anthropic-messages", apiKey: "${ACME_KEY}", models: [{ id: "a" }, { id: "b" }] });
		expect(raw1.providers.lit.apiKey).toBe(LITERAL); // untouched
		expect(statSync(cat).mode & 0o777).toBe(0o600);

		// edit redpill without a key: key, headers and kept models' metadata stay; a new model is added
		const edited = await put("/api/models/provider", { name: "redpill", baseUrl: "https://api.redpill.example/v1", api: "openai-completions", models: ["z-ai/glm-5.3", "new/model"], create: false });
		expect(edited.status).toBe(200);
		const eb = await edited.json();
		const red = JSON.parse(readFileSync(cat, "utf8")).providers.redpill;
		expect(red.apiKey).toBe(CMD_KEY);
		expect(red.headers).toEqual({ "x-keep": "1" });
		expect(red.models).toEqual([{ id: "z-ai/glm-5.3", name: "GLM", reasoning: true, contextWindow: 200000 }, { id: "new/model" }]);
		expect(eb.note).toBeUndefined();
		// dropping the model the private class uses is allowed but reported
		const dropped = await (await put("/api/models/provider", { name: "redpill", baseUrl: "https://api.redpill.example/v1", api: "openai-completions", models: ["new/model"], create: false })).json();
		expect(dropped.note).toMatch(/private \(z-ai\/glm-5\.3\)/);
		expect(readdirSync(l.agent).filter((f) => f.endsWith(".tmp"))).toEqual([]);
		expect(readdirSync(l.agent).filter((f) => f.startsWith("models.json.before-gui-")).length).toBeGreaterThanOrEqual(3);
	});

	it("refuses to overwrite a catalog it cannot parse", async () => {
		const { put, cat } = await start();
		writeFileSync(cat, "{ broken");
		expect((await put("/api/models/provider", { name: "acme", baseUrl: "https://x/v1", api: "openai-completions", apiKey: "$K", models: ["a"], create: true })).status).toBe(400);
		expect(readFileSync(cat, "utf8")).toBe("{ broken");
	});

	describe("model discovery (optional)", () => {
		let srv: Server | undefined;
		beforeEach(() => {
			srv = undefined;
		});
		afterEach(async () => {
			if (srv) await new Promise((r) => srv!.close(() => r(undefined)));
		});

		it("lists models from an OpenAI-style /models endpoint and degrades on auth errors, without sending a key", async () => {
			const seen: (string | undefined)[] = [];
			srv = createServer((req, res) => {
				seen.push(req.headers.authorization);
				if (req.url === "/open/v1/models") return res.end(JSON.stringify({ data: [{ id: "b" }, { id: "a" }, { id: "a" }] }));
				res.writeHead(401).end("{}");
			});
			await new Promise<void>((r) => srv!.listen(0, "127.0.0.1", r));
			const port = (srv.address() as AddressInfo).port;
			const { call } = await start();
			const post = (baseUrl: string) => call("/api/models/discover", { method: "POST", body: JSON.stringify({ baseUrl }) });
			expect(await (await post(`http://127.0.0.1:${port}/open/v1`)).json()).toEqual({ ok: true, models: ["a", "b"] });
			const denied = await (await post(`http://127.0.0.1:${port}/closed/v1`)).json();
			expect(denied.ok).toBe(false);
			expect(denied.reason).toMatch(/needs a key/);
			expect(seen).toEqual([undefined, undefined]);
			expect((await post("not a url")).status).toBe(400);
		});
	});

	it("never touches auth.json", async () => {
		const { call, put, l } = await start();
		await call("/api/models/catalog");
		await put("/api/models/class-model", { cls: "cheap", provider: "local", model: "qwen" });
		expect(existsSync(join(l.agent, "auth.json"))).toBe(false);
	});
});
