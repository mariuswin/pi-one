/**
 * Node sessions in herdr: session_open starts (or finds) a node's terminal, node_send pastes a
 * message into it and reads the reply from the session file. `hc` is a fake that behaves like
 * herdr-core with pi inside: send appends the turn to the session file.
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Hub } from "../core/hub.ts";
import { type HcRunner, HerdrMissingError, terminalName } from "../core/herdr.ts";
import { lockPath, nodeLockName } from "../core/lock.ts";
import { fauxRuntime, tempLayout } from "./helpers.ts";

interface FakeTerminal {
	address: string;
	name: string;
	labels: Record<string, string>;
	cwd: string;
	argv: string[];
	state: string;
	status: { app: string; state: string };
	turn: number;
}

function fakeHc(opts: { reply?: (text: string) => string; missing?: boolean } = {}) {
	const terminals: FakeTerminal[] = [];
	const calls: string[][] = [];
	const val = (args: string[], flag: string) => {
		const i = args.indexOf(flag);
		return i >= 0 ? args[i + 1] : undefined;
	};
	const run: HcRunner = async (raw) => {
		calls.push(raw);
		const args = raw[1] === "--json" ? [raw[0]!, ...raw.slice(2)] : raw;
		if (opts.missing) throw new HerdrMissingError();
		const [cmd] = args;
		const find = (t: string) => terminals.find((x) => x.address === t || x.name === t)!;
		if (cmd === "--version") return "hc 0.1.23";
		if (cmd === "ls") {
			const label = val(args, "--label");
			const list = terminals.filter((t) => !label || t.labels[label.split("=")[0]!] === label.split("=")[1]);
			return JSON.stringify({ terminals: list.map(({ address, name, state, cwd }) => ({ address, name, state, cwd, agent: "pi" })) });
		}
		if (cmd === "get") return JSON.stringify(find(args[1]!));
		if (cmd === "run") {
			const label = val(args, "--label")!;
			const t: FakeTerminal = {
				address: `t${terminals.length + 1}`,
				name: val(args, "--name")!,
				labels: { [label.split("=")[0]!]: label.split("=")[1]! },
				cwd: val(args, "--cwd")!,
				argv: args.slice(args.indexOf("--") + 1),
				state: "live",
				status: { app: "pi", state: "idle" },
				turn: 0,
			};
			terminals.push(t);
			return JSON.stringify({ address: t.address, name: t.name, state: "live", agent: "pi", cwd: t.cwd, turn: 0 });
		}
		if (cmd === "wait") return JSON.stringify({ ended: true, reason: "status", status: "idle" });
		if (cmd === "send") {
			const t = find(args[1]!);
			const text = args[2]!;
			const file = t.argv[t.argv.indexOf("--session") + 1]!;
			const ts = new Date().toISOString();
			const line = (role: string, content: string) => `${JSON.stringify({ type: "message", id: `${role}-${t.turn}`, timestamp: ts, message: { role, content: [{ type: "text", text: content }] } })}\n`;
			appendFileSync(file, line("user", text) + line("assistant", (opts.reply ?? ((x) => `echo: ${x}`))(text)));
			t.turn++;
			t.status.state = "done";
			return JSON.stringify({ started: true, ended: true, reason: "status", status: "done", turn: t.turn });
		}
		if (cmd === "kill") return "";
		throw new Error(`fake hc: unknown ${args.join(" ")}`);
	};
	return { run, terminals, calls };
}

async function setup(hc = fakeHc()) {
	const l = tempLayout();
	const { modelRuntime } = await fauxRuntime(l.agent);
	writeFileSync(join(l.hub, "lifecycle.json"), JSON.stringify({ auto: false }));
	const hub = new Hub({
		modelRuntime: async () => modelRuntime,
		fallbackModel: () => modelRuntime.getModel("faux", "strong-1"),
		isHubExtension: () => false,
		withRuntime: false,
		graphPath: ":memory:",
		agentDir: l.agent,
		sessionDir: l.sessions,
		bd: { bin: join(l.root, "no-bd") },
		herdr: hc.run,
	});
	const tool = (name: string) => hub.sharedTools(undefined).find((t) => t.name === name)!;
	const call = async (name: string, params: unknown) => ((await tool(name).execute("1", params as never, undefined, undefined, {} as never)).content[0] as { text: string }).text;
	return { l, hub, hc, call };
}

describe("node sessions in herdr", () => {
	it("session_open gives a node without a session one, starts pi on it in a labelled terminal, and finds it again", async () => {
		const { l, hub, hc, call } = await setup();
		const n = hub.createNode({ kind: "general", title: "Blog post about meshes", cwd: l.work });
		expect(n.session_file).toBeNull();

		const text = await call("session_open", { slug: n.slug });
		expect(text).toMatch(/started in herdr as "node-blog-post-about-meshes"/);
		const file = hub.graph.requireNode(n.id).session_file!;
		expect(readFileSync(file, "utf8")).toContain("pi-one-node");
		expect(hc.terminals).toHaveLength(1);
		expect(hc.terminals[0]).toMatchObject({ argv: ["pi", "--session", file], cwd: l.work, labels: { "pi-one-node": n.id } });

		expect(await call("session_open", { slug: n.slug })).toMatch(/is already running/);
		expect(hc.terminals).toHaveLength(1);
		await hub.dispose();
	});

	it("node_send pastes the message into the session and returns the reply from the session file", async () => {
		const { l, hub, hc, call } = await setup(fakeHc({ reply: (x) => `Done with ${x.replace("[from the hub] ", "")}.` }));
		const n = hub.createNode({ kind: "coding", title: "Vortek", cwd: l.work });
		expect(await call("node_send", { slug: n.slug, message: "the CP0 default" })).toBe(`[${n.slug}]\nDone with the CP0 default.`);
		expect(hc.calls.some((c) => c[0] === "wait")).toBe(true); // a new terminal: waits for pi to be ready
		// The second message goes into the same terminal, no new start.
		expect(await call("node_send", { slug: n.slug, message: "docs" })).toBe(`[${n.slug}]\nDone with docs.`);
		expect(hc.terminals).toHaveLength(1);
		expect(readFileSync(hub.graph.requireNode(n.id).session_file!, "utf8")).toContain("[from the hub] docs");
		await hub.dispose();
	});

	it("does not interrupt a busy session, does not start a second pi where the node is open elsewhere, and says when herdr is missing", async () => {
		const { l, hub, hc, call } = await setup();
		const n = hub.createNode({ kind: "general", title: "Topic", cwd: l.work });
		await call("session_open", { slug: n.slug });
		hc.terminals[0]!.status.state = "working";
		await expect(call("node_send", { slug: n.slug, message: "hi" })).rejects.toThrow(/busy right now \(working/);

		const m = hub.createNode({ kind: "general", title: "Other", cwd: l.work });
		writeFileSync(lockPath(nodeLockName(m.id)), JSON.stringify({ pid: process.pid, owner: "direct", since: new Date().toISOString() }));
		await expect(call("session_open", { slug: m.slug })).rejects.toThrow(/open elsewhere \(direct/);
		await hub.dispose();

		const s = await setup(fakeHc({ missing: true }));
		const k = s.hub.createNode({ kind: "general", title: "K", cwd: s.l.work });
		await expect(s.call("session_open", { slug: k.slug })).rejects.toThrow(/herdr-core \(hc\) is not installed/);
		await s.hub.dispose();
	});

	it("terminal names fit herdr's rules", () => {
		expect(terminalName("open-safety-safety-as-code-platform")).toMatch(/^[a-z0-9_-]{1,32}$/);
		expect(terminalName("Blog")).toBe("node-blog");
	});
});
