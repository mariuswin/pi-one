import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { GraphStore } from "../core/graph/store.ts";
import { api, configureApi, socketUrl } from "../gui/src/api.ts";
import { parsePathRef } from "../gui/src/host.ts";
import { createHubd, isWebviewOrigin } from "../hubd/server.ts";
import { cleanEnv, logTail, spawnFirst } from "../vscode/src/autostart.ts";
import { chatHtml, missingHtml, pageIsStale, parseStartLink, readHubdState, resolveChatPath, startCandidates } from "../vscode/src/hub.ts";
import { tempLayout } from "./helpers.ts";

const WV = "vscode-webview://1abc2def3ghi";

describe("hubd for the VS Code webview", () => {
	let close: (() => Promise<void>) | undefined;
	afterEach(async () => {
		await close?.();
		close = undefined;
	});

	async function start() {
		const l = tempLayout();
		const g = new GraphStore(":memory:");
		const proj = join(l.work, "proj");
		mkdirSync(proj, { recursive: true });
		writeFileSync(join(proj, "pic.png"), "png");
		g.createNode({ kind: "coding", title: "Proj", cwd: proj });
		const sent: unknown[] = [];
		const pi = { running: true, command: async (type: string, fields?: Record<string, unknown>) => (sent.push({ type, ...fields }), { ok: true }) };
		const hubd = createHubd({ graph: g, pi: () => pi as never, token: "t0k3n", staticDir: join(l.root, "no-dist"), restartPi: async () => undefined, piError: () => undefined });
		hubd.attachPi(new EventEmitter() as never);
		await new Promise<void>((r) => hubd.server.listen(0, "127.0.0.1", r));
		const port = (hubd.server.address() as AddressInfo).port;
		close = () => new Promise((r) => hubd.server.close(() => r()));
		return { base: `http://127.0.0.1:${port}`, port, proj, sent, hubd };
	}

	it("knows the webview origin", () => {
		expect(isWebviewOrigin(WV)).toBe(true);
		expect(isWebviewOrigin("http://evil.example")).toBe(false);
		expect(isWebviewOrigin("vscode-webview://x/../evil")).toBe(false);
		expect(isWebviewOrigin(undefined)).toBe(false);
	});

	it("answers the preflight and token requests from the webview origin, with CORS headers only for it", async () => {
		const { base, sent } = await start();
		const pre = await fetch(`${base}/api/hub/prompt`, { method: "OPTIONS", headers: { origin: WV, "access-control-request-method": "POST", "access-control-request-headers": "authorization, content-type" } });
		expect(pre.status).toBe(204);
		expect(pre.headers.get("access-control-allow-origin")).toBe(WV);
		expect(pre.headers.get("access-control-allow-headers")).toMatch(/authorization/);
		// without a token: refused, even from the webview
		expect((await fetch(`${base}/api/graph`, { headers: { origin: WV } })).status).toBe(401);
		const post = await fetch(`${base}/api/hub/prompt`, { method: "POST", headers: { origin: WV, authorization: "Bearer t0k3n", "content-type": "application/json" }, body: JSON.stringify({ text: "hi" }) });
		expect(post.status).toBe(200);
		expect(post.headers.get("access-control-allow-origin")).toBe(WV);
		expect(sent).toEqual([{ type: "prompt", message: "hi" }]);
		// other origins: no CORS headers, writes refused as before
		const evil = await fetch(`${base}/api/hub/prompt`, { method: "POST", headers: { origin: "http://evil.example", authorization: "Bearer t0k3n" }, body: "{}" });
		expect(evil.status).toBe(403);
		expect(evil.headers.get("access-control-allow-origin")).toBeNull();
		// ?access_token= only for assets, not for the API
		expect((await fetch(`${base}/api/graph?access_token=t0k3n`)).status).toBe(401);
	});

	it("takes the token in the query for images and the WebSocket", async () => {
		const { base, port, proj } = await start();
		const img = await fetch(`${base}/api/asset?path=${encodeURIComponent(join(proj, "pic.png"))}&access_token=t0k3n`);
		expect(img.status).toBe(200);
		expect((await fetch(`${base}/api/asset?path=${encodeURIComponent(join(proj, "pic.png"))}&access_token=wrong`)).status).toBe(401);
		const open = (url: string, origin: string) =>
			new Promise<boolean>((resolve) => {
				const ws = new WebSocket(url, { headers: { origin } });
				ws.on("open", () => (ws.close(), resolve(true)));
				ws.on("error", () => resolve(false));
			});
		expect(await open(`ws://127.0.0.1:${port}/ws?access_token=t0k3n`, WV)).toBe(true);
		expect(await open(`ws://127.0.0.1:${port}/ws?access_token=nope`, WV)).toBe(false);
		expect(await open(`ws://127.0.0.1:${port}/ws?access_token=t0k3n`, "http://evil.example")).toBe(false);
	});

	it("keeps the cookie flow of the browser and the app", async () => {
		const { base } = await start();
		const link = await fetch(`${base}/?token=t0k3n`, { redirect: "manual" });
		const cookie = link.headers.get("set-cookie")!.split(";")[0]!;
		const r = await fetch(`${base}/api/state`, { headers: { cookie } });
		expect(r.status).toBe(200);
		expect(r.headers.get("access-control-allow-origin")).toBeNull();
	});
});

describe("gui api client with an explicit hub", () => {
	afterEach(() => {
		configureApi({ base: "" });
		vi.unstubAllGlobals();
	});

	it("sends base URL and Bearer token when configured, and stays relative otherwise", async () => {
		const seen: { url: string; init: RequestInit }[] = [];
		vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => (seen.push({ url, init }), new Response("{}"))));
		await api.graph();
		expect(seen[0]!.url).toBe("/api/graph");
		expect(seen[0]!.init.credentials).toBe("same-origin");
		expect(seen[0]!.init.headers).toBeUndefined();
		configureApi({ base: "http://127.0.0.1:4000/", token: "t k" });
		await api.prompt("hi");
		expect(seen[1]!.url).toBe("http://127.0.0.1:4000/api/hub/prompt");
		expect(seen[1]!.init.credentials).toBe("omit");
		expect(seen[1]!.init.headers).toEqual({ "content-type": "application/json", authorization: "Bearer t k" });
		expect(api.assetUrl("/a b.png")).toBe("http://127.0.0.1:4000/api/asset?path=%2Fa%20b.png&access_token=t%20k");
		expect(socketUrl()).toBe("ws://127.0.0.1:4000/ws?access_token=t%20k");
	});
});

describe("chat paths", () => {
	it("recognises file paths the way agents write them", () => {
		expect(parsePathRef("/home/u/p/src/a.ts:12")).toEqual({ path: "/home/u/p/src/a.ts", line: 12 });
		expect(parsePathRef("src/a.ts")).toEqual({ path: "src/a.ts" });
		expect(parsePathRef("./README.md")).toEqual({ path: "./README.md" });
		expect(parsePathRef("~/notes/x.md:3:1")).toEqual({ path: "~/notes/x.md", line: 3 });
		expect(parsePathRef("package.json")).toEqual({ path: "package.json" });
		for (const no of ["npm run check", "1.5", "useState", "https://x.org/a.ts", "a && b", ""]) expect(parsePathRef(no)).toBeUndefined();
	});

	it("resolves them against the node folder, then the workspace", () => {
		expect(resolveChatPath("src/a.ts", "/w/node", "/ws")).toBe("/w/node/src/a.ts");
		expect(resolveChatPath("src/a.ts", null, "/ws")).toBe("/ws/src/a.ts");
		expect(resolveChatPath("/abs/x", "/w", "/ws")).toBe("/abs/x");
		expect(resolveChatPath("file:///abs/x", null, undefined)).toBe("/abs/x");
		expect(resolveChatPath("~/x", null, undefined)).toMatch(/\/x$/);
	});
});

describe("vscode extension helpers", () => {
	it("parses hubd's start link, loopback only", () => {
		expect(parseStartLink("http://127.0.0.1:41367/?token=abc")).toEqual({ base: "http://127.0.0.1:41367", token: "abc" });
		expect(parseStartLink("http://evil.example:1/?token=abc")).toBeUndefined();
		expect(parseStartLink("http://127.0.0.1:1/")).toBeUndefined();
		expect(parseStartLink("nonsense")).toBeUndefined();
	});

	it("tells a chat page built for an old hub from a current one", () => {
		const hub = { base: "http://127.0.0.1:5", token: "new" };
		expect(pageIsStale({ base: "http://127.0.0.1:5", token: "new" }, hub)).toBe(false);
		expect(pageIsStale({ base: "http://127.0.0.1:5", token: "old" }, hub)).toBe(true); // same port, restarted
		expect(pageIsStale({ base: "http://127.0.0.1:4", token: "new" }, hub)).toBe(true); // new port
		expect(pageIsStale({ base: "http://127.0.0.1:5", token: "new" }, undefined)).toBe(true); // hubd gone
		expect(pageIsStale({}, hub)).toBe(true);
	});

	it("finds a running hubd through hubd.json and ignores a dead one", () => {
		const l = tempLayout();
		writeFileSync(join(l.hub, "hubd.json"), JSON.stringify({ pid: process.pid, port: 5, url: "http://127.0.0.1:5/?token=tt" }));
		expect(readHubdState(l.hub)).toEqual({ base: "http://127.0.0.1:5", token: "tt" });
		writeFileSync(join(l.hub, "hubd.json"), JSON.stringify({ pid: 2 ** 22 + 1, port: 5, url: "http://127.0.0.1:5/?token=tt" }));
		expect(readHubdState(l.hub)).toBeUndefined();
	});

	it("builds a page whose CSP allows only the extension's scripts and that hubd", () => {
		const html = chatHtml({ hub: { base: "http://127.0.0.1:5", token: 'a"b' }, cspSource: "https://file+.vscode-resource.vscode-cdn.net", scriptUri: "https://r/webview.js", styleUri: "https://r/webview.css", nonce: "N0" });
		expect(html).toContain("connect-src http://127.0.0.1:5 ws://127.0.0.1:5");
		expect(html).toContain("script-src https://file+.vscode-resource.vscode-cdn.net 'nonce-N0'");
		expect(html).toContain('data-token="a&quot;b"');
		expect(html).not.toContain("unsafe-eval");
		expect(html).toContain("<title>pi-one</title>");
		const graph = chatHtml({ hub: { base: "http://127.0.0.1:5", token: "t" }, cspSource: "c", scriptUri: "https://r/graph.js", styleUri: "https://r/webview.css", nonce: "N1", title: "pi-one: <Graph>" });
		expect(graph).toContain('src="https://r/graph.js"');
		expect(graph).toContain("<title>pi-one: &lt;Graph&gt;</title>");
	});

	it("declares every command the extension registers, the graph panel and an entry per panel", () => {
		const manifest = JSON.parse(readFileSync(join(import.meta.dirname, "../vscode/package.json"), "utf8"));
		const src = readFileSync(join(import.meta.dirname, "../vscode/src/extension.ts"), "utf8");
		const registered = [...src.matchAll(/registerCommand\("([^"]+)"/g)].map((m) => m[1]).sort();
		expect(registered).toEqual(["piOne.openChat", "piOne.openGraph", "piOne.openNode"]);
		expect(manifest.contributes.commands.map((c: { command: string }) => c.command).sort()).toEqual(registered);
		expect(manifest.contributes.commands.find((c: { command: string }) => c.command === "piOne.openGraph")).toMatchObject({ title: "Open Graph View", category: "pi-one" });
		expect(manifest.activationEvents).toEqual(expect.arrayContaining(["onWebviewPanel:piOne.chat", "onWebviewPanel:piOne.graph"]));
		// the webview bundle has one entry per panel kind, named as the extension links them
		const vite = readFileSync(join(import.meta.dirname, "../gui/vite.webview.config.ts"), "utf8");
		expect(vite).toContain('input: { webview: "src/webview.tsx", graph: "src/graphview.tsx" }');
		expect(src).toContain('script: "webview.js"');
		expect(src).toContain('script: "graph.js"');
	});
});

describe("vscode extension: starting hubd", () => {
	function bin(dir: string, name: string, script = "#!/bin/sh\nexit 0\n") {
		mkdirSync(dir, { recursive: true });
		const p = join(dir, name);
		writeFileSync(p, script);
		chmodSync(p, 0o755);
		return p;
	}

	it("picks the setting, then pi-one-hubd, then a checkout with node, then the desktop window", () => {
		const l = tempLayout();
		const pathDir = join(l.root, "bin");
		const none = startCandidates({ env: { PATH: pathDir } });
		expect(none).toEqual([]);
		const gui = bin(pathDir, "pi-one-gui");
		const node = bin(pathDir, "node");
		const checkout = join(l.work, "pi-one");
		mkdirSync(join(checkout, "hubd"), { recursive: true });
		mkdirSync(join(checkout, "node_modules"));
		writeFileSync(join(checkout, "hubd", "main.ts"), "");
		expect(startCandidates({ folders: [l.work, checkout], env: { PATH: pathDir } }).map((c) => c.argv)).toEqual([
			[node, "--experimental-transform-types", "--no-warnings", join(checkout, "hubd", "main.ts")],
			[gui],
		]);
		const hubd = bin(pathDir, "pi-one-hubd");
		const all = startCandidates({ setting: "my-hubd --x", folders: [checkout], env: { PATH: pathDir } });
		expect(all.map((c) => c.label)).toEqual(["piOne.hubStartCommand", "pi-one-hubd", `node ${join(checkout, "hubd", "main.ts")}`, "pi-one-gui (desktop window)"]);
		expect(all[0]).toMatchObject({ argv: ["my-hubd --x"], shell: true });
		expect(all[1]!.argv).toEqual([hubd]);
		expect(startCandidates({ setting: ["a", "b"], env: { PATH: "" } })).toEqual([{ argv: ["a", "b"], label: "piOne.hubStartCommand" }]);
		// PI_ONE_DIR counts as a checkout too; an empty setting is ignored
		expect(startCandidates({ setting: " ", env: { PATH: pathDir, PI_ONE_DIR: checkout } }).map((c) => c.label)[1]).toMatch(/^node /);
	});

	it("falls through to the next command when one cannot run, starts it detached and logs its output", async () => {
		const l = tempLayout();
		const marker = join(l.root, "started");
		const ok = bin(join(l.root, "bin"), "fake-hubd", `#!/bin/sh\necho hello from fake hubd\necho "$1" > ${marker}\n`);
		const log = join(l.root, "start.log");
		const r = await spawnFirst([{ argv: [join(l.root, "missing-binary")], label: "missing" }, { argv: [ok, "arg1"], label: "fake" }], { log });
		expect(r.errors).toHaveLength(1);
		expect(r.errors[0]).toMatch(/^missing: .*ENOENT/);
		expect(r.started?.cmd.label).toBe("fake");
		await new Promise((res) => r.started!.child.once("exit", res));
		expect(readFileSync(marker, "utf8").trim()).toBe("arg1");
		expect(logTail(log)).toBe("hello from fake hubd");
		expect(logTail(log, readFileSync(log).length)).toBe("");
		const none = await spawnFirst([{ argv: [join(l.root, "nope")], label: "nope" }], { log });
		expect(none.started).toBeUndefined();
		expect(existsSync(log)).toBe(true);
	});

	it("does not hand VS Code's own variables to hubd", () => {
		expect(cleanEnv({ PATH: "/bin", HOME: "/h", PI_HUB_DIR: "/x", ELECTRON_RUN_AS_NODE: "1", VSCODE_PID: "5", VSCODE_IPC_HOOK: "s" })).toEqual({ PATH: "/bin", HOME: "/h", PI_HUB_DIR: "/x" });
	});

	it("shows 'starting' while the hub comes up and the instructions after a failed start", () => {
		const starting = missingHtml({ nonce: "n", hubDir: "/h", starting: "pi-one-hubd" });
		expect(starting).toContain("starting the hub");
		expect(starting).toContain("pi-one-hubd");
		expect(starting).not.toContain('id="retry"');
		const failed = missingHtml({ nonce: "n", hubDir: "/h", error: "no hub within 15 s", log: "boom" });
		expect(failed).toContain("no hub within 15 s");
		expect(failed).toContain("boom");
		expect(failed).toContain('id="retry"');
		expect(failed).not.toContain("Connect");
		expect(failed).toContain("/h/hubd.json");
	});
});
