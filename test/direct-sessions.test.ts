/**
 * Working in a node's own session: `pi-one-admin sessions` (Emacs M-m J) lists what can be opened
 * and who holds it open.
 */
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { jumpSessions } from "../bin/pi-one-admin.ts";
import { Hub } from "../core/hub.ts";
import { lockPath, nodeLockName } from "../core/lock.ts";
import { fauxRuntime, giveSession, tempLayout } from "./helpers.ts";

async function setup() {
	const l = tempLayout();
	const { faux, modelRuntime } = await fauxRuntime(l.agent);
	writeFileSync(join(l.hub, "lifecycle.json"), JSON.stringify({ auto: false }));
	const hub = new Hub({
		modelRuntime: async () => modelRuntime,
		fallbackModel: () => modelRuntime.getModel("faux", "strong-1"),
		graphPath: ":memory:",
		agentDir: l.agent,
		sessionDir: l.sessions,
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
	it("lists each node's pi session and its Claude Code sessions, newest first, with who has them open", async () => {
		const { l, hub } = await setup();
		const repo = join(l.work, "repo");
		mkdirSync(repo, { recursive: true });
		const n = hub.createNode({ kind: "coding", title: "Repo", cwd: repo });
		giveSession(hub, n.id, "hello", "hi");
		const cc = join(l.work, "cc.jsonl");
		writeFileSync(cc, "{}\n");
		hub.graph.addSessionSource({ path: cc, tool: "claude", session_id: "c0ffee00-1111", node_id: n.id, cwd: repo, title: "CC", first_prompt: null, started_at: null, updated_at: null, messages: 2, adopted: 1 });
		// A background Claude session: the source was first seen in the node folder, but its
		// transcript entries carry the worktree it actually runs in.
		const worktree = join(repo, ".claude", "worktrees", "feature");
		const ccWorktree = join(l.work, "cc-worktree.jsonl");
		writeFileSync(
			ccWorktree,
			[
				JSON.stringify({ type: "user", cwd: repo, sessionId: "c0ffee00-2222", message: { role: "user", content: "start" } }),
				JSON.stringify({ type: "user", cwd: worktree, sessionId: "c0ffee00-2222", message: { role: "user", content: "continue" } }),
			].join("\n") + "\n",
		);
		hub.graph.addSessionSource({ path: ccWorktree, tool: "claude", session_id: "c0ffee00-2222", node_id: n.id, cwd: repo, title: "CC worktree", first_prompt: null, started_at: null, updated_at: null, messages: 2, adopted: 1 });
		hub.graph.addSessionSource({ path: join(l.work, "gone.jsonl"), tool: "claude", session_id: null, node_id: n.id, cwd: repo, title: "no id", first_prompt: null, started_at: null, updated_at: null, messages: 1, adopted: 0 });
		const release = holdLock(nodeLockName(n.id));
		try {
			const list = jumpSessions(hub.graph);
			expect(list.map((s) => [s.node, s.tool])).toEqual(expect.arrayContaining([["repo", "pi"], ["repo", "claude"]]));
			expect(list).toHaveLength(3);
			const pi = list.find((s) => s.tool === "pi")!;
			expect(pi.cwd).toBe(repo);
			expect(pi.open).toMatch(/^direct pid \d+/);
			expect(list.find((s) => s.id === "c0ffee00-1111")).toMatchObject({ tool: "claude", cwd: repo });
			expect(list.find((s) => s.id === "c0ffee00-2222")).toMatchObject({ tool: "claude", cwd: worktree });
			// Archived nodes only with --all.
			hub.graph.updateNode(n.id, { status: "archived" });
			expect(jumpSessions(hub.graph)).toEqual([]);
			expect(jumpSessions(hub.graph, { all: true })).toHaveLength(3);
		} finally {
			await release();
		}
		await hub.dispose();
	});
});
