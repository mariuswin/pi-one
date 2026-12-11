/**
 * Filesystem allowlist for node sessions. A node may touch only its own folder, paths granted to it
 * (or an ancestor) with /grant, and the defaults from ~/.pi/hub/policy.json. Files matching a deny
 * pattern (keys, .env files …) stay hidden even inside allowed folders.
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { GraphStore } from "../graph/store.ts";
import type { NodeRow } from "../graph/types.ts";
import { hubDir } from "../paths.ts";

export interface PolicyConfig {
	/** "bwrap" (default): bash runs in a bubblewrap sandbox; without bwrap, bash is refused. "off": no sandbox. */
	sandbox: "bwrap" | "off";
	/** Read-only paths every node gets. `~` expands to the home folder. */
	ro: string[];
	/** Read-write paths every node gets. */
	rw: string[];
	/** File name patterns (`*` wildcard) that stay hidden everywhere. */
	deny: string[];
	/** Extra environment variable names passed into the sandbox. */
	env: string[];
	/** Folders whose nodes are private by default (new nodes and /onboard). */
	private: string[];
}

export const DEFAULT_POLICY: PolicyConfig = {
	sandbox: "bwrap",
	ro: ["~/.gitconfig", "~/.config/git", "~/.nix-profile"],
	rw: ["~/.npm", "~/.cache/nix"],
	deny: [".env", ".env.*", "*.pem", "*.key", "*.p12", "*.kdbx", "id_rsa*", "id_ed25519*", "id_ecdsa*", ".netrc", ".npmrc", ".pypirc", ".git-credentials", "credentials.json", "secrets.json"],
	env: [],
	private: ["~/Documents", "~/Pictures", "~/Photos", "~/Downloads", "~/Desktop", "~/Videos", "~/Music"],
};

export const policyPath = () => join(hubDir(), "policy.json");

const expand = (p: string) => (p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : resolve(p));

/** Reads ~/.pi/hub/policy.json; missing keys take the defaults. Lists replace the defaults unless prefixed in `extra*`. */
export function loadPolicy(path = policyPath()): { policy: PolicyConfig; error?: string } {
	if (!existsSync(path)) return { policy: DEFAULT_POLICY };
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<PolicyConfig> & { extraRo?: string[]; extraRw?: string[]; extraDeny?: string[]; extraPrivate?: string[] };
		return {
			policy: {
				sandbox: raw.sandbox === "off" ? "off" : "bwrap",
				ro: [...(raw.ro ?? DEFAULT_POLICY.ro), ...(raw.extraRo ?? [])],
				rw: [...(raw.rw ?? DEFAULT_POLICY.rw), ...(raw.extraRw ?? [])],
				deny: [...(raw.deny ?? DEFAULT_POLICY.deny), ...(raw.extraDeny ?? [])],
				env: raw.env ?? [],
				private: [...(raw.private ?? DEFAULT_POLICY.private), ...(raw.extraPrivate ?? [])],
			},
		};
	} catch (e) {
		// A broken policy file must not open everything up: keep the defaults.
		return { policy: DEFAULT_POLICY, error: `Cannot read ${path}: ${(e as Error).message}. Using the defaults.` };
	}
}

export interface NodeAccess {
	/** The folder the node works in (bash cwd). */
	root: string;
	rw: string[];
	ro: string[];
	deny: string[];
	policy: PolicyConfig;
}

/** Folders too broad to hand to a node as a whole. */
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

export function nodeAccess(graph: GraphStore, node: NodeRow, policy = loadPolicy().policy): NodeAccess {
	const root = node.cwd && !tooBroad(node.cwd) ? resolve(node.cwd) : workspaceOf(node.slug);
	const rw = [root, ...policy.rw.map(expand)];
	const ro = policy.ro.map(expand);
	for (const g of graph.effectiveGrants(node.id)) (g.mode === "rw" ? rw : ro).push(g.path);
	return { root, rw: unique(rw.map(real)), ro: unique(ro.map(real)), deny: policy.deny, policy };
}

const unique = (xs: string[]) => [...new Set(xs)];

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

export function globToRegExp(glob: string): RegExp {
	return new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
}

export function isDenied(path: string, deny: string[]): boolean {
	const name = basename(path);
	return deny.some((d) => globToRegExp(d).test(name));
}

export class AccessError extends Error {
	constructor(
		readonly rule: string,
		message: string,
	) {
		super(`Rejected by rule "${rule}": ${message}`);
		this.name = "AccessError";
	}
}

/** Throws AccessError unless the node may read (or write) the path. Returns the resolved real path. */
export function checkPath(access: NodeAccess, path: string, cwd: string, write: boolean, slug: string): string {
	const target = real(isAbsolute(path) ? path : join(cwd, path));
	if (isDenied(target, access.deny)) {
		throw new AccessError("path-denied", `${target} matches a protected pattern (keys, .env, credentials). Ask the user to look at it.`);
	}
	if (access.rw.some((r) => within(target, r))) return target;
	if (!write && access.ro.some((r) => within(target, r))) return target;
	const how = write ? "write to" : "read";
	throw new AccessError(
		"path-not-granted",
		`This node may not ${how} ${target}. Allowed: ${[...access.rw, ...(write ? [] : access.ro)].join(", ")}. ` +
			`The user can grant it in the hub with: /grant ${slug} ${target}${write ? " --rw" : ""}`,
	);
}
