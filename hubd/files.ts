/**
 * File access of the GUI. The GUI is the user, but a local web server is still a target (other
 * local programs, a malicious page that learned the port), so files are limited to the folders of
 * nodes, the vaults and the task views; hidden entries and secret files (policy deny list) are
 * refused; only Markdown can be written.
 */
import { mkdirSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, relative, sep } from "node:path";
import type { GraphStore } from "../core/graph/store.ts";
import { hubPaths } from "../core/paths.ts";
import { isDenied, loadPolicy, real, tooBroad, within } from "../core/policy/access.ts";

export const MARKDOWN = new Set([".md", ".markdown"]);
export const IMAGE_TYPES: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".svg": "image/svg+xml",
	".avif": "image/avif",
};

export class FileAccessError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

/** Folders the GUI may open files in. A node working in the whole home folder does not count. */
export function fileRoots(graph: GraphStore): string[] {
	const roots = [
		...graph.listNodes({ status: ["active", "dormant"] }).map((n) => n.cwd),
		...graph.listVaults().map((v) => v.path),
		hubPaths.views(),
	].filter((p): p is string => !!p && !tooBroad(p));
	return [...new Set(roots.map(real))];
}

/** Resolves and checks a path; returns the real path. */
export function checkFile(graph: GraphStore, path: string, mode: "read" | "write" | "asset"): string {
	if (!path || !path.startsWith(sep)) throw new FileAccessError(400, "An absolute path is needed.");
	const p = real(path);
	const root = fileRoots(graph).find((r) => within(p, r));
	if (!root) throw new FileAccessError(403, "This file is outside the folders of your nodes, vaults and task views.");
	if (relative(root, p).split(sep).some((seg) => seg.startsWith("."))) throw new FileAccessError(403, "Hidden files and folders are not opened.");
	if (isDenied(p, loadPolicy().policy.deny)) throw new FileAccessError(403, "This looks like a secret file; it is not opened.");
	const ext = extname(p).toLowerCase();
	if (mode === "asset" ? !(ext in IMAGE_TYPES) && !MARKDOWN.has(ext) : !MARKDOWN.has(ext)) {
		throw new FileAccessError(403, mode === "write" ? "Only Markdown files can be written." : "Only Markdown files and images are opened.");
	}
	return p;
}

/** Writes via a temp file and rename, so watchers (task views) never see half a file. */
export function writeMarkdown(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = join(dirname(path), `.${basename(path)}.hubd-tmp`);
	writeFileSync(tmp, content);
	renameSync(tmp, path);
}

const SKIP = new Set(["node_modules", "target", "dist", "build", "result", "coverage", "__pycache__"]);

/** Markdown files below a folder (bounded: depth 5, 400 files), newest first. */
export function listMarkdown(root: string, max = 400): { path: string; rel: string; mtime: string; size: number }[] {
	const out: { path: string; rel: string; mtime: string; size: number }[] = [];
	const walk = (dir: string, depth: number) => {
		if (depth > 5 || out.length >= max) return;
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of entries) {
			if (out.length >= max) return;
			if (e.name.startsWith(".") || SKIP.has(e.name)) continue;
			const p = join(dir, e.name);
			if (e.isDirectory()) walk(p, depth + 1);
			else if (e.isFile() && MARKDOWN.has(extname(e.name).toLowerCase())) {
				try {
					const s = statSync(p);
					out.push({ path: p, rel: relative(root, p), mtime: s.mtime.toISOString(), size: s.size });
				} catch {
					// vanished meanwhile
				}
			}
		}
	};
	walk(root, 0);
	return out.sort((a, b) => b.mtime.localeCompare(a.mtime));
}
