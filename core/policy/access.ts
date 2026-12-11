/**
 * Filesystem allowlist for node sessions. A node may touch only its own folder, paths granted to it
 * (or an ancestor) with /grant, and the defaults from ~/.pi/hub/policy.json. Files matching a deny
 * pattern (keys, .env files …) stay hidden even inside allowed folders.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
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
	/** Tool name patterns no node session gets (e.g. ["web_search", "read_url"] = no web in nodes). See node-tools.ts. */
	nodeDenyTools: string[];
	/** Tool name patterns private nodes never get, on top of the web tools (which they never get anyway). */
	privateDenyTools: string[];
}

export const DEFAULT_POLICY: PolicyConfig = {
	sandbox: "bwrap",
	ro: ["~/.gitconfig", "~/.config/git", "~/.nix-profile"],
	rw: ["~/.npm", "~/.cache/nix"],
	deny: [".env", ".env.*", "*.pem", "*.key", "*.p12", "*.kdbx", "id_rsa*", "id_ed25519*", "id_ecdsa*", ".netrc", ".npmrc", ".pypirc", ".git-credentials", "credentials.json", "secrets.json"],
	env: [],
	private: ["~/Documents", "~/Pictures", "~/Photos", "~/Downloads", "~/Desktop", "~/Videos", "~/Music"],
	nodeDenyTools: [],
	privateDenyTools: [],
};

export const policyPath = () => join(hubDir(), "policy.json");

export const expand = (p: string) => (p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : resolve(p));

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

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
				nodeDenyTools: strings(raw.nodeDenyTools),
				privateDenyTools: strings(raw.privateDenyTools),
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
	/** Read and write: own folder, caches, rw grants. Also what bash sees read-write. */
	rw: string[];
	/** Explicitly readable: policy `ro`, ro grants. Also what bash sees read-only. */
	ro: string[];
	/** File tools may read the home folder, except `hidden`. Bash does not see it. */
	readHome: boolean;
	/** Never readable for this node: private folders (for normal nodes), vaults, hidden home entries. */
	hidden: string[];
	deny: string[];
	policy: PolicyConfig;
	/** Asks the user to allow a write outside `rw`. Returns the folder granted, or undefined for no. */
	askWrite?: (path: string) => Promise<string | undefined>;
}

/** Hidden entries of the home folder: everything starting with a dot (config, keys, histories, app data). */
function hiddenHomeEntries(): string[] {
	try {
		return readdirSync(homedir())
			.filter((n) => n.startsWith("."))
			.map((n) => join(homedir(), n));
	} catch {
		return [];
	}
}

/** Folders private nodes and vaults live in: hidden from normal nodes. */
export function privateRoots(graph: GraphStore, policy: PolicyConfig): string[] {
	const roots = policy.private.map(expand);
	for (const v of graph.listVaults()) roots.push(v.path);
	for (const n of graph.listNodes()) if (n.cwd && !tooBroad(n.cwd) && graph.isPrivate(n.id)) roots.push(n.cwd);
	return unique(roots.map(real));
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
	const priv = graph.isPrivate(node.id);
	// Private nodes run on the trusted model: they may read private folders too, but never hidden home entries.
	const hidden = [...hiddenHomeEntries(), ...(priv ? [] : privateRoots(graph, policy))];
	return { root, rw: unique(rw.map(real)), ro: unique(ro.map(real)), readHome: true, hidden: unique(hidden.map(real)), deny: policy.deny, policy };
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
	if (access.hidden.some((r) => within(target, r))) {
		throw new AccessError("path-private", `${target} is private or hidden for this node. Do not try other ways to reach it; ask the user instead.`);
	}
	if (!write && access.readHome && within(target, homedir())) return target;
	if (write) {
		throw new AccessError("write-outside-folder", `This node writes only inside ${access.root}. ${target} is outside; the user was not asked or said no.`);
	}
	throw new AccessError("path-not-granted", `${target} is outside the home folder. The user can allow it in the hub with: /grant ${slug} ${target}`);
}

/** Like checkPath, but a write outside the node's folder asks the user (once per folder) instead of failing. */
export async function checkPathAsync(access: NodeAccess, path: string, cwd: string, write: boolean, slug: string): Promise<string> {
	try {
		return checkPath(access, path, cwd, write, slug);
	} catch (e) {
		if (!(e instanceof AccessError) || e.rule !== "write-outside-folder" || !access.askWrite) throw e;
		const target = real(isAbsolute(path) ? path : join(cwd, path));
		const granted = await access.askWrite(target);
		if (!granted) throw e;
		access.rw.push(real(granted));
		return target;
	}
}

/** Whether a node may read the path (no exception). */
export function canRead(access: NodeAccess, path: string): boolean {
	try {
		checkPath(access, path, path, false, "");
		return true;
	} catch {
		return false;
	}
}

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
