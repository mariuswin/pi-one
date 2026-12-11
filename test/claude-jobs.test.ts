import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ClaudeRunOptions, ClaudeRunResult } from "../core/claude/code.ts";
import { type ClaudeJob, describeTool, type InboxState, ResultInbox, resultMessage } from "../core/claude/jobs.ts";
import { buildHubMap, CLAUDE_RESULT_TYPE, trimHubContext } from "../core/hub-context.ts";
import { Hub } from "../core/hub.ts";
import { streamJobs } from "../extension/gui.ts";
import { HubState } from "../extension/state.ts";
import { fauxRuntime, tempLayout, writeModels } from "./helpers.ts";

/** A stand-in for Claude Code that runs until the test finishes it (or it is aborted). */
function fakeClaude() {
	let n = 0;
	const calls: { o: ClaudeRunOptions; sid: string; finish: (text?: string) => void }[] = [];
	const runner = (o: ClaudeRunOptions) =>
		new Promise<ClaudeRunResult>((resolve) => {
			const sid = o.resume ?? `sess-${++n}`;
			o.onEvent?.({ type: "init", sessionId: sid });
			o.onEvent?.({ type: "tool", name: "Bash", detail: "npm test" });
			o.signal?.addEventListener("abort", () => resolve({ text: "(aborted)", sessionId: sid, isError: false, tools: ["Bash"], aborted: true, stderr: "" }));
			calls.push({ o, sid, finish: (text = `answer from ${sid}`) => resolve({ text, sessionId: sid, isError: false, tools: ["Bash"], aborted: false, stderr: "", costUsd: 0.01 }) });
		});
	return { runner, calls };
}

const tick = () => new Promise((r) => setTimeout(r, 10));
const text = (r: { content: unknown[] }) => (r.content[0] as { text: string }).text;

let oldHome: string | undefined;
beforeEach(() => {
	oldHome = process.env.HOME;
});
afterEach(() => {
	process.env.HOME = oldHome;
});

async function setup(withRuntime = false) {
	const l = tempLayout();
	// Claude Code session files are looked up below $HOME: keep the tests away from the real one.
	process.env.HOME = join(l.root, "home");
	mkdirSync(process.env.HOME, { recursive: true });
	const { faux, modelRuntime } = await fauxRuntime(l.agent);
	writeModels(l.hub, { cheap: { provider: "faux", model: "other-1" }, private: { provider: "faux", model: "cheap-1" } });
	const hub = new Hub({
		modelRuntime: async () => modelRuntime,
		fallbackModel: () => modelRuntime.getModel("faux", "strong-1"),
		isHubExtension: () => false,
		withRuntime,
		graphPath: ":memory:",
		agentDir: l.agent,
		sessionDir: l.sessions,
		bd: { bin: join(l.root, "no-bd") },
	});
	const fake = fakeClaude();
	hub.claude.runner = fake.runner;
	const repo = join(l.work, "repo");
	mkdirSync(repo, { recursive: true });
	const node = hub.createNode({ kind: "coding", title: "Repo", cwd: repo });
	const tool = (name: string) => hub.sharedTools(undefined).find((t) => t.name === name)!;
	const run = async (name: string, params: object) => text(await tool(name).execute("1", params, undefined, undefined, {} as never));
	const finished: ClaudeJob[] = [];
	hub.claude.events.on("finished", (j) => finished.push(j));
	return { l, faux, hub, node, fake, run, finished };
}

describe("claude_code jobs", () => {
	it("acknowledges at once and queues a second prompt onto the same session", async () => {
		const { hub, fake, run, finished } = await setup();
		const a = await run("claude_code", { node: "repo", prompt: "Task A" });
		expect(a).toMatch(/^Dispatched cc-1 to Claude Code in repo: running now in a new session\./);
		expect(a).toContain("[Claude Code result · cc-1");
		// The tool returned while Claude Code still works.
		expect(fake.calls).toHaveLength(1);
		expect(hub.claude.get("cc-1")?.state).toBe("running");

		const b = await run("claude_code", { node: "repo", prompt: "Task B" });
		expect(b).toMatch(/cc-2 .*queued onto repo's Claude Code session sess-1 behind 1 job \(cc-1 running\)/);
		expect(fake.calls).toHaveLength(1);
		expect(hub.claude.snapshot().find((j) => j.id === "cc-2")).toMatchObject({ state: "queued", position: 1, after: ["cc-1"] });

		fake.calls[0]!.finish();
		await tick();
		expect(finished.map((j) => [j.id, j.state])).toEqual([["cc-1", "done"]]);
		// B continues the session A left, so it has A's context.
		expect(fake.calls).toHaveLength(2);
		expect(fake.calls[1]!.o.resume).toBe("sess-1");
		expect(fake.calls[1]!.o.prompt).toBe("Task B");
		fake.calls[1]!.finish();
		await tick();
		expect(hub.claude.active()).toHaveLength(0);
		expect(resultMessage(finished[1]!)).toMatch(/^\[Claude Code result · cc-2 · repo · session sess-1 · done · 1 tool calls · \$0\.010\]\nBrief: Task B\n\nanswer from sess-1$/);
		await hub.dispose();
	});

	it("runs a new session in parallel, joins sessions by id, and respects the parallel limit", async () => {
		const { hub, fake, run } = await setup();
		await run("claude_code", { node: "repo", prompt: "A" });
		const b = await run("claude_code", { node: "repo", prompt: "B independent", session: "new" });
		expect(b).toMatch(/cc-2 .*running now in a new session/);
		expect(fake.calls.map((c) => c.o.resume)).toEqual([undefined, undefined]);
		expect(fake.calls.map((c) => c.sid)).toEqual(["sess-1", "sess-2"]);
		// "continue" queues behind the lane used last; a session id picks that session's lane.
		expect(await run("claude_code", { node: "repo", prompt: "C" })).toMatch(/cc-3 .*behind 1 job \(cc-2 running\)/);
		expect(await run("claude_code", { node: "repo", prompt: "D", session: "sess-1" })).toMatch(/cc-4 .*session sess-1 behind 1 job \(cc-1 running\)/);
		await expect(run("claude_code", { node: "repo", prompt: "E", session: "nope" })).rejects.toThrow(/unknown-session/);
		expect(hub.claude.describeActive()).toEqual([
			"cc-1 · repo · running · session sess-1 · A",
			"cc-4 · repo · queued after cc-1 · session sess-1 · D",
			"cc-2 · repo · running · session sess-2 · B independent",
			"cc-3 · repo · queued after cc-2 · session sess-2 · C",
		]);

		hub.claude.maxParallel = 2;
		expect(await run("claude_code", { node: "repo", prompt: "F", new_session: true })).toMatch(/cc-5 .*waiting: 2 Claude Code jobs already run in parallel/);
		fake.calls[0]!.finish();
		await tick();
		// A free slot: the oldest waiting head (cc-4 in sess-1's lane) starts before the new session cc-5.
		expect(fake.calls.map((c) => c.o.prompt)).toEqual(["A", "B independent", "D"]);
		expect(hub.claude.get("cc-5")?.state).toBe("queued");
		hub.claude.abortAll("user");
		await tick();
		expect(hub.claude.active()).toHaveLength(0);
		await hub.dispose();
	});

	it("aborts queued and running jobs; the hub learns of aborts it did not ask for", async () => {
		const { hub, fake, run, finished } = await setup();
		await run("claude_code", { node: "repo", prompt: "A" });
		await run("claude_code", { node: "repo", prompt: "B" });
		await run("claude_code", { node: "repo", prompt: "C" });
		expect(hub.claude.abort("cc-2", "user")).toBe(true);
		expect(finished.map((j) => [j.id, j.state, j.abortedBy])).toEqual([["cc-2", "aborted", "user"]]);
		expect(resultMessage(finished[0]!)).toContain("aborted by the user");
		expect(resultMessage(finished[0]!)).toContain("(aborted before it started)");
		expect(fake.calls).toHaveLength(1);

		expect(await run("claude_jobs", { abort: "cc-1" })).toBe("Aborted cc-1.");
		await tick();
		expect(finished.map((j) => [j.id, j.state, j.abortedBy])).toContainEqual(["cc-1", "aborted", "hub"]);
		// The lane goes on with the next job, continuing the aborted job's session.
		expect(fake.calls[1]!.o.prompt).toBe("C");
		expect(fake.calls[1]!.o.resume).toBe("sess-1");
		expect(await run("claude_jobs", {})).toMatch(/cc-3 · repo · running · session sess-1 · C\ncc-1 · repo · aborted/);
		await expect(run("claude_jobs", { abort: "cc-9" })).rejects.toThrow(/no-such-job/);

		const sent: string[] = [];
		const inbox = new ResultInbox({ state: () => "idle", send: (j) => sent.push(j.id) }, 5, 1);
		for (const j of finished) inbox.push(j);
		inbox.flush();
		// cc-2 was aborted by the user (the hub is told), cc-1 by the hub itself (it knows).
		expect(sent).toEqual(["cc-2"]);
		await hub.dispose();
	});

	it("refuses private nodes at dispatch and when a queued job starts", async () => {
		const { hub, fake, run, node, finished } = await setup();
		hub.createNode({ kind: "general", title: "Diary", private: true });
		await expect(run("claude_code", { node: "diary", prompt: "x" })).rejects.toThrow(/private-node/);
		expect(() => hub.claude.dispatch({ node: hub.graph.requireSlug("diary"), prompt: "x", origin: "gui" })).toThrow(/private-node/);

		await run("claude_code", { node: "repo", prompt: "A", permission_mode: "plan" });
		await run("claude_code", { node: "repo", prompt: "B" });
		expect(fake.calls[0]!.o.permissionMode).toBe("plan");
		hub.graph.updateNode(node.id, { private: true });
		fake.calls[0]!.finish();
		await tick();
		expect(fake.calls).toHaveLength(1);
		expect(finished.at(-1)).toMatchObject({ id: "cc-2", state: "failed" });
		expect(finished.at(-1)!.error).toMatch(/private-node/);
		// Nodes do not get the hub's Claude Code tools.
		expect(hub.sharedTools(node).map((t) => t.name)).not.toContain("claude_code");
		expect(hub.sharedTools(node).map((t) => t.name)).not.toContain("claude_jobs");
		await hub.dispose();
	});

	it("keeps node turns on their own one-at-a-time slot while jobs run", async () => {
		const { faux, hub, fake, run } = await setup(true);
		const other = hub.createNode({ kind: "general", title: "Other" });
		await run("claude_code", { node: "repo", prompt: "A" });
		// A Claude Code job does not take the node slot...
		expect(hub.runtime!.busy).toBe(false);
		// ...the session management leaves nodes with jobs alone (the extension adds this to protect)...
		expect(hub.claude.activeNodeIds()).toEqual([hub.graph.requireSlug("repo").id]);
		// ...and node turns still run one at a time.
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		faux.setResponses([
			async () => {
				await gate;
				return fauxAssistantMessage("node answer");
			},
			fauxAssistantMessage(JSON.stringify({ l0: "x", l1: "y" })),
		]);
		const turn = hub.runtime!.prompt(other.id, "hi");
		await tick();
		expect(hub.runtime!.busy).toBe(true);
		await expect(hub.runtime!.prompt(other.id, "again")).rejects.toThrow(/still working/);
		// Dispatching more Claude Code work is not blocked by the busy node.
		expect(await run("claude_code", { node: "repo", prompt: "B" })).toMatch(/queued/);
		release();
		expect((await turn).text).toBe("node answer");
		fake.calls[0]!.finish();
		await tick();
		expect(fake.calls).toHaveLength(2);
		await hub.dispose();
	});
});

describe("job liveness", () => {
	it("reports what a running job does, when it was last heard from, and throttles pure heartbeats", async () => {
		const { hub, run } = await setup();
		let emit!: ClaudeRunOptions["onEvent"];
		let done!: (r: ClaudeRunResult) => void;
		hub.claude.runner = (o) =>
			new Promise((resolve) => {
				emit = o.onEvent;
				done = resolve;
			});
		await run("claude_code", { node: "repo", prompt: "Fix the build" });
		const info = () => hub.claude.snapshot()[0]!;
		expect(info()).toMatchObject({ state: "running", activity: "starting Claude Code", events: 0 });
		expect(info().lastEventAt).toBe(info().startedAt);
		let changed = 0;
		hub.claude.events.on("changed", () => changed++);

		emit!({ type: "init", sessionId: "s-9" });
		expect(info().activity).toBe("thinking");
		emit!({ type: "tool_start", name: "Bash" });
		expect(info().activity).toBe("running a command");
		emit!({ type: "tool", name: "Bash", detail: "npm test" });
		expect(info()).toMatchObject({ activity: "running npm test", tools: 1, events: 3 });
		emit!({ type: "tool_done" });
		emit!({ type: "tool", name: "Edit", detail: "hubd/server.ts" });
		expect(info().activity).toBe("editing hubd/server.ts");
		emit!({ type: "tool_done" });
		const before = changed;
		const t0 = info().lastEventAt!;
		await new Promise((r) => setTimeout(r, 5));
		// Streamed chunks: activity and the timestamp follow each one, the GUI hears of them at most every 2 s.
		for (let i = 0; i < 20; i++) emit!({ type: "activity", writing: true });
		expect(info()).toMatchObject({ activity: "writing", events: 26 });
		expect(info().lastEventAt!).toBeGreaterThan(t0);
		expect(changed - before).toBe(0);

		done({ text: "ok", isError: false, tools: ["Bash", "Edit"], aborted: false, stderr: "" });
		await tick();
		// A finished job shows no current activity.
		expect(info()).toMatchObject({ state: "done", activity: undefined, tools: 2 });
		await hub.dispose();
	});

	it("puts tool calls into words", () => {
		expect(describeTool("Read", "src/a.ts")).toBe("reading src/a.ts");
		expect(describeTool("Grep", "TODO")).toBe("searching TODO");
		expect(describeTool("Write", `${"x".repeat(80)}/end.ts`)).toMatch(/^editing …x+\/end\.ts$/);
		expect(describeTool("TodoWrite")).toBe("updating its plan");
		expect(describeTool("Mystery", "arg")).toBe("Mystery arg");
	});
});

describe("ResultInbox", () => {
	const job = (id: string, extra: Partial<ClaudeJob> = {}) => ({ id, origin: "hub", ...extra }) as ClaudeJob;

	it("starts one hub turn for several results, follows up a running turn, and holds during a compaction", async () => {
		let state: InboxState = "idle";
		const sent: [string, boolean, boolean][] = [];
		const inbox = new ResultInbox({ state: () => state, send: (j, trigger, followUp) => sent.push([j.id, trigger, followUp]) }, 10, 5);

		inbox.push(job("cc-1"));
		inbox.push(job("cc-2"));
		inbox.push(job("cc-3", { origin: "gui" }));
		await new Promise((r) => setTimeout(r, 30));
		expect(sent).toEqual([
			["cc-1", false, false],
			["cc-2", true, false],
		]);

		sent.length = 0;
		state = "running";
		inbox.push(job("cc-4"));
		inbox.flush();
		expect(sent).toEqual([["cc-4", true, true]]);

		// A compaction (or no session yet): the result waits and is delivered afterwards, not lost.
		sent.length = 0;
		state = "hold";
		inbox.push(job("cc-5"));
		await new Promise((r) => setTimeout(r, 40));
		expect(sent).toEqual([]);
		expect(inbox.size).toBe(1);
		state = "idle";
		await new Promise((r) => setTimeout(r, 30));
		expect(sent).toEqual([["cc-5", true, false]]);
		inbox.dispose();
	});
});

describe("job prompts for the GUI", () => {
	it("snapshots carry the whole prompt when the brief cuts it; info() and the GUI stream stay lean", async () => {
		const { hub, run, fake } = await setup();
		const long = `First line of a long brief\n${"x".repeat(400)}\nlast line`;
		await run("claude_code", { node: "repo", prompt: long });
		await run("claude_code", { node: "repo", prompt: "short" });
		const [a, b] = hub.claude.snapshot();
		expect(a).toMatchObject({ id: "cc-1", brief: "First line of a long brief", prompt: long });
		expect(b!.prompt).toBeUndefined();
		// Tool results and hub messages use info(): no second copy of the prompt there.
		expect(hub.claude.info(hub.claude.get("cc-1")!).prompt).toBeUndefined();

		// The stream to the GUI sends each prompt once, not with every progress list.
		const lists: { id: string; prompt?: string }[][] = [];
		const st = new HubState({} as never);
		st.hub = hub;
		st.ctx = { hasUI: true, mode: "rpc", ui: { setWidget: (_k: string, l: string[]) => lists.push(JSON.parse(l[0]!).jobs) } } as never;
		const stop = streamJobs(st);
		hub.claude.events.emit("changed");
		await new Promise((r) => setTimeout(r, 200));
		hub.claude.events.emit("changed");
		await new Promise((r) => setTimeout(r, 200));
		stop();
		expect(lists).toHaveLength(2);
		expect(lists[0]!.find((j) => j.id === "cc-1")?.prompt).toBe(long);
		expect(lists[1]!.find((j) => j.id === "cc-1")?.prompt).toBeUndefined();
		for (const c of fake.calls) c.finish();
	});
});

describe("hub context with Claude Code results", () => {
	const result = (id: string) => ({ role: "custom", customType: CLAUDE_RESULT_TYPE, content: `[Claude Code result · ${id}]\n${"x".repeat(3000)}` });

	it("keeps a new result whole, shortens it once answered, and keeps it after a compaction", () => {
		const fresh = [{ role: "compactionSummary", content: "earlier" }, { role: "user", content: "go" }, { role: "assistant", content: "dispatched" }, result("cc-1"), result("cc-2")];
		expect(trimHubContext(fresh)).toBe(fresh);
		const answered = [...fresh, { role: "assistant", content: "cc-1 and cc-2 are done" }];
		const t = trimHubContext(answered);
		expect((t[3]!.content as string).length).toBeLessThan(1700);
		expect(t[3]!.content as string).toMatch(/^\[Claude Code result · cc-1\]/);
		// Results count as turns for the turn window.
		const many = Array.from({ length: 8 }, (_, i) => result(`cc-${i}`));
		expect(trimHubContext(many, 6)).toHaveLength(6);
	});

	it("tells the hub how delegation works and lists active jobs", async () => {
		const { hub } = await setup();
		const map = buildHubMap({ graph: hub.graph, ready: [], vaults: [], jobs: ["cc-1 · repo · running · session new · A"] });
		expect(map).toContain("claude_code returns at once");
		expect(map).toContain("## Claude Code jobs\n- cc-1 · repo · running");
		await hub.dispose();
	});
});
