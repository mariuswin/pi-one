import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { GraphStore } from "../core/graph/store.ts";
import { at, buildArgv, type CliHarnessConfig, matches, textOf, validateCliConfig } from "../core/harness/cli.ts";
import type { HarnessJob } from "../core/harness/jobs.ts";
import { resultMessage } from "../core/harness/jobs.ts";
import { loadHarnesses } from "../core/harness/registry.ts";
import { Hub } from "../core/hub.ts";
import { readTranscript } from "../core/import/sessions.ts";
import { findBwrap } from "../core/policy/sandbox.ts";
import { createHubd } from "../hubd/server.ts";
import { fauxRuntime, tempLayout } from "./helpers.ts";

const BASE: CliHarnessConfig = { command: ["agent", "exec", "{prompt}"] };

describe("harness configuration", () => {
	it("checks entries and explains what is wrong", () => {
		expect(validateCliConfig("codex", BASE).command).toEqual(["agent", "exec", "{prompt}"]);
		expect(() => validateCliConfig("Codex!", BASE)).toThrow(/ids are lowercase/);
		expect(() => validateCliConfig("x", { command: [] })).toThrow(/non-empty list/);
		expect(() => validateCliConfig("x", { command: ["agent"] })).toThrow(/must contain \{prompt\}/);
		expect(() => validateCliConfig("x", { ...BASE, resumeCommand: ["agent", "{prompt}"] })).toThrow(/\{session\} and \{prompt\}/);
		expect(() => validateCliConfig("x", { ...BASE, output: { format: "xml" } })).toThrow(/"jsonl" or "text"/);
		expect(() => validateCliConfig("x", { ...BASE, output: { text: "item.text" } })).toThrow(/list of rules/);
		expect(() => validateCliConfig("x", { ...BASE, output: { sessionPattern: "(" } })).toThrow(/sessionPattern/);
		expect(() => validateCliConfig("x", { ...BASE, transcript: { dir: "~/x" } })).toThrow(/"record", "none"/);
		expect(() => validateCliConfig("x", { ...BASE, env: { A: 1 } })).toThrow(/env/);
	});

	it("loads Claude Code first, then the configured harnesses; broken entries are reported and left out", () => {
		const l = tempLayout();
		expect(loadHarnesses().list.map((h) => h.id)).toEqual(["claude"]);
		writeFileSync(
			join(l.hub, "harnesses.json"),
			JSON.stringify({
				harnesses: {
					codex: { ...BASE, label: "Codex", resumeCommand: ["agent", "resume", "{session}", "{prompt}"] },
					claude: BASE,
					bad: { command: "agent {prompt}" },
					cops: { ...BASE, external: false, transcript: "none" },
				},
			}),
		);
		const reg = loadHarnesses();
		expect(reg.list.map((h) => [h.id, h.label, h.jobPrefix, h.canResume, h.external, h.transcripts])).toEqual([
			["claude", "Claude Code", "cc", true, true, true],
			["codex", "Codex", "co", true, true, true],
		]);
		// "cops" would get the prefix "co" too.
		expect(reg.errors.join("\n")).toMatch(/"claude" is built in/);
		expect(reg.errors.join("\n")).toMatch(/harness "bad": "command" must be a non-empty list/);
		expect(reg.errors.join("\n")).toMatch(/harness "cops": job prefix "co" is taken/);
		writeFileSync(join(l.hub, "harnesses.json"), "{ nope");
		expect(loadHarnesses().errors[0]).toMatch(/harnesses\.json/);
		expect(loadHarnesses().list).toHaveLength(1);
	});

	it("builds argv without a shell: the prompt is one argument, resume and model arguments are filled in", () => {
		const c: CliHarnessConfig = { command: ["agent", "exec", "--json", "{prompt}"], resumeCommand: ["agent", "exec", "resume", "{session}", "{prompt}"], modelArgs: ["--model", "{model}"] };
		const prompt = `fix "it"; rm -rf / $(echo no)`;
		expect(buildArgv(c, { prompt, cwd: "/w" })).toEqual(["agent", "exec", "--json", prompt]);
		expect(buildArgv(c, { prompt, cwd: "/w", resume: "t-1", model: "gpt-x" })).toEqual(["agent", "exec", "resume", "t-1", prompt, "--model", "gpt-x"]);
		// No resumeCommand: a resume id is ignored (the harness cannot resume).
		expect(buildArgv({ command: ["a", "{prompt}"] }, { prompt: "p", cwd: "/w", resume: "x" })).toEqual(["a", "p"]);
	});

	it("matches events by dotted paths and reads text from strings and content parts", () => {
		const e = { type: "item.completed", item: { type: "agent_message", text: "hi" } };
		expect(at(e, "item.type")).toBe("agent_message");
		expect(matches(e, { match: { type: "item.completed", "item.type": "agent_message" } })).toBe(true);
		expect(matches(e, { match: { "item.type": "reasoning" } })).toBe(false);
		expect(textOf([{ type: "input_text", text: "a" }, { type: "x" }, "b"])).toBe("a\nb");
		expect(textOf({ text: "c" })).toBe("c");
		expect(textOf(3)).toBeUndefined();
	});
});

/** A stand-in for a Codex-style CLI (`exec --json`): logs its arguments and prints JSON lines. */
const FAKE = `#!/usr/bin/env bash
echo "$# $*" >> "$PWD/.agent-args"
if [ "$1" = "resume" ]; then SID=$2; else SID=t-$(wc -l < "$PWD/.agent-args" | tr -d ' '); fi
if [ "$AGENT_FAIL" = "1" ]; then echo "boom: no credentials" >&2; exit 3; fi
echo '{"type":"thread.started","thread_id":"'$SID'"}'
echo '{"type":"item.started","item":{"type":"command_execution","command":"ls -la"}}'
echo 'not json'
echo '{"type":"item.completed","item":{"type":"agent_message","text":"Answer from '$SID'"}}'
`;

describe.skipIf(!findBwrap())("a configured CLI harness", () => {
	it("runs through the hub like Claude Code: delegate tool, sessions, recorded transcript, private rule", async () => {
		const l = tempLayout();
		const home = join(l.root, "home");
		mkdirSync(home, { recursive: true });
		const repo = join(l.work, "repo");
		mkdirSync(repo, { recursive: true });
		const bin = join(repo, "fake-agent");
		writeFileSync(bin, FAKE);
		chmodSync(bin, 0o755);
		const output = {
			format: "jsonl",
			session: [{ match: { type: "thread.started" }, path: "thread_id" }],
			text: [{ match: { type: "item.completed", "item.type": "agent_message" }, path: "item.text" }],
			tool: [{ match: { type: "item.started", "item.type": "command_execution" }, name: "shell", detail: "item.command" }],
		};
		writeFileSync(
			join(l.hub, "harnesses.json"),
			JSON.stringify({
				harnesses: {
					fakex: { label: "Fake X", command: [bin, "{prompt}"], resumeCommand: [bin, "resume", "{session}", "{prompt}"], output },
					quiet: { label: "Quiet", command: [bin, "{prompt}"], output, transcript: "none", env: { AGENT_FAIL: "$QUIET_FAIL" } },
				},
			}),
		);
		const oldHome = process.env.HOME;
		process.env.HOME = home;
		process.env.QUIET_FAIL = "1";
		try {
			const { modelRuntime } = await fauxRuntime(l.agent);
			const hub = new Hub({ modelRuntime: async () => modelRuntime, fallbackModel: () => undefined, isHubExtension: () => false, withRuntime: false, graphPath: ":memory:" });
			const tool = (name: string) => hub.sharedTools(undefined).find((t) => t.name === name)!;
			const run = async (name: string, params: object) =>
				((await tool(name).execute("1", params, undefined, undefined, {} as never)).content[0] as { text: string }).text;
			const done = () => new Promise<HarnessJob>((r) => hub.claude.events.once("finished", r));

			expect(await run("node_create", { title: "Repo", cwd: repo })).toMatch(/Created node repo/);
			expect(tool("delegate")).toBeDefined();
			let finished = done();
			const prompt = 'refactor "parser"; keep $HOME';
			expect(await run("delegate", { harness: "fakex", node: "repo", prompt })).toMatch(/^Dispatched fa-1 to Fake X in repo: running now in a new session.*\[Fake X result · fa-1/);
			// The job can be opened at once: its recorded transcript has the prompt.
			const running = hub.claude.snapshot()[0]!;
			expect(running).toMatchObject({ id: "fa-1", harness: "fakex", harnessLabel: "Fake X", transcripts: true });
			expect(running.transcript).toMatch(/harness-sessions\/fakex\/fa-1-/);
			const first = await finished;
			expect(first.state).toBe("done");
			expect(first.sessionId).toBe("t-1");
			expect(resultMessage(first)).toMatch(/^\[Fake X result · fa-1 · repo · session t-1 · done · 1 tool calls\]/);
			expect(resultMessage(first)).toContain("Answer from t-1");
			// The session is listed under the node with the harness as its tool, and the GUI can read it.
			const sources = hub.graph.sessionSources(hub.graph.requireSlug("repo").id);
			expect(sources).toHaveLength(1);
			expect(sources[0]).toMatchObject({ tool: "fakex", session_id: "t-1", path: first.transcript, messages: 2 });
			expect(readTranscript(first.transcript!, "fakex").map((x) => [x.role, x.text])).toEqual([
				["user", prompt],
				["assistant", "Answer from t-1"],
			]);

			// The next job continues the session, and its turn lands in the same transcript.
			finished = done();
			expect(await run("delegate", { harness: "fakex", node: "repo", prompt: "next" })).toMatch(/fa-2 .*continuing session t-1/);
			const second = await finished;
			expect(second.text).toBe("Answer from t-1");
			expect(second.transcript).toBe(first.transcript);
			expect(readTranscript(first.transcript!, "fakex")).toHaveLength(4);
			const args = readFileSync(join(repo, ".agent-args"), "utf8").trim().split("\n");
			// One argument for the prompt (no shell), resume with the session id.
			expect(args[0]).toBe(`1 ${prompt}`);
			expect(args[1]).toBe("3 resume t-1 next");

			// No transcript: the job is not openable; a failing agent is a failed job with its stderr.
			finished = done();
			await run("delegate", { harness: "quiet", node: "repo", prompt: "x" });
			const failed = await finished;
			expect(failed.state).toBe("failed");
			expect(failed.error).toMatch(/Quiet exited with code 3\. boom: no credentials/);
			expect(hub.claude.info(failed)).toMatchObject({ transcripts: false });
			expect(hub.claude.info(failed).transcript).toBeUndefined();

			// External harnesses never work on private nodes; Claude Code jobs are untouched.
			hub.createNode({ kind: "general", title: "Diary", private: true });
			await expect(run("delegate", { harness: "fakex", node: "diary", prompt: "x" })).rejects.toThrow(/private-node.*Fake X is an external model/);
			await expect(run("delegate", { harness: "nope", node: "repo", prompt: "x" })).rejects.toThrow();
			expect(() => hub.claude.dispatch({ harness: "nope", node: hub.graph.requireSlug("repo"), prompt: "x", origin: "gui" })).toThrow(/unknown-harness/);
			expect(existsSync(join(l.hub, "harness-sessions", "quiet"))).toBe(false);
			await hub.dispose();
		} finally {
			process.env.HOME = oldHome;
			delete process.env.QUIET_FAIL;
		}
	});
});

describe("hubd: harness list", () => {
	let close: (() => Promise<void>) | undefined;
	afterEach(async () => {
		await close?.();
		close = undefined;
	});

	it("lists Claude Code and the configured harnesses with what is missing", async () => {
		const l = tempLayout();
		writeFileSync(join(l.hub, "harnesses.json"), JSON.stringify({ harnesses: { codex: { label: "Codex", command: ["surely-not-installed-agent", "{prompt}"] }, bad: {} } }));
		const hubd = createHubd({ graph: new GraphStore(":memory:"), pi: () => undefined, token: "t0k3n", staticDir: join(l.root, "no-dist"), restartPi: async () => "no pi", piError: () => "no pi" });
		hubd.attachPi(new EventEmitter() as never);
		await new Promise<void>((r) => hubd.server.listen(0, "127.0.0.1", r));
		close = () => new Promise((r) => hubd.server.close(() => r()));
		const res = await fetch(`http://127.0.0.1:${(hubd.server.address() as AddressInfo).port}/api/harnesses`, { headers: { authorization: "Bearer t0k3n" } });
		const body = (await res.json()) as { harnesses: { id: string; label: string; canResume: boolean; missing: string | null }[]; errors: string[] };
		expect(body.harnesses.map((h) => h.id)).toEqual(["claude", "codex"]);
		expect(body.harnesses[1]).toMatchObject({ label: "Codex", canResume: false, missing: expect.stringMatching(/not installed/) });
		expect(body.errors.join()).toMatch(/harness "bad"/);
	});
});

/** A fake agent that counts sessions in its own folder, notes its arguments where it works, and commits when asked. */
const FAKE_GIT = `#!/usr/bin/env bash
DIR=$(dirname "$0")
echo "$*" >> "$PWD/.agent-args"
if [ "$1" = "resume" ]; then SID=$2; P=$3; else echo x >> "$DIR/count"; SID=s-$(wc -l < "$DIR/count" | tr -d ' '); P=$1; fi
if [ "$P" = "commit" ]; then echo done > done.txt && git add done.txt && git commit -qm "agent work" || exit 4; fi
echo '{"type":"thread.started","thread_id":"'$SID'"}'
echo '{"type":"item.completed","item":{"type":"agent_message","text":"ok in '$PWD'"}}'
`;

describe.skipIf(!findBwrap())("worktrees for delegated jobs", () => {
	it("runs a lane in its own checkout and branch, continues it there, lists and removes it", async () => {
		const l = tempLayout();
		const binDir = join(l.root, "agent-bin");
		mkdirSync(binDir, { recursive: true });
		const bin = join(binDir, "fake-agent");
		writeFileSync(bin, FAKE_GIT);
		chmodSync(bin, 0o755);
		const repo = join(l.work, "proj");
		const app = join(repo, "app");
		mkdirSync(app, { recursive: true });
		const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...ID } }).trim();
		const ID = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
		git(repo, "init", "-q", "-b", "main");
		writeFileSync(join(app, "README.md"), "hi\n");
		git(repo, "add", ".");
		git(repo, "commit", "-qm", "init");
		writeFileSync(join(app, "local.txt"), "uncommitted\n");
		const output = {
			session: [{ match: { type: "thread.started" }, path: "thread_id" }],
			text: [{ match: { type: "item.completed" }, path: "item.text" }],
		};
		writeFileSync(
			join(l.hub, "harnesses.json"),
			JSON.stringify({ harnesses: { wt: { label: "WT", command: [bin, "{prompt}"], resumeCommand: [bin, "resume", "{session}", "{prompt}"], stateDirs: [binDir], env: ID, output } } }),
		);
		const oldHome = process.env.HOME;
		process.env.HOME = join(l.root, "home");
		mkdirSync(process.env.HOME, { recursive: true });
		try {
			const { modelRuntime } = await fauxRuntime(l.agent);
			const hub = new Hub({ modelRuntime: async () => modelRuntime, fallbackModel: () => undefined, isHubExtension: () => false, withRuntime: false, graphPath: ":memory:" });
			const tool = (name: string) => hub.sharedTools(undefined).find((t) => t.name === name)!;
			const run = async (name: string, params: object) =>
				((await tool(name).execute("1", params, undefined, undefined, {} as never)).content[0] as { text: string }).text;
			const finishedJobs = (n: number) =>
				new Promise<HarnessJob[]>((r) => {
					const got: HarnessJob[] = [];
					const on = (j: HarnessJob) => {
						got.push(j);
						if (got.length === n) (hub.claude.events.off("finished", on), r(got));
					};
					hub.claude.events.on("finished", on);
				});
			await run("node_create", { title: "App", cwd: app });

			// Two parallel jobs, each in its own worktree; the node's folder stays as it is.
			let done = finishedJobs(2);
			const ack = await run("delegate", { harness: "wt", node: "app", prompt: "commit", worktree: true });
			expect(ack).toMatch(/It works in worktree .*worktrees\/app\/wt-1-\w+ on branch pi-one\/app\/wt-1-\w+ \(from the committed HEAD/);
			await run("delegate", { harness: "wt", node: "app", prompt: "plain", worktree: true });
			const [a, b] = (await done).sort((x, y) => x.seq - y.seq);
			expect([a!.state, b!.state]).toEqual(["done", "done"]);
			expect(a!.worktree!.path).not.toBe(b!.worktree!.path);
			expect(a!.cwd).toBe(join(a!.worktree!.path, "app"));
			expect(a!.text).toBe(`ok in ${a!.worktree!.cwd}`);
			expect(existsSync(join(app, ".agent-args"))).toBe(false);
			expect(existsSync(join(a!.worktree!.cwd, "local.txt"))).toBe(false);
			// The commit went to the job's branch (the sandbox could write the repository's git directory).
			expect(git(repo, "log", "--format=%s", a!.worktree!.branch)).toBe("agent work\ninit");
			expect(git(repo, "log", "--format=%s", "main")).toBe("init");
			expect(resultMessage(a!)).toMatch(/In worktree .*: 1 commit on branch pi-one\/app\/wt-1-\w+, 1 uncommitted file \(from \w{8}; merge into .*proj with `git merge pi-one\/app\/wt-1-\w+`\)/);
			expect(hub.claude.info(a!).worktree).toEqual({ path: a!.worktree!.path, cwd: a!.worktree!.cwd, branch: a!.worktree!.branch });

			// The session id continues in its worktree; "continue" stays in the node's folder.
			done = finishedJobs(2);
			await run("delegate", { harness: "wt", node: "app", prompt: "again", session: a!.sessionId });
			await run("delegate", { harness: "wt", node: "app", prompt: "main" });
			const [c, d] = (await done).sort((x, y) => x.seq - y.seq);
			expect(c!.worktree?.path).toBe(a!.worktree!.path);
			expect(c!.resumed).toBe(true);
			expect(readFileSync(join(a!.worktree!.cwd, ".agent-args"), "utf8")).toBe(`commit\nresume ${a!.sessionId} again\n`);
			expect(d!.worktree).toBeUndefined();
			expect(d!.cwd).toBe(app);
			expect(readFileSync(join(app, ".agent-args"), "utf8")).toBe("main\n");
			// A worktree needs a new session; a session of the node's folder cannot move into one.
			await expect(run("delegate", { harness: "wt", node: "app", prompt: "x", session: d!.sessionId, worktree: true })).rejects.toThrow(/works in the node's folder/);

			// Listing and removing.
			expect(await run("claude_jobs", { worktrees: true })).toMatch(/wt-2-\w+ · app · worktree .*0 commits.*\n.*wt-1-\w+ · app · worktree .*1 commit on/);
			await expect(run("claude_jobs", { remove_worktree: a!.worktree!.name })).rejects.toThrow(/uncommitted file/);
			expect(await run("claude_jobs", { remove_worktree: a!.worktree!.name, force: true })).toMatch(/Removed worktree wt-1-\w+; branch pi-one\/app\/wt-1-\w+ kept \(1 commit\)/);
			expect(await run("claude_jobs", { remove_worktree: b!.worktree!.branch, force: true })).toMatch(/branch .* deleted \(no commits\)/);
			expect(existsSync(a!.worktree!.path)).toBe(false);
			expect(git(repo, "branch", "--list", "pi-one/*").split("\n")).toHaveLength(1);
			expect(await run("claude_jobs", { worktrees: true })).toBe("No worktrees.");
			await expect(run("delegate", { harness: "wt", node: "app", prompt: "x", session: a!.sessionId })).rejects.toThrow(/has been removed/);

			// Not a repository: no worktree.
			const plain = join(l.work, "plain");
			mkdirSync(plain);
			await run("node_create", { title: "Plain", cwd: plain });
			await expect(run("delegate", { harness: "wt", node: "plain", prompt: "x", worktree: true })).rejects.toThrow(/not in a git repository/);
			await hub.dispose();
		} finally {
			process.env.HOME = oldHome;
		}
	});
});
