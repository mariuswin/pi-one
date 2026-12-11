import { execFile } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

/** The Beads version this package is tested with. Other versions get a warning. */
export const BD_VERSION = "1.4.0";

export const BD_INSTALL_HINT =
	`Beads (bd) ${BD_VERSION} is not installed. Install the release binary, e.g.\n` +
	`  curl -fsSL https://raw.githubusercontent.com/gastownhall/beads/main/scripts/install.sh | bash\n` +
	`  or: npm install -g @beads/bd@${BD_VERSION}   or: brew install beads\n` +
	`  Nix users: nix profile install github:mariuswin/pi-one#bd\n` +
	`The rest of the hub keeps working without it.`;

export class BdMissingError extends Error {
	constructor() {
		super(BD_INSTALL_HINT);
		this.name = "BdMissingError";
	}
}

export class BdError extends Error {
	constructor(
		message: string,
		readonly args: string[],
		readonly exitCode: number | null,
	) {
		super(message);
		this.name = "BdError";
	}
}

export interface BdOptions {
	/** The .beads directory of the central database. */
	beadsDir: string;
	/** bd binary (default: `bd` from PATH, or $PI_HUB_BD). */
	bin?: string;
	timeoutMs?: number;
	/** Extra environment (tests set HOME so bd's global config stays out of the real home). */
	env?: Record<string, string>;
}

/** Thin JSON wrapper around the bd CLI. Every call sets BEADS_DIR, so bd never touches a git repo. */
export class BdClient {
	readonly bin: string;
	private initPromise: Promise<void> | undefined;
	private queue: Promise<unknown> = Promise.resolve();

	constructor(readonly opts: BdOptions) {
		this.bin = opts.bin ?? process.env.PI_HUB_BD ?? "bd";
	}

	private exec(args: string[]): Promise<{ stdout: string; stderr: string; code: number | null }> {
		mkdirSync(dirname(this.opts.beadsDir), { recursive: true });
		return new Promise((resolve, reject) => {
			execFile(
				this.bin,
				args,
				{
					cwd: dirname(this.opts.beadsDir),
					timeout: this.opts.timeoutMs ?? 60_000,
					maxBuffer: 64 * 1024 * 1024,
					env: { ...process.env, ...this.opts.env, BEADS_DIR: this.opts.beadsDir, BD_NON_INTERACTIVE: "1", NO_COLOR: "1" },
				},
				(err, stdout, stderr) => {
					if (err && (err as NodeJS.ErrnoException).code === "ENOENT") return reject(new BdMissingError());
					const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
					resolve({ stdout, stderr, code });
				},
			);
		});
	}

	/** Runs bd calls one at a time (embedded Dolt is single-writer). */
	private serial<T>(fn: () => Promise<T>): Promise<T> {
		const p = this.queue.then(fn, fn);
		this.queue = p.catch(() => undefined);
		return p;
	}

	async version(): Promise<string> {
		const r = await this.exec(["version"]);
		return /bd version (\S+)/.exec(r.stdout)?.[1] ?? "unknown";
	}

	/** Creates the central database on first use. */
	ensureInit(): Promise<void> {
		this.initPromise ??= (async () => {
			if (existsSync(this.opts.beadsDir)) return;
			mkdirSync(dirname(this.opts.beadsDir), { recursive: true });
			const r = await this.exec(["init", "--prefix", "hub", "--quiet", "--stealth", "--non-interactive"]);
			if (r.code !== 0) throw new BdError(`bd init failed: ${r.stderr || r.stdout}`, ["init"], r.code);
		})().catch((e) => {
			this.initPromise = undefined;
			throw e;
		});
		return this.initPromise;
	}

	/** Runs `bd <args> --json` and returns parsed JSON. Throws BdError with bd's message on failure. */
	json<T = unknown>(args: string[]): Promise<T> {
		return this.serial(async () => {
			await this.ensureInit();
			const full = [...args, "--json"];
			const r = await this.exec(full);
			let parsed: unknown;
			try {
				parsed = r.stdout.trim() ? JSON.parse(r.stdout) : undefined;
			} catch {
				parsed = undefined;
			}
			const errMsg = (parsed as { error?: string } | undefined)?.error;
			if (r.code !== 0 || errMsg) {
				const failed = (parsed as { failed?: { error: string }[] } | undefined)?.failed?.map((f) => f.error).join("; ");
				throw new BdError(failed || errMsg || r.stderr.trim() || `bd exited with ${r.code}`, full, r.code);
			}
			return parsed as T;
		});
	}
}
