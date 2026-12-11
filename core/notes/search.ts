import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

export interface SearchHit {
	vault: string;
	file: string;
	line: number;
	text: string;
}

export interface SearchVault {
	/** Label shown in results (the notes node slug). */
	name: string;
	path: string;
}

/**
 * Full-text search over Markdown in all vaults with ripgrep (case-insensitive, literal or regex).
 * Falls back to a plain Node scan when rg is not installed.
 * Why ripgrep and not FTS5: vaults are edited outside pi (Obsidian, editors), so an index would
 * go stale; rg is fast enough for personal vaults and needs no indexing. Embeddings come later.
 */
export async function searchNotes(query: string, vaults: SearchVault[], opts: { limit?: number; regex?: boolean } = {}): Promise<SearchHit[]> {
	const limit = opts.limit ?? 30;
	const hits: SearchHit[] = [];
	for (const v of vaults) {
		if (hits.length >= limit) break;
		const found = await rg(query, v, limit - hits.length, opts.regex ?? false).catch(() => nodeScan(query, v, limit - hits.length, opts.regex ?? false));
		hits.push(...found);
	}
	return hits.slice(0, limit);
}

function rg(query: string, v: SearchVault, limit: number, regex: boolean): Promise<SearchHit[]> {
	const args = ["--json", "-i", "--max-count", "5", "-g", "*.md", "-g", "!.obsidian", "-g", "!.git", ...(regex ? [] : ["-F"]), "--", query, v.path];
	return new Promise((resolve, reject) => {
		execFile("rg", args, { maxBuffer: 32 * 1024 * 1024, timeout: 20_000 }, (err, stdout) => {
			if (err && (err as NodeJS.ErrnoException).code === "ENOENT") return reject(err);
			// Exit 1 = no matches.
			const out: SearchHit[] = [];
			for (const line of stdout.split("\n")) {
				if (!line.startsWith('{"type":"match"')) continue;
				const m = JSON.parse(line) as { data: { path: { text: string }; line_number: number; lines: { text: string } } };
				out.push({ vault: v.name, file: relative(v.path, m.data.path.text), line: m.data.line_number, text: m.data.lines.text.trim().slice(0, 300) });
				if (out.length >= limit) break;
			}
			resolve(out);
		});
	});
}

function nodeScan(query: string, v: SearchVault, limit: number, regex: boolean): SearchHit[] {
	const re = regex ? new RegExp(query, "i") : undefined;
	const q = query.toLowerCase();
	const out: SearchHit[] = [];
	const walk = (d: string) => {
		for (const e of readdirSync(d, { withFileTypes: true })) {
			if (out.length >= limit) return;
			if (e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules") walk(join(d, e.name));
			else if (e.isFile() && e.name.endsWith(".md")) {
				const lines = readFileSync(join(d, e.name), "utf8").split("\n");
				lines.forEach((l, i) => {
					if (out.length < limit && (re ? re.test(l) : l.toLowerCase().includes(q))) {
						out.push({ vault: v.name, file: relative(v.path, join(d, e.name)), line: i + 1, text: l.trim().slice(0, 300) });
					}
				});
			}
		}
	};
	walk(v.path);
	return out;
}
