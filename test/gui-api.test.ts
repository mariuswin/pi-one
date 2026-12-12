import { afterEach, describe, expect, it, vi } from "vitest";
import { api, ApiError } from "../gui/src/api.ts";
import { composerClass, modelButton, shortModel } from "../gui/src/model-label.ts";

/** The GUI's REST client for the model catalog: method, path and body of each call. */
describe("gui api client: models catalog", () => {
	afterEach(() => vi.unstubAllGlobals());

	function stub(status = 200, body: unknown = {}) {
		const calls: { path: string; method: string; body: unknown }[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (path: string, init: RequestInit) => {
				calls.push({ path, method: String(init.method), body: init.body ? JSON.parse(String(init.body)) : undefined });
				return new Response(JSON.stringify(body), { status });
			}),
		);
		return calls;
	}

	it("sends the catalog calls to hubd", async () => {
		const calls = stub(200, { providers: [] });
		expect(await api.catalog()).toEqual({ providers: [] });
		await api.assignClassModel("cheap", "redpill", "z-ai/glm-5.3");
		await api.saveProvider({ name: "redpill", baseUrl: "https://x/v1", api: "openai-completions", apiKey: "$KEY", models: ["a"], create: false });
		await api.discoverModels("https://x/v1");
		await api.providerModels("red pill");
		await api.providerModels("redpill", true);
		expect(calls).toEqual([
			{ path: "/api/models/catalog", method: "GET", body: undefined },
			{ path: "/api/models/class-model", method: "PUT", body: { cls: "cheap", provider: "redpill", model: "z-ai/glm-5.3" } },
			{ path: "/api/models/provider", method: "PUT", body: { name: "redpill", baseUrl: "https://x/v1", api: "openai-completions", apiKey: "$KEY", models: ["a"], create: false } },
			{ path: "/api/models/discover", method: "POST", body: { baseUrl: "https://x/v1" } },
			{ path: "/api/models/provider-models?provider=red%20pill", method: "GET", body: undefined },
			{ path: "/api/models/provider-models?provider=redpill&refresh=1", method: "GET", body: undefined },
		]);
	});

	it("turns hubd errors into ApiError with the server's message", async () => {
		stub(400, { error: "The key must be a reference" });
		const e = await api.saveProvider({ name: "a", baseUrl: "https://x", api: "openai-completions", models: ["m"], create: true }).catch((x: unknown) => x);
		expect(e).toBeInstanceOf(ApiError);
		expect((e as ApiError).status).toBe(400);
		expect((e as ApiError).message).toMatch(/reference/);
	});
});

describe("composer model name (opens the Models dialog at its class)", () => {
	const entry = { provider: "redpill", model: "big-1", thinking: null };

	it("picks the class the composer runs on: private for the hub and private nodes", () => {
		expect(composerClass()).toBe("private");
		expect(composerClass({ private: true, modelClass: "strong" })).toBe("private");
		expect(composerClass({ private: false, modelClass: "cheap" })).toBe("cheap");
	});

	it("labels the button with the model, the hub with the model its session reports", () => {
		expect(modelButton("medium", entry, { node: { private: false, slug: "n" } }).label).toBe("redpill/big-1");
		expect(modelButton("private", entry, { node: { private: true, slug: "n" } }).label).toBe("🔒 redpill/big-1");
		expect(modelButton("private", entry, { hubModel: "local/small" }).label).toBe("local/small");
		expect(modelButton("private", entry).label).toBe("redpill/big-1");
		expect(modelButton("cheap", undefined, { node: { private: false, slug: "n" } }).label).toBe("not set");
		expect(shortModel(undefined)).toBe("not set");
	});

	it("says in the title which class a click opens", () => {
		const t = modelButton("strong", entry, { node: { private: false, slug: "plan" } }).title;
		expect(t).toContain("plan");
		expect(t).toContain("strong class");
		expect(t).toMatch(/Click to choose/);
	});
});
