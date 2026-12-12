import { afterEach, describe, expect, it, vi } from "vitest";
import { api, ApiError } from "../gui/src/api.ts";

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
		expect(calls).toEqual([
			{ path: "/api/models/catalog", method: "GET", body: undefined },
			{ path: "/api/models/class-model", method: "PUT", body: { cls: "cheap", provider: "redpill", model: "z-ai/glm-5.3" } },
			{ path: "/api/models/provider", method: "PUT", body: { name: "redpill", baseUrl: "https://x/v1", api: "openai-completions", apiKey: "$KEY", models: ["a"], create: false } },
			{ path: "/api/models/discover", method: "POST", body: { baseUrl: "https://x/v1" } },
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
