/**
 * A node's conversations: sessions started elsewhere are noticed (discover), and a node's pi
 * session plus its Claude Code sessions merge into one pi session that starts with a briefing.
 */
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { jumpSessions } from "../bin/pi-one-admin.ts";
import { Hub } from "../core/hub.ts";
import { openConversations } from "../core/lifecycle/conversations.ts";
import { fauxRuntime, tempLayout, writeModels } from "./helpers.ts";

const line = (o: unknown) => `${JSON.stringify(o)}\n`;
const DAY = 86_400_000;

async function setup(lifecycle: Record<string, unknown> = { auto: false }) {
	const l = tempLayout();
	const { faux, modelRuntime } = await fauxRuntime(l.agent);
	writeModels(l.hub, { cheap: { provider: "faux", model: "other-1" }, private: { provider: "faux", model: "cheap-1" } });
	writeFileSync(join(l.hub, "lifecycle.json"), JSON.stringify(lifecycle));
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
	const piDir = join(l.root, "pi-sessions");
	const ccDir = join(l.root, "claude-projects");
	mkdirSync(piDir, { recursive: true });
	mkdirSync(ccDir, { recursive: true });
	return { l, faux, hub, piDir, ccDir };
}

/** A Claude Code session file in `cwd`, last written `ageMs` ago. */
function claudeSession(ccDir: string, cwd: string, id: string, text: string, ageMs = DAY) {
	const dir = join(ccDir, cwd.replace(/[/.]/g, "-"));
	mkdirSync(dir, { recursive: true });
	const path = join(dir, `${id}.jsonl`);
	const ts = new Date(Date.now() - ageMs).toISOString();
	writeFileSync(
		path,
		line({ type: "user", cwd, sessionId: id, timestamp: ts, message: { role: "user", content: text } }) +
			line({ type: "assistant", cwd, sessionId: id, timestamp: ts, message: { role: "assistant", content: [{ type: "text", text: `Done: ${text}.` }] } }),
	);
	age(path, ageMs);
	return path;
}

/** A pi session file in `cwd`. */
function piSession(piDir: string, cwd: string, id: string, text: string) {
	const dir = join(piDir, `--${cwd.replace(/\//g, "-")}--`);
	mkdirSync(dir, { recursive: true });
	const path = join(dir, `${id}.jsonl`);
	const ts = new Date().toISOString();
	writeFileSync(
		path,
		line({ type: "session", version: 3, id, timestamp: ts, cwd }) +
			line({ type: "message", id: "m1", timestamp: ts, message: { role: "user", content: text } }) +
			line({ type: "message", id: "m2", timestamp: ts, message: { role: "assistant", content: [{ type: "text", text: "ok" }] } }),
	);
	return path;
}

function age(path: string, ageMs: number) {
	const t = new Date(Date.now() - ageMs);
	utimesSync(path, t, t);
}

describe("discovering sessions started elsewhere", () => {
	it("attaches them to the folder's node, gives a new git repo a node, lists the rest, and notices later writes", async () => {
		const { l, hub, piDir, ccDir } = await setup();
		const repo = join(l.work, "repo");
		const fresh = join(l.work, "fresh");
		const loose = join(l.work, "loose");
		for (const d of [repo, join(fresh, ".git"), loose]) mkdirSync(d, { recursive: true });
		const n = hub.createNode({ kind: "coding", title: "Repo", cwd: repo });

		const s1 = claudeSession(ccDir, repo, "s1", "fix the parser");
		claudeSession(ccDir, repo, "s2", "add tests");
		piSession(piDir, fresh, "p1", "start the fresh project");
		const lp = piSession(piDir, loose, "p2", "a loose question");

		// Without directories (tests, or the option unset) nothing is read.
		expect(hub.lifecycle.discover()).toMatchObject({ attached: 0, created: [], touched: 0 });

		const r = hub.lifecycle.discover({ piDir, claudeDir: ccDir, skipTemp: false });
		expect(r.created.map((c) => c.cwd)).toEqual([fresh]);
		expect(hub.graph.sessionSources(n.id).map((s) => s.session_id).sort()).toEqual(["s1", "s2"]);
		expect(r.untracked).toEqual([{ cwd: loose, paths: [lp], tools: ["pi"] }]);
		expect(hub.lifecycle.untracked()).toEqual(r.untracked);
		expect(openConversations(hub.graph, hub.graph.requireNode(n.id)).map((c) => c.id).sort()).toEqual(["s1", "s2"]);

		// A second pass reads nothing new; a session written to again bumps the node.
		expect(hub.lifecycle.discover({ piDir, claudeDir: ccDir, skipTemp: false })).toMatchObject({ attached: 0, created: [], touched: 0 });
		writeFileSync(s1, readFileSync(s1, "utf8") + line({ type: "user", cwd: repo, sessionId: "s1", timestamp: new Date().toISOString(), message: { role: "user", content: "one more thing" } }));
		const again = hub.lifecycle.discover({ piDir, claudeDir: ccDir, skipTemp: false });
		expect(again.touched).toBe(1);
		expect(Date.now() - Date.parse(hub.graph.requireNode(n.id).last_active!)).toBeLessThan(60_000);

		// Once the loose folder has a node, it is no longer listed.
		hub.createNode({ kind: "general", title: "Loose", cwd: loose });
		expect(hub.lifecycle.discover({ piDir, claudeDir: ccDir, skipTemp: false }).untracked).toEqual([]);
		await hub.dispose();
	});
});

describe("merging a node's sessions into one", () => {
	async function nodeWithThree() {
		const s = await setup();
		const repo = join(s.l.work, "repo");
		mkdirSync(repo, { recursive: true });
		const n = s.hub.createNode({ kind: "coding", title: "Repo", cwd: repo });
		s.faux.setResponses([fauxAssistantMessage("pi answer")]);
		await s.hub.runtime!.prompt(n.id, "pi question");
		const piFile = s.hub.graph.requireNode(n.id).session_file!;
		age(piFile, DAY);
		const c1 = claudeSession(s.ccDir, repo, "c1", "fix the parser");
		const c2 = claudeSession(s.ccDir, repo, "c2", "add tests", 2 * DAY);
		s.hub.lifecycle.discover({ claudeDir: s.ccDir, skipTemp: false });
		return { ...s, repo, n, piFile, c1, c2 };
	}

	it("writes one briefing from all of them into a fresh pi session; M-m J then offers one session; undo brings them back", async () => {
		const { faux, hub, n, piFile, c1 } = await nodeWithThree();
		expect(jumpSessions(hub.graph).filter((j) => j.node === n.slug)).toHaveLength(3);

		let seen = "";
		faux.setResponses([
			(ctx) => {
				seen = JSON.stringify(ctx.messages);
				return fauxAssistantMessage("BRIEFING: parser fixed, tests next.");
			},
		]);
		const e = await hub.lifecycle.mergeSessions(hub.graph.requireNode(n.id), false);
		expect(seen).toContain("pi question");
		expect(seen).toContain("fix the parser");
		expect(seen).toContain("add tests");
		expect(hub.lifecycle.describe(e!)).toMatch(/merged 3 conversations \(1 pi, 2 Claude Code\) into one session/);

		const node = hub.graph.requireNode(n.id);
		expect(node.session_file).not.toBe(piFile);
		expect(readFileSync(node.session_file!, "utf8")).toContain("BRIEFING: parser fixed, tests next.");
		expect(node.summary_l2).toBe("BRIEFING: parser fixed, tests next.");
		const jumps = jumpSessions(hub.graph).filter((j) => j.node === n.slug);
		expect(jumps.map((j) => [j.tool, j.path])).toEqual([["pi", node.session_file]]);
		expect(jumpSessions(hub.graph, { all: true }).filter((j) => j.node === n.slug)).toHaveLength(3);

		// The next turn continues in the merged session, with the briefing in its context.
		let ctx2 = "";
		faux.setResponses([
			(ctx) => {
				ctx2 = JSON.stringify(ctx.messages);
				return fauxAssistantMessage("continuing");
			},
		]);
		expect((await hub.runtime!.prompt(n.id, "go on")).text).toBe("continuing");
		expect(ctx2).toContain("BRIEFING: parser fixed");
		expect(hub.graph.requireNode(n.id).session_file).toBe(node.session_file);

		// A merged Claude Code session continued later is offered again.
		writeFileSync(c1, readFileSync(c1, "utf8"));
		expect(openConversations(hub.graph, hub.graph.requireNode(n.id)).map((c) => c.id)).toContain("c1");
		age(c1, DAY);

		hub.lifecycle.undo(e!.id);
		const back = hub.graph.requireNode(n.id);
		expect(back.session_file).toBe(piFile);
		expect(jumpSessions(hub.graph).filter((j) => j.node === n.slug)).toHaveLength(3);
		await hub.dispose();
	});

	it("refuses while a session may be open or the node is in use, and with nothing to merge", async () => {
		const { hub, n, c2 } = await nodeWithThree();
		age(c2, 60_000);
		await expect(hub.lifecycle.mergeSessions(hub.graph.requireNode(n.id), false)).rejects.toThrow(/written in the last/);
		expect(await hub.lifecycle.mergeSessions(hub.graph.requireNode(n.id), true)).toBeUndefined();
		age(c2, DAY);
		hub.lifecycle.protect = () => [n.id];
		await expect(hub.lifecycle.mergeSessions(hub.graph.requireNode(n.id), false)).rejects.toThrow(/in use/);
		hub.lifecycle.protect = () => [];
		const lone = hub.createNode({ kind: "general", title: "Lone" });
		await expect(hub.lifecycle.mergeSessions(lone, false)).rejects.toThrow(/nothing to merge/);
		await hub.dispose();
	});

	it("the sweep merges nodes whose conversations were all quiet for mergeSessionsHours", async () => {
		const s = await setup({ mergeSessionsHours: 36 });
		const repo = join(s.l.work, "repo");
		mkdirSync(repo, { recursive: true });
		const n = s.hub.createNode({ kind: "coding", title: "Repo", cwd: repo });
		claudeSession(s.ccDir, repo, "c1", "fix the parser", DAY);
		claudeSession(s.ccDir, repo, "c2", "add tests", 2 * DAY);
		s.hub.lifecycle.discover({ claudeDir: s.ccDir, skipTemp: false });
		const node = s.hub.graph.requireNode(n.id);
		expect(s.hub.lifecycle.sessionsToMerge(node)).toBe(false);
		expect(s.hub.lifecycle.sessionsToMerge(node, Date.now() + DAY)).toBe(true);

		writeFileSync(join(s.l.hub, "lifecycle.json"), JSON.stringify({ mergeSessionsHours: 12 }));
		s.faux.setResponses([fauxAssistantMessage("BRIEFING: two sessions."), fauxAssistantMessage(JSON.stringify({ l0: "Repo.", l1: "Repo work." }))]);
		const events = await s.hub.lifecycle.sweep();
		expect(events.filter((e) => e.action === "compact").map((e) => e.reason)).toEqual(["merged 2 conversations (0 pi, 2 Claude Code) into one session"]);
		expect(jumpSessions(s.hub.graph).filter((j) => j.node === n.slug)).toHaveLength(1);
		await s.hub.dispose();
	});
});
