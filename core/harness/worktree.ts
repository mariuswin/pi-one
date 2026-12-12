/**
 * Git worktrees for delegated jobs: a lane (one session of one harness in one node) may run in its
 * own checkout of the node's repository, on its own branch, so parallel jobs on one node never
 * write over each other's files. The worktree lives under ~/.pi/hub/worktrees/<node>/<name>, next
 * to a small JSON file with what is needed to report and clean it up after a restart (repo, branch,
 * base commit). The node's folder and its uncommitted changes stay untouched; merging the branch
 * back is left to the user (or the hub, when asked).
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { hubDir } from "../paths.ts";
import { real, within } from "../policy/access.ts";
import { ToolRuleError } from "../tools.ts";

export interface Worktree {
	/** Name: <job id>-<time>, unique per node. */
	name: string;
	node: string;
	/** The checkout. */
	path: string;
	/** Where the agent works: the checkout plus the node folder's place inside its repository. */
	cwd: string;
	branch: string;
	/** Top folder of the node's repository and its shared git directory (objects, refs). */
	repo: string;
	gitDir: string;
	/** Commit the branch started from. */
	base: string;
	job: string;
	createdAt: string;
}

export interface WorktreeStatus {
	/** Commits on the branch since `base`. */
	ahead: number;
	/** Changed or new files not committed yet. */
	dirty: number;
	/** The checkout is gone (removed by hand). */
	missing: boolean;
}

export const worktreesRoot = () => join(hubDir(), "worktrees");

/** Runs git for the hub itself (outside the sandbox), so the repository's hooks are switched off. */
function git(cwd: string, args: string[]): string {
	return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).trim();
}

function gitError(e: unknown): string {
	const err = e as { stderr?: string; message?: string };
	return (err.stderr?.toString().trim() || err.message || String(e)).split("\n").slice(-2).join(" ");
}

/** Creates a worktree of the repository the node folder belongs to, on a new branch from its HEAD. */
export function createWorktree(nodeRoot: string, slug: string, jobId: string): Worktree {
	let top: string, common: string, base: string;
	try {
		top = real(git(nodeRoot, ["rev-parse", "--show-toplevel"]));
		common = real(resolve(nodeRoot, git(nodeRoot, ["rev-parse", "--git-common-dir"])));
	} catch {
		throw new ToolRuleError("no-git-repo", `The folder of "${slug}" (${nodeRoot}) is not in a git repository; a worktree needs one. Run without a worktree.`);
	}
	try {
		base = git(top, ["rev-parse", "--verify", "HEAD^{commit}"]);
	} catch {
		throw new ToolRuleError("no-git-repo", `The repository of "${slug}" has no commit yet; a worktree starts from HEAD.`);
	}
	const name = `${jobId}-${Date.now().toString(36)}`;
	const path = join(worktreesRoot(), slug, name);
	const branch = `pi-one/${slug}/${name}`;
	mkdirSync(dirname(path), { recursive: true });
	try {
		git(top, ["worktree", "add", "--quiet", "-b", branch, path, base]);
	} catch (e) {
		throw new ToolRuleError("worktree-failed", `git worktree add failed: ${gitError(e)}`);
	}
	const sub = relative(top, real(nodeRoot));
	const wt: Worktree = { name, node: slug, path, cwd: sub ? join(path, sub) : path, branch, repo: top, gitDir: common, base, job: jobId, createdAt: new Date().toISOString() };
	writeFileSync(`${path}.json`, `${JSON.stringify(wt, null, "\t")}\n`, { mode: 0o600 });
	return wt;
}

/** All worktrees pi-one made (also those of earlier hub runs), newest first; optionally of one node. */
export function listWorktrees(slug?: string): Worktree[] {
	const root = worktreesRoot();
	if (!existsSync(root)) return [];
	const out: Worktree[] = [];
	for (const node of slug ? [slug] : readdirSync(root)) {
		const dir = join(root, node);
		if (!existsSync(dir)) continue;
		for (const f of readdirSync(dir)) {
			if (!f.endsWith(".json")) continue;
			try {
				out.push(JSON.parse(readFileSync(join(dir, f), "utf8")) as Worktree);
			} catch {
				// a broken metadata file: not ours to guess
			}
		}
	}
	return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** The folder lies under the worktrees root (also when its worktree has been removed). */
export const inWorktrees = (cwd: string | null | undefined): boolean => !!cwd && within(resolve(cwd), worktreesRoot());

/** The worktree a folder (a session's cwd) lies in, if it is one of ours. */
export function worktreeOf(cwd: string | null | undefined): Worktree | undefined {
	if (!cwd || !inWorktrees(cwd)) return undefined;
	return listWorktrees().find((w) => within(resolve(cwd), w.path));
}

export function worktreeStatus(wt: Worktree): WorktreeStatus {
	if (!existsSync(wt.path)) return { ahead: 0, dirty: 0, missing: true };
	let ahead = 0;
	let dirty = 0;
	try {
		ahead = Number(git(wt.path, ["rev-list", "--count", `${wt.base}..HEAD`])) || 0;
	} catch {
		// unknown
	}
	try {
		dirty = git(wt.path, ["status", "--porcelain"]).split("\n").filter(Boolean).length;
	} catch {
		// unknown
	}
	return { ahead, dirty, missing: false };
}

/** One line for results and lists: where the work is and how to take it over. */
export function describeWorktree(wt: Worktree, s = worktreeStatus(wt)): string {
	if (s.missing) return `worktree ${wt.path} is gone (branch ${wt.branch})`;
	const parts = [`${s.ahead} commit${s.ahead === 1 ? "" : "s"} on branch ${wt.branch}`];
	if (s.dirty) parts.push(`${s.dirty} uncommitted file${s.dirty === 1 ? "" : "s"}`);
	return `worktree ${wt.path}: ${parts.join(", ")} (from ${wt.base.slice(0, 8)}; merge into ${wt.repo} with \`git merge ${wt.branch}\`)`;
}

/**
 * Removes a worktree. Uncommitted changes are kept unless `force`. The branch is deleted only when
 * it has no commits of its own; else it stays for merging.
 */
export function removeWorktree(wt: Worktree, force = false): string {
	const s = worktreeStatus(wt);
	if (s.dirty && !force) throw new ToolRuleError("worktree-dirty", `Worktree ${wt.name} has ${s.dirty} uncommitted file(s). Commit them there, or remove with force to drop them.`);
	try {
		if (!s.missing) git(wt.repo, ["worktree", "remove", ...(force ? ["--force"] : []), wt.path]);
		else git(wt.repo, ["worktree", "prune"]);
	} catch (e) {
		throw new ToolRuleError("worktree-failed", `git worktree remove failed: ${gitError(e)}`);
	}
	let branch = `branch ${wt.branch} kept (${s.ahead} commit${s.ahead === 1 ? "" : "s"})`;
	if (!s.ahead) {
		try {
			git(wt.repo, ["branch", "-D", wt.branch]);
			branch = `branch ${wt.branch} deleted (no commits)`;
		} catch {
			branch = `branch ${wt.branch} kept`;
		}
	}
	rmSync(`${wt.path}.json`, { force: true });
	return `Removed worktree ${wt.name}; ${branch}.`;
}
