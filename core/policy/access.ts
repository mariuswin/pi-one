/**
 * ~/.pi/hub/policy.json: which folders are private (their nodes run only on the trusted `private`
 * model) and which tools node sessions never get. Keys of older versions (sandbox, ro, rw, deny,
 * env: the path allowlist of pi-one's own node runtime) are ignored.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { hubDir } from "../paths.ts";

export interface PolicyConfig {
	/** Folders whose nodes are private by default (new nodes and /onboard). */
	private: string[];
	/** Tool name patterns no node session gets (e.g. ["web_search", "read_url"] = no web in nodes). See node-tools.ts. */
	nodeDenyTools: string[];
	/** Tool name patterns private nodes never get, on top of the web tools (which they never get anyway). */
	privateDenyTools: string[];
}

export const DEFAULT_POLICY: PolicyConfig = {
	private: ["~/Documents", "~/Pictures", "~/Photos", "~/Downloads", "~/Desktop", "~/Videos", "~/Music"],
	nodeDenyTools: [],
	privateDenyTools: [],
};

export const policyPath = () => join(hubDir(), "policy.json");

export const expand = (p: string) => (p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : resolve(p));

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** Reads ~/.pi/hub/policy.json; missing keys take the defaults (`extraPrivate` adds to the default folders). */
export function loadPolicy(path = policyPath()): { policy: PolicyConfig; error?: string } {
	if (!existsSync(path)) return { policy: DEFAULT_POLICY };
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<PolicyConfig> & { extraPrivate?: string[] };
		return {
			policy: {
				private: [...(raw.private ?? DEFAULT_POLICY.private), ...(raw.extraPrivate ?? [])],
				nodeDenyTools: strings(raw.nodeDenyTools),
				privateDenyTools: strings(raw.privateDenyTools),
			},
		};
	} catch (e) {
		// A broken policy file must not make private folders normal: keep the defaults.
		return { policy: DEFAULT_POLICY, error: `Cannot read ${path}: ${(e as Error).message}. Using the defaults.` };
	}
}

/** Folders too broad to be one project. */
export function tooBroad(path: string): boolean {
	const p = resolve(path);
	const home = homedir();
	return p === sep || p === home || home.startsWith(p + sep) || p === resolve(hubDir());
}

/** True when nodes working in this folder should be private by default. */
export function privateByPath(cwd: string, policy = loadPolicy().policy): boolean {
	const p = real(cwd);
	return tooBroad(p) || policy.private.map((x) => real(expand(x))).some((r) => within(p, r));
}

/** Workspace of nodes without a usable folder of their own. */
export const workspaceOf = (slug: string) => join(hubDir(), "nodes", slug);

/** realpath of the path, or of its nearest existing ancestor plus the rest (for files not created yet). */
export function real(path: string): string {
	let p = resolve(path);
	const rest: string[] = [];
	for (;;) {
		try {
			return join(realpathSync(p), ...rest);
		} catch {
			const parent = dirname(p);
			if (parent === p) return resolve(path);
			rest.unshift(basename(p));
			p = parent;
		}
	}
}

export const within = (path: string, root: string) => {
	const r = relative(root, path);
	return r === "" || (!r.startsWith("..") && !isAbsolute(r));
};

/** Writes policy.json, keeping keys it does not touch. */
export function savePolicy(patch: Record<string, unknown>, path = policyPath()): void {
	let raw: Record<string, unknown> = {};
	try {
		raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
	} catch {
		// new file
	}
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify({ ...raw, ...patch }, null, 2)}\n`);
}
