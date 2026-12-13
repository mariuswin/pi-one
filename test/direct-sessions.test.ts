/**
 * Working in a node's own session (Emacs M-m J): the session holds the node's lock, the hub does
 * not run turns there meanwhile, picks up what was written there, and `pi-one-admin sessions`
 * lists what can be opened.
 */
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { jumpSessions } from "../bin/pi-one-admin.ts";
import { Hub } from "../core/hub.ts";
import { lockPath, nodeLockName } from "../core/lock.ts";
import { fauxRuntime, tempLayout } from "./helpers.ts";

async function setup() {
	const l = tempLayout();
	const { faux, modelRuntime } = await fauxRuntime(l.agent);
	writeFileSync(join(l.hub, "lifecycle.json"), JSON.stringify({ auto: false }));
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
	return { l, faux, hub };
}

/** A lock held by another live process (a child that sleeps), like a pi session opened in Emacs. */
function holdLock(name: string) {
	const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
	writeFileSync(lockPath(name), JSON.stringify({ pid: child.pid, owner: "direct", since: new Date().toISOString() }));
	return () =>
		new Promise<void>((resolve) => {
			child.once("exit", () => resolve());
			child.kill();
		});
}

describe("a node's own session, opened directly", () => {
	it("keeps the hub out while it is open, and the hub continues from what was written there", async () => {
		const { faux, hub } = await setup();
		const n = hub.createNode({ kind: "general", title: "Topic" });
		faux.setResponses([fauxAssistantMessage("first")]);
		await hub.runtime!.prompt(n.id, "hello");
		const file = hub.graph.requireNode(n.id).session_file!;

		const release = holdLock(nodeLockName(n.id));
		try {
			await expect(hub.runtime!.prompt(n.id, "again")).rejects.toThrow(/working in "topic" directly/);
			expect(hub.lifecycle.isProtected(n.id)).toBe(true);
			// Meanwhile the user's session appends to the file …
			const header = JSON.parse(readFileSync(file, "utf8").split("\n", 1)[0]!) as { id: string };
			appendFileSync(file, `${JSON.stringify({ type: "session_info", id: "x1", parentId: null, timestamp: new Date().toISOString(), name: "touched" })}\n`);
			expect(header.id).toBeTruthy();
		} finally {
			await release();
		}
		// … so the hub's cached session is stale and is reopened from the file for the next turn.
		const before = await hub.runtime!.openNode(n.id);
		faux.setResponses([fauxAssistantMessage("second")]);
		const r = await hub.runtime!.prompt(n.id, "again");
		expect(r.text).toBe("second");
		expect(await hub.runtime!.openNode(n.id)).toBe(before);
		await hub.dispose();
	});

	it("reopens a cached session that changed on disk", async () => {
		const { faux, hub } = await setup();
		const n = hub.createNode({ kind: "general", title: "Topic" });
		faux.setResponses([fauxAssistantMessage("first")]);
		await hub.runtime!.prompt(n.id, "hello");
		const a = await hub.runtime!.openNode(n.id);
		expect(await hub.runtime!.openNode(n.id)).toBe(a);
		appendFileSync(hub.graph.requireNode(n.id).session_file!, `${JSON.stringify({ type: "session_info", id: "x2", parentId: null, timestamp: new Date().toISOString(), name: "elsewhere" })}\n`);
		expect(await hub.runtime!.openNode(n.id)).not.toBe(a);
		await hub.dispose();
	});

	it("lists each node's pi session and its Claude Code sessions, newest first, with who has them open", async () => {
		const { l, faux, hub } = await setup();
		const repo = join(l.work, "repo");
		mkdirSync(repo, { recursive: true });
		const n = hub.createNode({ kind: "coding", title: "Repo", cwd: repo });
		faux.setResponses([fauxAssistantMessage("hi")]);
		await hub.runtime!.prompt(n.id, "hello");
		const cc = join(l.work, "cc.jsonl");
		writeFileSync(cc, "{}\n");
		hub.graph.addSessionSource({ path: cc, tool: "claude", session_id: "c0ffee00-1111", node_id: n.id, cwd: repo, title: "CC", first_prompt: null, started_at: null, updated_at: null, messages: 2, adopted: 1 });
		hub.graph.addSessionSource({ path: join(l.work, "gone.jsonl"), tool: "claude", session_id: null, node_id: n.id, cwd: repo, title: "no id", first_prompt: null, started_at: null, updated_at: null, messages: 1, adopted: 0 });
		const release = holdLock(nodeLockName(n.id));
		try {
			const list = jumpSessions(hub.graph);
			expect(list.map((s) => [s.node, s.tool])).toEqual(expect.arrayContaining([["repo", "pi"], ["repo", "claude"]]));
			expect(list).toHaveLength(2);
			const pi = list.find((s) => s.tool === "pi")!;
			expect(pi.cwd).toBe(repo);
			expect(pi.open).toMatch(/^direct pid \d+/);
			expect(list.find((s) => s.tool === "claude")).toMatchObject({ id: "c0ffee00-1111", cwd: repo });
			// Archived nodes only with --all.
			hub.graph.updateNode(n.id, { status: "archived" });
			expect(jumpSessions(hub.graph)).toEqual([]);
			expect(jumpSessions(hub.graph, { all: true })).toHaveLength(2);
		} finally {
			await release();
		}
		await hub.dispose();
	});
});
