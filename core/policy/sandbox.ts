/**
 * Runs node shell commands in a bubblewrap sandbox: only system folders (read-only), the node's
 * allowed paths, a private /tmp and /proc, and a cleaned environment (no API keys, no keyring or
 * D-Bus sockets, no other processes).
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { BashOperations } from "@earendil-works/pi-coding-agent";
import { isDenied, type NodeAccess, real, within } from "./access.ts";

let bwrapPath: string | null | undefined;

/** Path of bwrap, or null when it is not installed (or not Linux). */
export function findBwrap(): string | null {
	if (bwrapPath !== undefined) return bwrapPath;
	if (process.platform !== "linux") return (bwrapPath = null);
	// Absolute path: bwrap itself is started with an empty environment.
	const r = spawnSync("sh", ["-c", "command -v bwrap"], { encoding: "utf8" });
	const path = r.status === 0 ? r.stdout.trim() : "";
	bwrapPath = path && spawnSync(path, ["--version"]).status === 0 ? path : null;
	return bwrapPath;
}

/** System folders mounted read-only. Missing ones are skipped. */
const SYSTEM_RO = ["/nix", "/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/etc", "/opt", "/sys", "/run/current-system", "/run/systemd/resolve", "/run/opengl-driver"];

/** Environment variables passed into the sandbox; everything else (API keys, tokens, sockets) is dropped. */
const ENV_PASS = /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LANGUAGE|LC_[A-Z]+|TERM|COLORTERM|TZ|TZDIR|EDITOR|PAGER|NIX_PATH|NIX_SSL_CERT_FILE|SSL_CERT_FILE|SSL_CERT_DIR|LOCALE_ARCHIVE|XDG_CONFIG_DIRS|XDG_DATA_DIRS|PI_[A-Z_]+)$/;

export function sandboxEnv(env: NodeJS.ProcessEnv, extra: string[] = []): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(env)) if (v !== undefined && (ENV_PASS.test(k) || extra.includes(k))) out[k] = v;
	// Secret-looking PI_* values never pass, whatever their name.
	for (const k of Object.keys(out)) if (/KEY|TOKEN|SECRET|PASSWORD/i.test(k) && !extra.includes(k)) delete out[k];
	return out;
}

const SKIP_DIRS = new Set(["node_modules", ".git", ".direnv", "dist", "build", "target", ".venv", "__pycache__", ".cache"]);

/** Files matching deny patterns below the allowed folders (bounded walk), to be masked in the sandbox. */
export function deniedFiles(roots: string[], deny: string[], maxEntries = 50_000): string[] {
	const out: string[] = [];
	let seen = 0;
	const walk = (dir: string, depth: number) => {
		if (depth > 8 || seen > maxEntries) return;
		let entries: import("node:fs").Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of entries) {
			if (++seen > maxEntries) return;
			const p = join(dir, e.name);
			if (e.isDirectory()) {
				if (!SKIP_DIRS.has(e.name)) walk(p, depth + 1);
			} else if (e.isFile() && isDenied(p, deny)) out.push(p);
		}
	};
	for (const r of roots) if (existsSync(r)) walk(r, 0);
	return out;
}

const maskCache = new Map<string, { at: number; files: string[] }>();

function masks(access: NodeAccess): string[] {
	const key = [...access.rw, ...access.ro].join("\0");
	const hit = maskCache.get(key);
	if (hit && Date.now() - hit.at < 30_000) return hit.files;
	const files = deniedFiles([...access.rw, ...access.ro], access.deny);
	maskCache.set(key, { at: Date.now(), files });
	return files;
}

/** bwrap arguments for a command run in `cwd`. */
export function bwrapArgs(access: NodeAccess, cwd: string, env: Record<string, string>, extraRw: string[] = []): string[] {
	const a = ["--die-with-parent", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup-try", "--new-session"];
	a.push("--tmpfs", "/run");
	for (const p of SYSTEM_RO) a.push("--ro-bind-try", p, p);
	a.push("--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--dir", homedir());
	for (const p of access.ro) a.push("--ro-bind-try", p, p);
	for (const p of [...access.rw, ...extraRw]) a.push("--bind-try", p, p);
	for (const f of masks(access)) a.push("--ro-bind", "/dev/null", f);
	a.push("--chdir", cwd, "--clearenv");
	for (const [k, v] of Object.entries(env)) a.push("--setenv", k, v);
	return a;
}

/** BashOperations that run every command inside the sandbox. */
/**
 * Starts argv inside the sandbox (own process group). extraRw: additional read-write paths, e.g. the
 * state folder of a CLI agent. Returns undefined when bwrap is not available.
 */
export function spawnSandboxed(
	access: NodeAccess,
	cwd: string,
	argv: string[],
	/** passEnv: variable names that pass the environment filter (a harness's configured env). */
	opts: { env?: NodeJS.ProcessEnv; extraRw?: string[]; stdin?: boolean; passEnv?: string[] } = {},
): ChildProcess | undefined {
	const bwrap = findBwrap();
	if (!bwrap) return undefined;
	// The session folder may be broader than the node folder (e.g. the home folder): run in the node folder then.
	if (![...access.rw, ...access.ro].some((r) => within(real(cwd), r))) cwd = access.root;
	const env = sandboxEnv({ ...process.env, ...opts.env }, [...(access.policy.env ?? []), ...(opts.passEnv ?? [])]);
	env.HOME = homedir();
	return spawn(bwrap, [...bwrapArgs(access, cwd, env, opts.extraRw), ...argv], {
		stdio: [opts.stdin ? "pipe" : "ignore", "pipe", "pipe"],
		detached: true,
		env: {},
	});
}

/** Kills a process group started by spawnSandboxed. */
export function killGroup(child: ChildProcess): void {
	try {
		if (child.pid) process.kill(-child.pid, "SIGKILL");
	} catch {
		// already gone
	}
}

export const SANDBOX_MISSING =
	"Sandbox unavailable: bubblewrap (bwrap) is not installed, so this node cannot run commands.\n" +
	'Install bubblewrap, or set "sandbox": "off" in ~/.pi/hub/policy.json to run without a sandbox.\n';

/** BashOperations that run every command inside the sandbox. */
export function sandboxedBash(access: NodeAccess, shell = "bash"): BashOperations {
	return {
		exec: (command, cwd, options) =>
			new Promise((resolvePromise, rejectPromise) => {
				const child = spawnSandboxed(access, cwd, [shell, "-c", command], { env: options.env });
				if (!child) {
					options.onData(Buffer.from(SANDBOX_MISSING));
					resolvePromise({ exitCode: 126 });
					return;
				}
				const kill = () => killGroup(child);
				let timedOut = false;
				const timer = options.timeout
					? setTimeout(() => {
							timedOut = true;
							kill();
						}, options.timeout * 1000)
					: undefined;
				if (options.signal?.aborted) kill();
				else options.signal?.addEventListener("abort", kill, { once: true });
				child.stdout!.on("data", (d: Buffer) => options.onData(d));
				child.stderr!.on("data", (d: Buffer) => options.onData(d));
				child.on("error", (e) => {
					options.onData(Buffer.from(`${e.message}\n`));
					resolvePromise({ exitCode: 127 });
				});
				child.on("close", (code, signal) => {
					if (timer) clearTimeout(timer);
					options.signal?.removeEventListener("abort", kill);
					// Same contract as pi's local backend: abort and timeout are errors.
					if (options.signal?.aborted) return rejectPromise(new Error("aborted"));
					if (timedOut) return rejectPromise(new Error(`timeout:${options.timeout}`));
					resolvePromise({ exitCode: code ?? (signal ? 128 + 9 : null) });
				});
			}),
	};
}
