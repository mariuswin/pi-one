import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type ClaudeJob, resultMessage } from "../core/claude/jobs.ts";
import { Hub } from "../core/hub.ts";
import { findBwrap } from "../core/policy/sandbox.ts";
import { fauxRuntime, tempLayout } from "./helpers.ts";

/** A stand-in for `claude -p --output-format stream-json`: logs its arguments, writes a session file. */
const FAKE = `#!/usr/bin/env bash
echo "$@" >> "$PWD/.claude-args"
SID=s-$(($(wc -l < "$PWD/.claude-args")))
mkdir -p "$HOME/.claude/projects/p"
echo '{"type":"user","cwd":"'$PWD'","sessionId":"'$SID'","message":{"role":"user","content":"task"}}' > "$HOME/.claude/projects/p/$SID.jsonl"
echo '{"type":"system","subtype":"init","session_id":"'$SID'","model":"fake"}'
echo '{"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"tool_use","name":"Bash"}}}'
echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"x"}}}'
echo '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"ls"}},{"type":"text","text":"Did it."}]}}'
echo '{"type":"user","message":{"content":[{"type":"tool_result","content":"ok"}]}}'
echo '{"type":"result","subtype":"success","is_error":false,"result":"All done in '$SID'","session_id":"'$SID'","total_cost_usd":0.01}'
`;

describe.skipIf(!findBwrap())("claude_code tool", () => {
	it("runs Claude Code in the node folder, continues its session, and refuses private nodes", async () => {
		const l = tempLayout();
		const home = join(l.root, "home");
		const repo = join(l.work, "repo");
		mkdirSync(join(home, ".claude"), { recursive: true });
		writeFileSync(join(home, ".claude.json"), "{}");
		mkdirSync(repo, { recursive: true });
		const bin = join(repo, "fake-claude");
		writeFileSync(bin, FAKE);
		chmodSync(bin, 0o755);
		const oldHome = process.env.HOME;
		process.env.HOME = home;
		process.env.PI_HUB_CLAUDE_BIN = bin;
		try {
			const { modelRuntime } = await fauxRuntime(l.agent);
			const hub = new Hub({ modelRuntime: async () => modelRuntime, fallbackModel: () => undefined, isHubExtension: () => false, withRuntime: false, graphPath: ":memory:" });
			const tool = (name: string) => hub.sharedTools(undefined).find((t) => t.name === name)!;
			const run = async (name: string, params: object) =>
				((await tool(name).execute("1", params, undefined, undefined, {} as never)).content[0] as { text: string }).text;

			expect(await run("node_create", { title: "Repo", cwd: repo })).toMatch(/Created node repo \(general in /);
			// claude_code returns at once; the result comes with the job's `finished` event.
			const done = () => new Promise<ClaudeJob>((r) => hub.claude.events.once("finished", r));
			const progress: string[] = [];
			hub.claude.events.on("changed", () => progress.push(...hub.claude.snapshot().map((j) => j.progress)));
			let finished = done();
			expect(await run("claude_code", { node: "repo", prompt: "do it" })).toMatch(/^Dispatched cc-1 .*running now in a new session/);
			const first = await finished;
			expect(resultMessage(first)).toMatch(/session s-1 · done · 1 tool calls · \$0\.010\]\nBrief: do it\n\nAll done in s-1/);
			expect(progress.join()).toContain("Bash ls");
			// Partial messages and tool results count as signs of life: init, 2 stream events, the tool call, its result.
			expect(hub.claude.info(first).events).toBeGreaterThanOrEqual(5);
			expect(hub.claude.info(first).lastEventAt).toBeGreaterThanOrEqual(first.startedAt!);
			// The session is listed under the node, and the next job continues it.
			expect(hub.graph.sessionSources(hub.graph.requireSlug("repo").id).map((s) => s.session_id)).toContain("s-1");
			finished = done();
			await run("claude_code", { node: "repo", prompt: "next" });
			expect((await finished).text).toContain("All done in s-2");
			const args = readFileSync(join(repo, ".claude-args"), "utf8").trim().split("\n");
			expect(args[0]).not.toContain("--resume");
			expect(args[1]).toContain("--resume s-1");
			expect(args[1]).toContain("--permission-mode auto");
			finished = done();
			await run("claude_code", { node: "repo", prompt: "fresh", new_session: true });
			expect((await finished).text).toContain("s-3");
			expect(readFileSync(join(repo, ".claude-args"), "utf8").trim().split("\n")[2]).not.toContain("--resume");

			hub.createNode({ kind: "general", title: "Diary", private: true });
			await expect(run("claude_code", { node: "diary", prompt: "x" })).rejects.toThrow(/private-node/);
			// Nodes do not get hub tools.
			expect(hub.sharedTools(hub.graph.requireSlug("repo")).map((t) => t.name)).not.toContain("claude_code");
			await hub.dispose();
		} finally {
			process.env.HOME = oldHome;
			delete process.env.PI_HUB_CLAUDE_BIN;
		}
	});
});
