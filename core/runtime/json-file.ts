import { chmodSync, closeSync, copyFileSync, existsSync, fsyncSync, openSync, readdirSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";

/** How many `<file>.before-gui-*` backups are kept per file; older ones are removed. */
export const KEEP_BACKUPS = 20;

function stamp(d = new Date()): string {
	const p = (n: number, w = 2) => String(n).padStart(w, "0");
	return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * Writes JSON atomically (unique temp file in the same folder, fsync, rename) after copying the
 * current file to `<file>.before-gui-YYYYMMDD-HHMMSS` (same naming as the hand-made
 * `.before-redpill-*` backups). The file mode is kept; a new file gets 0600, since these files can
 * hold secret references. Returns the backup path (undefined when there was no file yet).
 */
export function writeJsonWithBackup(path: string, data: unknown, newMode = 0o600): string | undefined {
	const exists = existsSync(path);
	const mode = exists ? statSync(path).mode & 0o777 : newMode;
	let backup: string | undefined;
	if (exists) {
		const base = `${path}.before-gui-${stamp()}`;
		backup = base;
		for (let i = 2; existsSync(backup); i++) backup = `${base}-${i}`;
		copyFileSync(path, backup);
		chmodSync(backup, mode);
	}
	const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
	try {
		const fd = openSync(tmp, "wx", mode);
		try {
			writeSync(fd, `${JSON.stringify(data, null, 2)}\n`);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		chmodSync(tmp, mode);
		renameSync(tmp, path);
	} catch (e) {
		rmSync(tmp, { force: true });
		throw e;
	}
	pruneBackups(path);
	return backup;
}

/** Keeps the newest KEEP_BACKUPS `.before-gui-*` copies of a file (names sort by time). */
export function pruneBackups(path: string, keep = KEEP_BACKUPS): void {
	const prefix = `${basename(path)}.before-gui-`;
	const old = readdirSync(dirname(path))
		.filter((f) => f.startsWith(prefix))
		.sort()
		.slice(0, -keep);
	for (const f of old) rmSync(join(dirname(path), f), { force: true });
}
