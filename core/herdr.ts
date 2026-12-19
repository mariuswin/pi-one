/**
 * herdr-core (`hc`) runs the node sessions: each in a terminal that stays alive, which the user can
 * attach to from the herdr app on the desktop or the phone. pi-one finds a node's terminal by the
 * label `pi-one-node=<id>`, starts one when there is none, sends messages into it and waits for the
 * turn (pi reports its status to herdr).
 *
 * Only `hc` through execFile (no shell); tests inject a runner.
 */
import { execFile } from "node:child_process";

export type HcRunner = (args: string[], opts?: { timeoutMs?: number }) => Promise<string>;

export const execHc: HcRunner = (args, opts = {}) =>
	new Promise((resolve, reject) => {
		execFile("hc", args, { timeout: opts.timeoutMs ?? 30_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
			if (err) {
				const code = (err as NodeJS.ErrnoException).code;
				if (code === "ENOENT") return reject(new HerdrMissingError());
				return reject(new Error(`hc ${args[0]}: ${(stderr || stdout || err.message).toString().trim().slice(0, 500)}`));
			}
			resolve(stdout.toString());
		});
	});

/** A runner for "no herdr here" (a Hub without the option): every call fails like a missing `hc`. */
export const noHerdr: HcRunner = async () => {
	throw new HerdrMissingError();
};

export class HerdrMissingError extends Error {
	constructor() {
		super("herdr-core (hc) is not installed or not on PATH; node sessions cannot be run or opened from here.");
	}
}

export class HerdrBusyError extends Error {
	constructor(readonly state: string) {
		super(`the session is ${state}`);
	}
}

export interface HcTerminal {
	address: string;
	name?: string;
	agent?: string;
	cwd?: string;
	state: string;
	turn?: number;
	labels?: Record<string, string>;
	status?: { app?: string; state?: string } | null;
}

export interface HcWait {
	ended: boolean;
	reason?: string;
	status?: string;
	turn?: number;
	exit_code?: number | null;
}

export const NODE_LABEL = "pi-one-node";

/** A terminal name from a slug: herdr allows 1-32 of a-z 0-9 - _. */
export function terminalName(slug: string): string {
	const s = `node-${slug.toLowerCase().replace(/[^a-z0-9_-]+/g, "-")}`;
	return s.length <= 32 ? s : s.slice(0, 32).replace(/-+$/, "");
}

export class Herdr {
	constructor(private readonly hc: HcRunner = execHc) {}

	private async json<T>(args: string[], timeoutMs?: number): Promise<T> {
		// Right after the subcommand: everything after "--" in `run` belongs to the program.
		const out = await this.hc([args[0]!, "--json", ...args.slice(1)], { timeoutMs });
		try {
			return JSON.parse(out) as T;
		} catch {
			throw new Error(`hc ${args[0]}: unexpected output ${out.slice(0, 200)}`);
		}
	}

	async available(): Promise<boolean> {
		try {
			await this.hc(["--version"], { timeoutMs: 5000 });
			return true;
		} catch {
			return false;
		}
	}

	/** The node's live terminal, if one runs. */
	async nodeTerminal(nodeId: string): Promise<HcTerminal | undefined> {
		const r = await this.json<{ terminals: HcTerminal[] }>(["ls", "--label", `${NODE_LABEL}=${nodeId}`]);
		return r.terminals.find((t) => t.state === "live");
	}

	/** Live node terminals: node id → terminal. */
	async nodeTerminals(): Promise<Map<string, HcTerminal>> {
		const r = await this.json<{ terminals: HcTerminal[] }>(["ls"]);
		const out = new Map<string, HcTerminal>();
		for (const t of r.terminals) {
			if (t.state !== "live") continue;
			const full = t.labels ? t : await this.json<HcTerminal>(["get", t.address]).catch(() => t);
			const id = full.labels?.[NODE_LABEL];
			if (id) out.set(id, full);
		}
		return out;
	}

	/**
	 * Starts pi on the node's session in a kept terminal (recovered in place if herdr restarts),
	 * independent of whoever started it. `argv` is the pi command line.
	 */
	async start(nodeId: string, slug: string, cwd: string, argv: string[]): Promise<HcTerminal> {
		return this.json<HcTerminal>([
			"run",
			"--bg",
			"--keep",
			"--no-parent",
			"--no-notify",
			"--name",
			terminalName(slug),
			"--label",
			`${NODE_LABEL}=${nodeId}`,
			"--cwd",
			cwd,
			"--",
			...argv,
		]);
	}

	async get(terminal: string): Promise<HcTerminal> {
		return this.json<HcTerminal>(["get", terminal]);
	}

	/**
	 * Pastes a message into a session that is not working and waits for the turn it starts. pi
	 * reports idle before its first turn and done after one; working and blocked mean busy.
	 */
	async sendAndWait(terminal: string, text: string, timeoutSec: number): Promise<HcWait & { started?: boolean | null }> {
		const state = (await this.get(terminal)).status?.state;
		if (state === "working" || state === "blocked") throw new HerdrBusyError(state);
		return this.json<HcWait & { started?: boolean | null }>(["send", terminal, text, "--wait", "--timeout", String(timeoutSec)], (timeoutSec + 30) * 1000);
	}

	/** Waits until the terminal is ready for input (pi reports idle) or the timeout passes. */
	async waitReady(terminal: string, timeoutSec: number): Promise<HcWait> {
		return this.json<HcWait>(["wait", terminal, "--timeout", String(timeoutSec)], (timeoutSec + 30) * 1000);
	}

	async stop(terminal: string): Promise<void> {
		await this.hc(["kill", terminal], { timeoutMs: 15_000 });
	}
}
