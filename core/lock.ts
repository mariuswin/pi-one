import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hubDir } from "./paths.ts";

export interface LockInfo {
	pid: number;
	/** Who holds it: the hub's pi mode ("tui", "rpc" under agent-shell), "hub" (a hub turn in a node) or "direct" (a node's own session). */
	owner: string;
	since: string;
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "EPERM";
	}
}

export const lockPath = (name: string) => join(hubDir(), `${name}.lock`);

/** Held while the user works in a node's own session (pi opened on it, e.g. by `M-m J` in Emacs). */
export const nodeLockName = (nodeId: string) => `node-${nodeId}`;

/** The live holder of a lock, if any (stale locks of dead processes are ignored). */
export function lockHolder(name: string): LockInfo | undefined {
	try {
		const info = JSON.parse(readFileSync(lockPath(name), "utf8")) as LockInfo;
		return info.pid && alive(info.pid) ? info : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Takes a lock file for this process. Returns the other holder when a live process has it.
 * Only one process may host node sessions: two hubs writing the same session files would corrupt them.
 */
export function acquireLock(name: string, owner: string, pid = process.pid): { ok: true; release: () => void } | { ok: false; holder: LockInfo } {
	mkdirSync(hubDir(), { recursive: true });
	const path = lockPath(name);
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			writeFileSync(path, JSON.stringify({ pid, owner, since: new Date().toISOString() }), { flag: "wx" });
			return {
				ok: true,
				release: () => {
					if (lockHolder(name)?.pid === pid) rmSync(path, { force: true });
				},
			};
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
			const holder = lockHolder(name);
			if (holder && holder.pid !== pid) return { ok: false, holder };
			// Stale (dead process) or our own: take it over.
			rmSync(path, { force: true });
		}
	}
	throw new Error(`Could not take the lock ${path}.`);
}
