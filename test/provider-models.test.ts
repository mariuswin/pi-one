import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GraphStore } from "../core/graph/store.ts";
import { clearKeyCache, fetchModelList, ProviderModelCache, resolveValue } from "../core/runtime/provider-models.ts";
import { createHubd } from "../hubd/server.ts";
import { tempLayout } from "./helpers.ts";

const SECRET = "sk-test-SECRET-0123456789";
const LITERAL = "sk-literal-0123456789abcdef";

type Seen = { url: string; headers: Record<string, string> };

/** A fake fetch answering by URL; records URL and headers of each request. */
function fakeFetch(routes: Record<string, unknown | ((url: string) => Response)>) {
	const seen: Seen[] = [];
	const f = vi.fn(async (url: string, init: RequestInit) => {
		seen.push({ url, headers: { ...(init.headers as Record<string, string>) } });
		const hit = Object.entries(routes).find(([k]) => url.startsWith(k));
		if (!hit) return new Response("{}", { status: 404 });
		return typeof hit[1] === "function" ? (hit[1] as (u: string) => Response)(url) : new Response(JSON.stringify(hit[1]));
	});
	return { f: f as unknown as typeof fetch, seen, calls: () => f.mock.calls.length };
}

beforeEach(() => clearKeyCache());

describe("key and header values resolve like pi resolves them", () => {
	it("runs a !command, interpolates $NAME / ${NAME}, keeps escapes and literals", async () => {
		const run = vi.fn(async () => `${SECRET}\n`);
		expect(await resolveValue("!app-secret get REDPILL", {}, { run })).toBe(SECRET);
		expect(run).toHaveBeenCalledWith("app-secret get REDPILL");
		// cached: the command runs once (it may prompt a secret manager), fresh runs it again
		await resolveValue("!app-secret get REDPILL", {}, { run });
		expect(run).toHaveBeenCalledTimes(1);
		await resolveValue("!app-secret get REDPILL", {}, { run, fresh: true });
		expect(run).toHaveBeenCalledTimes(2);
		expect(await resolveValue("$KEY", { KEY: "k1" })).toBe("k1");
		expect(await resolveValue("Bearer ${KEY}", { KEY: "k1" })).toBe("Bearer k1");
		expect(await resolveValue("a$$b$!c", {})).toBe("a$b!c");
		expect(await resolveValue("$MISSING", {})).toBeUndefined();
		expect(await resolveValue(LITERAL, {})).toBe(LITERAL);
		expect(await resolveValue(undefined, {})).toBeUndefined();
	});

	it("never puts a failed command's output into the error", async () => {
		await expect(resolveValue("!sh -c 'echo sk-oops-123; echo sk-err-456 >&2; exit 3'", process.env)).rejects.toThrow(/^The key command failed \(exit 3\)\.$/);
	});
});

describe("model list per API type", () => {
	it("OpenAI style (OpenAI, OpenRouter …): GET <base>/models with a Bearer key, context length kept", async () => {
		const { f, seen } = fakeFetch({ "https://openrouter.ai/api/v1/models": { data: [{ id: "z/b", name: "B", context_length: 200000, top_provider: { max_completion_tokens: 8000 } }, { id: "a/a" }, { id: "a/a" }, { id: "bad id" }] } });
		const list = await fetchModelList({ baseUrl: "https://openrouter.ai/api/v1/", api: "openai-completions", key: SECRET }, { fetch: f });
		expect(list).toEqual([{ id: "a/a" }, { id: "z/b", name: "B", contextWindow: 200000, maxTokens: 8000 }]);
		expect(seen[0]!.headers.authorization).toBe(`Bearer ${SECRET}`);
	});

	it("Anthropic: GET <base>/v1/models with x-api-key and anthropic-version, following pages", async () => {
		const { f, seen } = fakeFetch({
			"https://api.anthropic.com/v1/models?limit=1000&after_id=m2": { data: [{ id: "m3" }], has_more: false },
			"https://api.anthropic.com/v1/models?limit=1000": { data: [{ id: "m1", display_name: "One", max_input_tokens: 200000 }, { id: "m2" }], has_more: true, last_id: "m2" },
		});
		const list = await fetchModelList({ baseUrl: "https://api.anthropic.com", api: "anthropic-messages", key: SECRET }, { fetch: f });
		expect(list.map((m) => m.id)).toEqual(["m1", "m2", "m3"]);
		expect(list[0]).toEqual({ id: "m1", name: "One", contextWindow: 200000 });
		expect(seen[0]!.headers["x-api-key"]).toBe(SECRET);
		expect(seen[0]!.headers["anthropic-version"]).toBe("2023-06-01");
		expect(seen[0]!.headers.authorization).toBeUndefined();
		// a base URL that already ends in /v1 is not doubled
		const g = fakeFetch({ "https://gw.example/v1/models": { data: [{ id: "x" }] } });
		expect((await fetchModelList({ baseUrl: "https://gw.example/v1", api: "anthropic-messages" }, { fetch: g.f })).map((m) => m.id)).toEqual(["x"]);
	});

	it("Google: models.list with x-goog-api-key, only generateContent models, without the models/ prefix", async () => {
		const base = "https://generativelanguage.googleapis.com/v1beta";
		const { f, seen } = fakeFetch({
			[`${base}/models?pageSize=1000&pageToken=p2`]: { models: [{ name: "models/gemini-b", supportedGenerationMethods: ["generateContent"] }] },
			[`${base}/models?pageSize=1000`]: { models: [{ name: "models/gemini-a", displayName: "A", inputTokenLimit: 1000000, outputTokenLimit: 65536, supportedGenerationMethods: ["generateContent", "countTokens"] }, { name: "models/embedding-1", supportedGenerationMethods: ["embedContent"] }], nextPageToken: "p2" },
		});
		const list = await fetchModelList({ baseUrl: base, api: "google-generative-ai", key: SECRET }, { fetch: f });
		expect(list).toEqual([{ id: "gemini-a", name: "A", contextWindow: 1000000, maxTokens: 65536 }, { id: "gemini-b" }]);
		expect(seen[0]!.headers["x-goog-api-key"]).toBe(SECRET);
		expect(seen.every((s) => !s.url.includes(SECRET))).toBe(true);
	});

	it("errors name the URL and status only", async () => {
		const { f } = fakeFetch({ "https://x.example/v1/models": () => new Response(JSON.stringify({ error: `Incorrect API key ${SECRET}` }), { status: 401 }) });
		const e = await fetchModelList({ baseUrl: "https://x.example/v1", api: "openai-completions", key: SECRET }, { fetch: f }).catch((x: Error) => x);
		expect((e as Error).message).toMatch(/refused the key \(401\)/);
		expect((e as Error).message).not.toContain(SECRET);
		await expect(fetchModelList({ baseUrl: "https://x", api: "bedrock-converse-stream" })).rejects.toThrow(/No models endpoint/);
	});
});

describe("provider model cache (hubd's lifetime)", () => {
	function catalog(dir: string, providers: Record<string, unknown>) {
		const p = join(dir, "models.json");
		writeFileSync(p, JSON.stringify({ providers }));
		chmodSync(p, 0o600);
		return p;
	}

	it("fetches once, serves the cache, refetches on refresh and shares one fetch between concurrent requests", async () => {
		const l = tempLayout();
		const path = catalog(l.agent, { redpill: { baseUrl: "https://api.redpill.example/v1", api: "openai-completions", apiKey: "!app-secret get REDPILL", models: [{ id: "old" }] } });
		const { f, seen, calls } = fakeFetch({ "https://api.redpill.example/v1/models": { data: [{ id: "new-1" }, { id: "new-2" }] } });
		const run = vi.fn(async () => SECRET);
		const cache = new ProviderModelCache({ path, fetch: f, run });
		const [a, b] = await Promise.all([cache.get("redpill"), cache.get("redpill")]);
		expect(a).toMatchObject({ source: "live", fetchable: true, models: [{ id: "new-1" }, { id: "new-2" }] });
		expect(b.models).toEqual(a.models);
		expect(calls()).toBe(1);
		expect(seen[0]!.headers.authorization).toBe(`Bearer ${SECRET}`);
		expect(JSON.stringify(a)).not.toContain(SECRET);
		await cache.get("redpill");
		expect(calls()).toBe(1);
		await cache.get("redpill", true);
		expect(calls()).toBe(2);
		expect(cache.known("redpill")?.map((m) => m.id)).toEqual(["new-1", "new-2"]);
		// an edited provider (another key reference) is fetched anew
		catalog(l.agent, { redpill: { baseUrl: "https://api.redpill.example/v1", api: "openai-completions", apiKey: "$OTHER", models: [] } });
		await cache.get("redpill");
		expect(calls()).toBe(3);
	});

	it("falls back to the saved list (marked) when the fetch fails or there is no endpoint", async () => {
		const l = tempLayout();
		const path = catalog(l.agent, {
			down: { baseUrl: "https://down.example/v1", api: "openai-completions", apiKey: "none", models: [{ id: "saved-1", name: "Saved" }] },
			empty: { baseUrl: "https://down.example/v1", api: "openai-completions", apiKey: "none", models: [] },
			aws: { baseUrl: "https://bedrock.example", api: "bedrock-converse-stream", apiKey: "$K", models: [{ id: "b1" }] },
			anthropic: { apiKey: "$ANTHROPIC_KEY" },
		});
		const { f, seen } = fakeFetch({ "https://down.example": () => new Response("x", { status: 503 }), "https://api.anthropic.com/v1/models": { data: [{ id: "claude-x" }] } });
		const cache = new ProviderModelCache({ path, fetch: f, env: { ANTHROPIC_KEY: SECRET } });
		expect(await cache.get("down")).toMatchObject({ source: "saved", fetchable: true, models: [{ id: "saved-1", name: "Saved" }], error: expect.stringMatching(/answered 503/) });
		expect(await cache.get("empty")).toMatchObject({ source: "none", fetchable: true, models: [] });
		expect(await cache.get("aws")).toMatchObject({ source: "saved", fetchable: false, models: [{ id: "b1" }] });
		// a built-in provider overridden only for its key: pi's base URL and API
		expect(await cache.get("anthropic")).toMatchObject({ source: "live", models: [{ id: "claude-x" }] });
		expect(seen.find((s) => s.url.startsWith("https://api.anthropic.com"))?.headers["x-api-key"]).toBe(SECRET);
		await expect(cache.get("nope")).rejects.toThrow(/No provider/);
	});
});

describe("hubd: provider model lists and assigning a live model", () => {
	let close: (() => Promise<void>) | undefined;
	afterEach(async () => {
		await close?.();
		close = undefined;
		delete process.env.PI_CODING_AGENT_DIR;
	});

	async function start(routes: Record<string, unknown | ((url: string) => Response)>) {
		const l = tempLayout();
		process.env.PI_CODING_AGENT_DIR = l.agent;
		const cat = join(l.agent, "models.json");
		writeFileSync(cat, JSON.stringify({ providers: { redpill: { baseUrl: "https://api.redpill.example/v1", api: "openai-completions", apiKey: "!app-secret get REDPILL", models: [{ id: "old", reasoning: true }] }, lit: { baseUrl: "https://lit.example/v1", api: "openai-completions", apiKey: LITERAL, models: [{ id: "m1" }] } } }));
		writeFileSync(join(l.hub, "models.json"), JSON.stringify({ private: { provider: "redpill", model: "old" } }));
		const fake = fakeFetch(routes);
		const providerModels = new ProviderModelCache({ fetch: fake.f, run: async () => SECRET });
		const hubd = createHubd({ graph: new GraphStore(":memory:"), pi: () => undefined, token: "t0k3n", staticDir: join(l.root, "no-dist"), restartPi: async () => "no pi", piError: () => "no pi", providerModels });
		hubd.attachPi(new EventEmitter() as never);
		await new Promise<void>((r) => hubd.server.listen(0, "127.0.0.1", r));
		const base = `http://127.0.0.1:${(hubd.server.address() as AddressInfo).port}`;
		close = () => new Promise((r) => hubd.server.close(() => r()));
		const call = (path: string, init: RequestInit = {}) => fetch(base + path, { ...init, headers: { authorization: "Bearer t0k3n" } });
		return { l, cat, call, fake };
	}

	it("serves the live list without the key, caches it and refetches on refresh=1", async () => {
		const { call, fake } = await start({ "https://api.redpill.example/v1/models": { data: [{ id: "new-1" }, { id: "old" }] }, "https://lit.example": () => new Response("", { status: 500 }) });
		const res = await call("/api/models/provider-models?provider=redpill");
		const text = await res.text();
		expect(res.status).toBe(200);
		expect(text).not.toContain(SECRET);
		expect(JSON.parse(text)).toMatchObject({ provider: "redpill", source: "live", models: [{ id: "new-1" }, { id: "old" }] });
		await call("/api/models/provider-models?provider=redpill");
		expect(fake.calls()).toBe(1);
		await call("/api/models/provider-models?provider=redpill&refresh=1");
		expect(fake.calls()).toBe(2);
		// a literal key is used by hubd but never sent back
		const lit = await (await call("/api/models/provider-models?provider=lit")).text();
		expect(lit).not.toContain(LITERAL);
		expect(JSON.parse(lit)).toMatchObject({ source: "saved", models: [{ id: "m1" }] });
		expect(fake.seen.find((s) => s.url.startsWith("https://lit.example"))?.headers.authorization).toBe(`Bearer ${LITERAL}`);
		expect((await call("/api/models/provider-models?provider=nope")).status).toBe(404);
		// unauthenticated: refused
		expect((await fetch(res.url)).status).toBe(401);
	});

	it("adds a model from the live list to models.json when a class is set to it", async () => {
		const { call, cat } = await start({ "https://api.redpill.example/v1/models": { data: [{ id: "new-1", name: "New One", context_length: 131072 }, { id: "old" }] } });
		const put = (body: unknown) => call("/api/models/class-model", { method: "PUT", body: JSON.stringify(body) });
		// not fetched yet: unknown model is refused
		expect((await put({ cls: "cheap", provider: "redpill", model: "new-1" })).status).toBe(400);
		await call("/api/models/provider-models?provider=redpill");
		const r = await put({ cls: "cheap", provider: "redpill", model: "new-1" });
		expect(r.status).toBe(200);
		const body = await r.json();
		expect(body.classes.cheap).toMatchObject({ provider: "redpill", model: "new-1" });
		expect(body.note).toMatch(/Added new-1 to redpill/);
		expect(body.outside).not.toContain("cheap");
		const models = JSON.parse(readFileSync(cat, "utf8")).providers.redpill.models;
		expect(models).toEqual([{ id: "old", reasoning: true }, { id: "new-1", name: "New One", contextWindow: 131072 }]);
		// a model the provider did not list is still refused
		expect((await put({ cls: "cheap", provider: "redpill", model: "made-up" })).status).toBe(400);
	});
});
