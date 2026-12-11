import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Hub } from "../core/hub.ts";
import { planImport, renderPlan, scanClaudeSessions, scanPiSessions } from "../core/import/sessions.ts";
import { fauxRuntime, tempLayout } from "./helpers.ts";

const line = (o: unknown) => `${JSON.stringify(o)}\n`;

function fixtures() {
	const l = tempLayout();
	const proj = join(l.work, "proj");
	const sub = join(proj, "sub");
	mkdirSync(join(proj, ".git"), { recursive: true });
	mkdirSync(sub, { recursive: true });
	const piDir = join(l.root, "pi-sessions");
	const ccDir = join(l.root, "claude-projects");
	mkdirSync(join(piDir, "--proj--"), { recursive: true });
	mkdirSync(join(piDir, "--gone--"), { recursive: true });
	mkdirSync(join(ccDir, "-proj-sub", "subagents"), { recursive: true });
	const msg = (role: string, text: string, ts: string) => line({ type: "message", id: ts, timestamp: ts, message: { role, content: role === "user" ? text : [{ type: "text", text }] } });
	const older = join(piDir, "--proj--", "a.jsonl");
	const newer = join(piDir, "--proj--", "b.jsonl");
	writeFileSync(older, line({ type: "session", version: 3, id: "a", timestamp: "2026-12-01T10:00:00Z", cwd: proj }) + msg("user", "first try", "2026-12-01T10:00:01Z") + msg("assistant", "ok", "2026-12-01T10:00:02Z"));
	writeFileSync(newer, line({ type: "session", version: 3, id: "b", timestamp: "2026-12-05T10:00:00Z", cwd: proj }) + line({ type: "session_info", name: "Build the parser" }) + msg("user", "build the parser", "2026-12-05T10:00:01Z") + msg("assistant", "done", "2026-12-05T10:00:02Z"));
	writeFileSync(join(piDir, "--gone--", "c.jsonl"), line({ type: "session", version: 3, id: "c", timestamp: "2026-12-05T10:00:00Z", cwd: join(l.root, "deleted") }) + msg("user", "x", "2026-12-05T10:00:01Z"));
	const cc = join(ccDir, "-proj-sub", "s1.jsonl");
	writeFileSync(
		cc,
		line({ type: "user", cwd: sub, sessionId: "s1", timestamp: "2026-12-06T09:00:00Z", message: { role: "user", content: "<system-reminder>noise</system-reminder>fix the flaky test" } }) +
			line({ type: "assistant", cwd: sub, sessionId: "s1", timestamp: "2026-12-06T09:00:05Z", message: { role: "assistant", content: [{ type: "text", text: "Fixed the race in setup." }, { type: "tool_use", name: "Bash" }] } }) +
			line({ type: "user", cwd: sub, isMeta: true, message: { role: "user", content: "meta" } }) +
			line({ type: "ai-title", aiTitle: "Flaky test fix" }),
	);
	writeFileSync(join(ccDir, "-proj-sub", "subagents", "agent.jsonl"), line({ type: "user", cwd: sub, message: { role: "user", content: "subagent" } }));
	return { l, proj, sub, piDir, ccDir, older, newer, cc };
}

describe("session import", () => {
	it("plans one node per folder, nests by path, adopts the newest pi session and skips the rest", async () => {
		const f = fixtures();
		const found = [...scanPiSessions(f.piDir), ...scanClaudeSessions(f.ccDir)];
		expect(found.map((s) => s.tool).sort()).toEqual(["claude", "pi", "pi", "pi"]);
		const { modelRuntime } = await fauxRuntime(f.l.agent);
		const hub = new Hub({ modelRuntime: async () => modelRuntime, fallbackModel: () => undefined, isHubExtension: () => false, withRuntime: false, graphPath: ":memory:" });
		const plan = planImport(hub.graph, found, { skipTemp: false });
		expect(plan.projects.map((p) => [p.cwd, p.kind, p.parentCwd, p.adopt?.path])).toEqual([
			[f.proj, "coding", undefined, f.newer],
			[f.sub, "general", f.proj, undefined],
		]);
		expect(plan.skipped).toEqual([expect.objectContaining({ reason: "folder no longer exists" })]);
		expect(renderPlan(plan).join("\n")).toContain("continues the newest pi session");

		const before = readFileSync(f.newer, "utf8");
		const res = hub.importSessions(plan);
		expect(res.created.map((n) => n.slug)).toEqual(["proj", "sub"]);
		const proj = hub.graph.requireSlug("proj");
		const sub = hub.graph.requireSlug("sub");
		expect(proj.session_file).toBe(f.newer);
		expect(proj.summary_l0).toBe("Build the parser");
		expect(sub.parent_id).toBe(proj.id);
		expect(sub.summary_l0).toBe("Flaky test fix");
		expect(readFileSync(f.newer, "utf8")).toBe(before); // session files are never changed

		// past_sessions: the parent sees its own and its child's sessions, the child only its own.
		const tool = (slug: string) => hub.sharedTools(hub.graph.requireSlug(slug)).find((t) => t.name === "past_sessions")!;
		const text = async (slug: string, params: object) => ((await tool(slug).execute("1", params, undefined, undefined, {} as never)).content[0] as { text: string }).text;
		expect((await text("proj", {})).split("\n")).toHaveLength(3);
		expect(await text("sub", {})).toMatch(/^1\. \[Claude Code\] 2026-12-06 · 2 msgs · Flaky test fix$/);
		const transcript = await text("sub", { session: 1 });
		expect(transcript).toContain("USER (2026-12-06T09:00): fix the flaky test");
		expect(transcript).not.toContain("noise");
		expect(transcript).not.toContain("meta");

		// Running the import again finds nothing new.
		const again = planImport(hub.graph, [...scanPiSessions(f.piDir), ...scanClaudeSessions(f.ccDir)], { skipTemp: false });
		expect(again.projects).toEqual([]);
		expect(again.alreadyImported).toBe(3);
		await hub.dispose();
	});
});
