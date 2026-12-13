import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { GraphStore } from "../core/graph/store.ts";
import { loadHarnesses } from "../core/harness/registry.ts";
import { createHubd } from "../hubd/server.ts";
import { tempLayout } from "./helpers.ts";

describe("harnesses", () => {
	it("is Claude Code", () => {
		expect(loadHarnesses().list.map((h) => h.id)).toEqual(["claude"]);
	});
});

describe("hubd: harness list", () => {
	let close: (() => Promise<void>) | undefined;
	afterEach(async () => {
		await close?.();
		close = undefined;
	});

	it("lists Claude Code with what is missing", async () => {
		const l = tempLayout();
		const hubd = createHubd({ graph: new GraphStore(":memory:"), pi: () => undefined, token: "t0k3n", staticDir: join(l.root, "no-dist"), restartPi: async () => "no pi", piError: () => "no pi" });
		hubd.attachPi(new EventEmitter() as never);
		await new Promise<void>((r) => hubd.server.listen(0, "127.0.0.1", r));
		close = () => new Promise((r) => hubd.server.close(() => r()));
		const res = await fetch(`http://127.0.0.1:${(hubd.server.address() as AddressInfo).port}/api/harnesses`, { headers: { authorization: "Bearer t0k3n" } });
		const body = (await res.json()) as { harnesses: { id: string; label: string }[]; errors: string[] };
		expect(body.harnesses.map((h) => [h.id, h.label])).toEqual([["claude", "Claude Code"]]);
		expect(body.errors).toEqual([]);
	});
});
