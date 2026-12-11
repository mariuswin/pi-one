import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import type { VaultKind } from "../graph/types.ts";

export interface VaultCandidate {
	path: string;
	kind: VaultKind;
	score: number;
	markdownFiles: number;
	hasObsidian: boolean;
	frontmatterFiles: number;
	wikilinkFiles: number;
	reasons: string[];
}

const SKIP = new Set(["node_modules", ".git", ".hg", ".svn", "target", "dist", "build", ".cache", ".venv", "venv", "__pycache__", ".direnv", ".trash"]);

export function isHome(path: string): boolean {
	return resolve(path) === resolve(homedir());
}

/** Counts Markdown files below a directory (bounded) and samples them for frontmatter and wikilinks. */
function inspect(dir: string, budget = { files: 4000 }): { md: string[]; hasObsidian: boolean } {
	const md: string[] = [];
	let hasObsidian = false;
	const walk = (d: string, depth: number) => {
		if (depth > 6 || budget.files <= 0) return;
		let entries: import("node:fs").Dirent[];
		try {
			entries = readdirSync(d, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of entries) {
			if (budget.files-- <= 0) return;
			if (e.isDirectory()) {
				if (e.name === ".obsidian" && d === dir) hasObsidian = true;
				if (e.name.startsWith(".") || SKIP.has(e.name)) continue;
				walk(join(d, e.name), depth + 1);
			} else if (e.isFile() && e.name.endsWith(".md")) md.push(join(d, e.name));
		}
	};
	walk(dir, 0);
	return { md, hasObsidian };
}

/** Scores a single directory as a vault candidate. */
export function scoreVault(dir: string): VaultCandidate {
	const { md, hasObsidian } = inspect(dir);
	let fm = 0;
	let wl = 0;
	for (const f of md.slice(0, 200)) {
		try {
			const head = readFileSync(f, "utf8").slice(0, 4000);
			if (head.startsWith("---\n") || head.startsWith("---\r\n")) fm++;
			if (/\[\[[^\]]+\]\]/.test(head)) wl++;
		} catch {
			// unreadable file
		}
	}
	const reasons: string[] = [];
	let score = 0;
	if (hasObsidian) {
		score += 10;
		reasons.push(".obsidian/ folder");
	}
	if (md.length >= 10) {
		score += Math.min(5, Math.floor(md.length / 10));
		reasons.push(`${md.length} Markdown files`);
	}
	if (fm >= 3) {
		score += 2;
		reasons.push(`${fm} with frontmatter`);
	}
	if (wl >= 3) {
		score += 3;
		reasons.push(`${wl} with [[wikilinks]]`);
	}
	return { path: resolve(dir), kind: hasObsidian ? "obsidian" : md.length ? "plain" : "other", score, markdownFiles: md.length, hasObsidian, frontmatterFiles: fm, wikilinkFiles: wl, reasons };
}

/**
 * Looks for vault-like folders below `root` (bounded depth). A folder qualifies with an .obsidian/
 * directory, or with ≥ 10 Markdown files and some frontmatter or wikilinks. Nested matches inside a
 * found vault are not reported. Callers must only pass folders the user named or confirmed.
 */
export function scanForVaults(root: string, opts: { maxDepth?: number; minScore?: number } = {}): VaultCandidate[] {
	const maxDepth = opts.maxDepth ?? 4;
	const minScore = opts.minScore ?? 4;
	const out: VaultCandidate[] = [];
	const walk = (d: string, depth: number) => {
		const c = scoreVault(d);
		if (c.hasObsidian || (c.score >= minScore && (c.frontmatterFiles + c.wikilinkFiles > 0 || c.markdownFiles >= 30))) {
			out.push(c);
			// An Obsidian vault is a vault; do not look for vaults inside it.
			if (c.hasObsidian) return;
		}
		if (depth >= maxDepth) return;
		let entries: import("node:fs").Dirent[];
		try {
			entries = readdirSync(d, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of entries) {
			if (e.isDirectory() && !e.name.startsWith(".") && !SKIP.has(e.name)) walk(join(d, e.name), depth + 1);
		}
	};
	walk(resolve(root), 0);
	const inside = (c: VaultCandidate, o: VaultCandidate) => c.path.startsWith(`${o.path}/`);
	// A plain folder whose notes mostly live in detected sub-vaults is just a container: drop it.
	const kept = out.filter((p) => {
		if (p.hasObsidian) return true;
		const subs = out.filter((c) => inside(c, p) && !out.some((m) => m !== c && inside(c, m) && inside(m, p)));
		const covered = subs.reduce((s, c) => s + c.markdownFiles, 0);
		return !(subs.length && covered >= 0.8 * p.markdownFiles);
	});
	// Then drop plain candidates nested in a kept candidate.
	return kept.filter((c) => c.hasObsidian || !kept.some((o) => o !== c && inside(c, o))).sort((a, b) => b.score - a.score);
}

export const TASKS_FOLDER = process.env.PI_HUB_TASKS_FOLDER ?? "Aufgaben";

/** Default layout of a new vault. */
export const VAULT_LAYOUT: { path: string; content?: string }[] = [
	{ path: "00 Inbox" },
	{ path: "10 Projects" },
	{ path: "20 Areas" },
	{ path: "30 Resources" },
	{ path: "40 Archive" },
	{ path: "Templates" },
	{ path: TASKS_FOLDER },
	{
		path: "Index.md",
		content: `---\ntype: index\n---\n# Index\n\n- [[00 Inbox]]: quick capture, sorted later\n- [[10 Projects]]: one note or folder per project with a goal and an end\n- [[20 Areas]]: ongoing areas of responsibility\n- [[30 Resources]]: reference material\n- [[40 Archive]]: finished or inactive material\n- ${TASKS_FOLDER}/: task lists generated by the hub (Obsidian Tasks format)\n`,
	},
	{
		path: "Templates/Note.md",
		content: `---\ntitle: {{title}}\ncreated: {{date}}\ntags: []\n---\n# {{title}}\n\n`,
	},
	{ path: ".obsidian/app.json", content: `{\n  "newFileLocation": "folder",\n  "newFileFolderPath": "00 Inbox"\n}\n` },
];

/** Creates a vault with the default layout. Refuses non-empty folders. Returns the created paths. */
export function createVault(path: string): string[] {
	const root = resolve(path);
	if (existsSync(root) && statSync(root).isDirectory() && readdirSync(root).length > 0) {
		throw new Error(`${root} is not empty. Use /vault scan to register an existing vault.`);
	}
	mkdirSync(root, { recursive: true });
	const created: string[] = [];
	for (const item of VAULT_LAYOUT) {
		const p = join(root, item.path);
		if (item.content === undefined) mkdirSync(p, { recursive: true });
		else {
			mkdirSync(join(p, ".."), { recursive: true });
			writeFileSync(p, item.content);
		}
		created.push(item.path);
	}
	return created;
}

export function isGitRepo(path: string): boolean {
	try {
		execFileSync("git", ["-C", path, "rev-parse", "--is-inside-work-tree"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

/** Initializes git and commits the current state (so later changes are reversible). */
export function gitSnapshot(path: string, message: string, init = false): void {
	if (init) execFileSync("git", ["-C", path, "init", "-q"]);
	execFileSync("git", ["-C", path, "add", "-A"]);
	try {
		execFileSync("git", ["-C", path, "-c", "user.name=pi-one", "-c", "user.email=pi-one@localhost", "commit", "-q", "-m", message], { stdio: "ignore" });
	} catch {
		// nothing to commit
	}
}

export function vaultTitle(path: string): string {
	return basename(resolve(path)) || "Vault";
}

export function relPath(root: string, p: string): string {
	return relative(root, p) || ".";
}
