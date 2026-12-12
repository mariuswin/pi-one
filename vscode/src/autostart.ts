/**
 * Starting hubd from the extension when none runs. No `vscode` import, so the tests can load it.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { closeSync, openSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import type { StartCommand } from "./hub.ts";

/**
 * The environment for hubd: the extension host's, without what VS Code sets for its own processes
 * (ELECTRON_RUN_AS_NODE would turn any Electron program into plain node; VSCODE_* point pi and its
 * tools at this editor instance).
 */
export function cleanEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const out: NodeJS.ProcessEnv = {};
	for (const [k, v] of Object.entries(env)) {
		if (/^(VSCODE_|ELECTRON_)/.test(k) || k === "APPLICATION_INSIGHTS_NO_DIAGNOSTIC_CHANNEL") continue;
		out[k] = v;
	}
	return out;
}

export interface Started {
	cmd: StartCommand;
	child: ChildProcess;
}

/**
 * Spawns the first candidate that can be executed (a missing binary falls through to the next),
 * detached and with output appended to `log`, so it keeps running on its own. Resolves with what
 * was started, or with the errors of all attempts.
 */
export async function spawnFirst(cands: StartCommand[], o: { log: string; env?: NodeJS.ProcessEnv; cwd?: string }): Promise<{ started?: Started; errors: string[] }> {
	const errors: string[] = [];
	for (const cmd of cands) {
		const fd = openSync(o.log, "a");
		try {
			const child = spawn(cmd.argv[0]!, cmd.argv.slice(1), { detached: true, stdio: ["ignore", fd, fd], shell: cmd.shell ?? false, cwd: o.cwd ?? homedir(), env: cleanEnv(o.env ?? process.env) });
			const ok = await new Promise<boolean>((resolve) => {
				child.once("spawn", () => resolve(true));
				child.once("error", (e) => {
					errors.push(`${cmd.label}: ${e.message}`);
					resolve(false);
				});
			});
			if (ok) {
				child.unref();
				return { started: { cmd, child }, errors };
			}
		} finally {
			closeSync(fd);
		}
	}
	return { errors };
}

/** The last lines of the start log (for the "no hub" page), empty when there is none. */
export function logTail(log: string, from = 0, lines = 6): string {
	try {
		if (statSync(log).size <= from) return "";
		return readFileSync(log, "utf8").slice(from).trim().split("\n").slice(-lines).join(" | ").slice(-600);
	} catch {
		return "";
	}
}
