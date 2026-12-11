import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { GraphStore } from "../core/graph/store.ts";
import { Hub } from "../core/hub.ts";
import { AccessError, checkPath, checkPathAsync, DEFAULT_POLICY, nodeAccess, tooBroad } from "../core/policy/access.ts";
import { nodeBuiltinTools } from "../core/policy/tools.ts";
import { deniedFiles, findBwrap, sandboxedBash, sandboxEnv } from "../core/policy/sandbox.ts";
import { NodeRuntime } from "../core/runtime/runtime.ts";
import { ToolRuleError } from "../core/tools.ts";
import { fauxRuntime, tempLayout, writeModels } from "./helpers.ts";

function layout() {
	const l = tempLayout();
	const repo = join(l.work, "repo");
	const secret = join(l.root, "private-notes");
	mkdirSync(repo, { recursive: true });
	mkdirSync(secret, { recursive: true });
	writeFileSync(join(repo, "main.ts"), "export {}\n");
	writeFileSync(join(repo, ".env"), "API_KEY=sk-test-123\n");
	writeFileSync(join(secret, "diary.md"), "very private\n");
	symlinkSync(join(secret, "diary.md"), join(repo, "link.md"));
	const graph = new GraphStore(":memory:");
	const node = graph.createNode({ kind: "coding", title: "Repo", cwd: repo });
	return { l, repo, secret, graph, node };
}

const rule = (f: () => unknown) => {
	try {
		f();
	} catch (e) {
		if (e instanceof AccessError || e instanceof ToolRuleError) return e.rule;
		throw e;
	}
	return "allowed";
};

describe("path allowlist", () => {
	it("allows the node folder and grants, rejects everything else", () => {
		const { repo, secret, graph, node } = layout();
		const a = () => nodeAccess(graph, node, DEFAULT_POLICY);
		expect(rule(() => checkPath(a(), "main.ts", repo, true, node.slug))).toBe("allowed");
		expect(rule(() => checkPath(a(), join(secret, "diary.md"), repo, false, node.slug))).toBe("path-not-granted");
		// A symlink inside the folder does not lead out of it.
		expect(rule(() => checkPath(a(), "link.md", repo, false, node.slug))).toBe("path-not-granted");
		expect(rule(() => checkPath(a(), ".env", repo, false, node.slug))).toBe("path-denied");
		expect(rule(() => checkPath(a(), "new/file.ts", repo, true, node.slug))).toBe("allowed");

		graph.grantPath(node.id, secret, "ro");
		expect(rule(() => checkPath(a(), join(secret, "diary.md"), repo, false, node.slug))).toBe("allowed");
		expect(rule(() => checkPath(a(), join(secret, "diary.md"), repo, true, node.slug))).toBe("write-outside-folder");
		// Grants are inherited by child nodes.
		const child = graph.createNode({ kind: "general", title: "Child", parentId: node.id, cwd: repo });
		expect(rule(() => checkPath(nodeAccess(graph, child, DEFAULT_POLICY), join(secret, "diary.md"), repo, false, child.slug))).toBe("allowed");
	});

	it("never uses the home folder as a node folder", () => {
		const graph = new GraphStore(":memory:");
		const home = graph.createNode({ kind: "general", title: "Home", cwd: homedir() });
		expect(tooBroad(homedir())).toBe(true);
		expect(nodeAccess(graph, home, DEFAULT_POLICY).root).not.toBe(homedir());
	});

	it("passes no secrets into the sandbox environment", () => {
		const env = sandboxEnv({ PATH: "/bin", HOME: "/h", ANTHROPIC_API_KEY: "x", GH_TOKEN: "y", PI_SESSION_ID: "s", PI_API_KEY: "z", DBUS_SESSION_BUS_ADDRESS: "unix:..." });
		expect(env).toEqual({ PATH: "/bin", HOME: "/h", PI_SESSION_ID: "s" });
	});

	it("finds protected files to mask", () => {
		const { repo } = layout();
		expect(deniedFiles([repo], DEFAULT_POLICY.deny)).toEqual([join(repo, ".env")]);
	});
});

describe.skipIf(!findBwrap())("bubblewrap sandbox", () => {
	async function run(ops: ReturnType<typeof sandboxedBash>, cmd: string, cwd: string) {
		let out = "";
		const r = await ops.exec(cmd, cwd, { onData: (d) => (out += d.toString()), env: { PATH: process.env.PATH, FOO_API_KEY: "leak" } });
		return { code: r.exitCode, out };
	}

	it("shows only allowed paths, masks protected files and drops keys", async () => {
		const { repo, secret, graph, node } = layout();
		const ops = sandboxedBash(nodeAccess(graph, node, DEFAULT_POLICY));
		expect((await run(ops, "cat main.ts && echo hi > out.txt && cat out.txt", repo)).out).toContain("hi");
		expect((await run(ops, `cat ${join(secret, "diary.md")}`, repo)).code).not.toBe(0);
		expect((await run(ops, "cat .env", repo)).out).not.toContain("sk-test");
		expect((await run(ops, "env", repo)).out).not.toContain("leak");
		expect((await run(ops, "ls /run/user 2>&1; ps -e | wc -l", repo)).out).toMatch(/No such file/);
	});

	it("reports timeouts and aborts like pi's own shell", async () => {
		const { repo, graph, node } = layout();
		const ops = sandboxedBash(nodeAccess(graph, node, DEFAULT_POLICY));
		await expect(ops.exec("sleep 5", repo, { onData: () => {}, timeout: 0.3 })).rejects.toThrow(/timeout:/);
		const ac = new AbortController();
		const p = ops.exec("sleep 5", repo, { onData: () => {}, signal: ac.signal });
		setTimeout(() => ac.abort(), 200);
		await expect(p).rejects.toThrow(/aborted/);
	});
});

describe("private nodes", () => {
	it("run on the private model class and keep their summaries there", async () => {
		const l = tempLayout();
		const { faux, modelRuntime } = await fauxRuntime(l.agent);
		writeModels(l.hub, { strong: { provider: "faux", model: "strong-1" }, cheap: { provider: "faux", model: "other-1" }, private: { provider: "faux", model: "cheap-1" } });
		const hub = new Hub({
			modelRuntime: async () => modelRuntime,
			fallbackModel: () => modelRuntime.getModel("faux", "other-1"),
			isHubExtension: () => false,
			withRuntime: true,
			graphPath: ":memory:",
			agentDir: l.agent,
			sessionDir: l.sessions,
		});
		const area = hub.createNode({ kind: "area", title: "Life", private: true });
		const child = hub.createNode({ kind: "coding", title: "Tool", cwd: l.work, parentId: area.id });
		const open = hub.createNode({ kind: "coding", title: "Open", cwd: l.work });
		expect(hub.createNode({ kind: "notes", title: "Vault", cwd: l.work }).private).toBe(1);

		faux.setResponses([fauxAssistantMessage("ok"), fauxAssistantMessage("ok")]);
		await hub.runtime!.prompt(child.id, "hi");
		await hub.runtime!.prompt(open.id, "hi");
		expect(hub.runtime!.modelOf(child.id)).toBe("faux/cheap-1");
		expect(hub.runtime!.modelOf(open.id)).toBe("faux/strong-1");

		// Summary requests go to the model of the private class.
		faux.setResponses([fauxAssistantMessage('{"l0":"Private tool","l1":"…"}')]);
		await hub.summarize(child.id);
		expect(hub.graph.requireNode(child.id).summary_l0).toBe("Private tool");

		// A private parent's summary is not shown to a normal child.
		hub.graph.updateNode(area.id, { summaryL1: "secret plans" });
		const normalChild = hub.createNode({ kind: "general", title: "Kid", parentId: open.id });
		hub.graph.updateNode(open.id, { summaryL1: "public plans" });
		expect(hub.nodeContext(normalChild)).toContain("public plans");
		expect(hub.nodeContext(child)).toContain("secret plans");
		hub.graph.updateNode(area.id, { private: false });
		hub.graph.updateNode(open.id, { private: true, summaryL1: "now private" });
		expect(hub.nodeContext(normalChild)).toContain("now private"); // child inherits private, so it may see it
		await hub.dispose();
	});

	it("limits tools to the node and its children", async () => {
		const l = tempLayout();
		const { modelRuntime } = await fauxRuntime(l.agent);
		const hub = new Hub({ modelRuntime: async () => modelRuntime, fallbackModel: () => undefined, isHubExtension: () => false, withRuntime: false, graphPath: ":memory:" });
		const a = hub.createNode({ kind: "general", title: "A" });
		hub.createNode({ kind: "general", title: "A1", parentId: a.id });
		hub.createNode({ kind: "notes", title: "Diary" });
		const remember = hub.sharedTools(a).find((t) => t.name === "remember")!;
		await expect(remember.execute("1", { kind: "fact", text: "x", node: "diary" }, undefined, undefined, {} as never)).rejects.toThrow(/node-scope/);
		await expect(remember.execute("2", { kind: "fact", text: "x", node: "a1" }, undefined, undefined, {} as never)).resolves.toBeTruthy();
		await hub.dispose();
	});
});


describe("node file tools", () => {
	it("check the path pi actually opens (~, @, absolute, symlinks)", async () => {
		const { l, repo, secret, graph, node } = layout();
		const { faux, modelRuntime } = await fauxRuntime(l.agent);
		const runtime = new NodeRuntime({ graph, agentDir: l.agent, sessionDir: l.sessions, modelRuntime: async () => modelRuntime, fallbackModel: () => modelRuntime.getModel("faux", "strong-1"), sharedTools: () => [], isHubExtension: () => false });
		const calls: [string, Record<string, unknown>][] = [
			["read", { path: "main.ts" }],
			["read", { path: `@${join(secret, "diary.md")}` }],
			["read", { path: "link.md" }],
			["read", { path: ".env" }],
			["ls", { path: secret }],
			["grep", { pattern: "private", path: secret }],
			["find", { pattern: "*.md", path: secret }],
			["write", { path: join(secret, "x.md"), content: "x" }],
			["edit", { path: ".env", edits: [{ oldText: "API", newText: "X" }] }],
			["grep", { pattern: "API_KEY", path: "." }],
		];
		faux.setResponses([...calls.map(([n, a]) => fauxAssistantMessage(fauxToolCall(n, a as never))), fauxAssistantMessage("done")]);
		await runtime.prompt(node.id, "go");
		const s = await runtime.openNode(node.id);
		const results = s.messages.filter((m) => m.role === "toolResult") as unknown as { isError: boolean; content: { text?: string }[] }[];
		const summary = results.map((r) => (r.isError ? (/path-denied|path-not-granted|write-outside-folder/.exec(r.content[0]?.text ?? "")?.[0] ?? `error: ${r.content[0]?.text}`) : "ok"));
		expect(summary).toEqual(["ok", "path-not-granted", "path-not-granted", "path-denied", "path-not-granted", "path-not-granted", "path-not-granted", "write-outside-folder", "path-denied", "ok"]);
		expect(results.at(-1)!.content[0]!.text).not.toContain("sk-test");
		await runtime.disposeAll();
	});
});

describe("home folder rules", () => {
	it("reads the home folder except private and hidden folders; writes ask first", async () => {
		const l = tempLayout();
		const home = join(l.root, "home");
		const oldHome = process.env.HOME;
		process.env.HOME = home;
		try {
			for (const d of ["Phone", ".ssh", "code/a", "code/b", "Vault"]) mkdirSync(join(home, d), { recursive: true });
			writeFileSync(join(home, "Phone", "contract.md"), "x");
			writeFileSync(join(home, ".ssh", "config"), "x");
			writeFileSync(join(home, "code", "b", "lib.ts"), "x");
			writeFileSync(join(home, "Vault", "note.md"), "x");
			const graph = new GraphStore(":memory:");
			const policy = { ...DEFAULT_POLICY, private: ["~/Phone"] };
			const a = graph.createNode({ kind: "coding", title: "A", cwd: join(home, "code", "a") });
			const vault = graph.createNode({ kind: "notes", title: "Vault", cwd: join(home, "Vault"), private: true });
			graph.addVault(vault.id, join(home, "Vault"), "plain");
			const acc = nodeAccess(graph, a, policy);
			const check = (p: string, w = false) => rule(() => checkPath(acc, p, acc.root, w, a.slug));
			expect(check(join(home, "code", "b", "lib.ts"))).toBe("allowed");
			expect(check(join(home, "Phone", "contract.md"))).toBe("path-private");
			expect(check(join(home, ".ssh", "config"))).toBe("path-private");
			expect(check(join(home, "Vault", "note.md"))).toBe("path-private");
			expect(check(join(home, "code", "b", "lib.ts"), true)).toBe("write-outside-folder");

			// The private vault node may read private folders, never hidden ones.
			const vAcc = nodeAccess(graph, vault, policy);
			expect(rule(() => checkPath(vAcc, join(home, "Phone", "contract.md"), vAcc.root, false, "vault"))).toBe("allowed");
			expect(rule(() => checkPath(vAcc, join(home, ".ssh", "config"), vAcc.root, false, "vault"))).toBe("path-private");

			// A write outside the folder asks; a yes is used for the rest of the session.
			const asked: string[] = [];
			acc.askWrite = async (p) => {
				asked.push(p);
				return join(home, "code", "b");
			};
			await expect(checkPathAsync(acc, join(home, "code", "b", "lib.ts"), acc.root, true, a.slug)).resolves.toBe(join(home, "code", "b", "lib.ts"));
			await checkPathAsync(acc, join(home, "code", "b", "other.ts"), acc.root, true, a.slug);
			expect(asked).toHaveLength(1);

			// grep and find refuse folders that contain private or hidden folders.
			const tools = nodeBuiltinTools(acc, a.slug);
			const grep = tools.find((t) => t.name === "grep")!;
			await expect(grep.execute("1", { pattern: "x", path: home }, undefined, undefined, {} as never)).rejects.toThrow(/search-too-broad/);
			await expect(grep.execute("2", { pattern: "x", path: join(home, "code") }, undefined, undefined, {} as never)).resolves.toBeTruthy();
		} finally {
			process.env.HOME = oldHome;
		}
	});
});
