/**
 * Node sessions run in herdr: open one (for the user, on the desktop or the phone) and talk to one
 * (the hub's node_send). The session file stays pi's own; pi-one reads replies from it.
 */
import { existsSync, statSync } from "node:fs";
import type { GraphStore } from "./graph/store.ts";
import type { NodeRow } from "./graph/types.ts";
import { type HcTerminal, Herdr, HerdrBusyError, terminalName } from "./herdr.ts";
import { readTranscript } from "./import/sessions.ts";
import { seedFreshSession } from "./lifecycle/conversations.ts";
import { lockHolder, nodeLockName } from "./lock.ts";

export interface OpenedSession {
	terminal: HcTerminal;
	name: string;
	/** false: it was running already. */
	started: boolean;
	sessionFile: string;
}

export interface NodeReply {
	text: string;
	/** false: the turn was still running when the wait ended; the reply comes later. */
	done: boolean;
	status?: string;
}

/** How long to wait for pi to start in a new terminal before sending into it. */
const START_WAIT_SEC = 60;

export class NodeSessions {
	constructor(
		private readonly graph: GraphStore,
		readonly herdr: Herdr = new Herdr(),
		private readonly opts: { sessionDir?: string; piArgv?: string[] } = {},
	) {}

	/** The node's session file, created (marker + a first exchange) when it has none. */
	ensureSessionFile(node: NodeRow): string {
		if (node.session_file && existsSync(node.session_file)) return node.session_file;
		const file = seedFreshSession(node, this.opts.sessionDir);
		this.graph.updateNode(node.id, { sessionFile: file });
		return file;
	}

	/** The node's terminal: the running one, or pi started on its session in a new one. */
	async open(node: NodeRow): Promise<OpenedSession> {
		if (node.merged_into || node.status === "archived") throw new Error(`${node.slug} is archived; /restore it first.`);
		const running = await this.herdr.nodeTerminal(node.id);
		const file = this.ensureSessionFile(this.graph.requireNode(node.id));
		if (running) return { terminal: running, name: running.name ?? terminalName(node.slug), started: false, sessionFile: file };
		// Open elsewhere (Emacs, a terminal): starting a second pi on the same file would interleave writes.
		const holder = lockHolder(nodeLockName(node.id));
		if (holder) throw new Error(`${node.slug} is open elsewhere (${holder.owner}, pid ${holder.pid}); close it there first.`);
		const argv = [...(this.opts.piArgv ?? ["pi"]), "--session", file];
		const terminal = await this.herdr.start(node.id, node.slug, node.cwd ?? process.env.HOME ?? "/", argv);
		return { terminal, name: terminal.name ?? terminalName(node.slug), started: true, sessionFile: file };
	}

	/**
	 * Sends a message into the node's session (opening it in herdr if needed) and returns the reply
	 * read from the session file. The message shows in the session as coming from the hub, so the
	 * user sees it when they look at the session.
	 */
	async send(node: NodeRow, message: string, timeoutSec = 600): Promise<NodeReply> {
		const opened = await this.open(node);
		const address = opened.terminal.address;
		if (opened.started) await this.herdr.waitReady(address, START_WAIT_SEC);
		const file = opened.sessionFile;
		const before = existsSync(file) ? statSync(file).size : 0;
		const count = readTranscript(file, "pi").length;
		let r;
		try {
			r = await this.herdr.sendAndWait(address, `[from the hub] ${message}`, timeoutSec);
		} catch (e) {
			if (e instanceof HerdrBusyError) throw new Error(`${node.slug} is busy right now (${e.state}: a turn runs or waits for an answer there). Try again later.`);
			throw e;
		}
		if (r.started === false) throw new Error(`${node.slug} did not start working on the message (status ${r.status ?? "unknown"}).`);
		const lines = existsSync(file) && statSync(file).size > before ? readTranscript(file, "pi").slice(count) : [];
		const reply = lines.filter((l) => l.role === "assistant").map((l) => l.text).at(-1) ?? "";
		return { text: reply, done: r.ended !== false, status: r.status };
	}
}
