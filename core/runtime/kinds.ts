import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ModelClass } from "../graph/types.ts";
import { hubDir } from "../paths.ts";

export interface KindTemplate {
	kind: string;
	description: string;
	modelClass: ModelClass;
	/** `tools:` — patterns (`*` wildcard) for pi-one's own tools: pi's built-ins and the hub's shared tools. */
	tools: string[];
	/**
	 * `extension_tools:` — patterns for tools of other pi packages (e.g. pi-web's web_search, read_url).
	 * Default `[*]`: all on. `[]` turns them all off for the kind. Private nodes never get the web
	 * tools, whatever this says (core/policy/node-tools.ts).
	 */
	extensionTools: string[];
	systemPrompt: string;
	source: string;
}

export const PACKAGE_KINDS_DIR = fileURLToPath(new URL("../../kinds", import.meta.url));

/** Minimal frontmatter parser: `key: value` and `key: [a, b]` lines. */
export function parseFrontmatter(text: string): { data: Record<string, string | string[]>; body: string } {
	const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
	if (!m) return { data: {}, body: text };
	const data: Record<string, string | string[]> = {};
	for (const line of m[1]!.split(/\r?\n/)) {
		const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
		if (!kv) continue;
		const raw = kv[2]!.trim();
		data[kv[1]!] = raw.startsWith("[") && raw.endsWith("]")
			? raw.slice(1, -1).split(",").map((s) => s.trim()).filter(Boolean)
			: raw.replace(/^["']|["']$/g, "");
	}
	return { data, body: m[2]!.trim() };
}

function parseKind(file: string): KindTemplate {
	const { data, body } = parseFrontmatter(readFileSync(file, "utf8"));
	const mc = String(data.model_class ?? "medium");
	return {
		kind: basename(file, ".md"),
		description: String(data.description ?? ""),
		modelClass: (["strong", "medium", "cheap"].includes(mc) ? mc : "medium") as ModelClass,
		tools: Array.isArray(data.tools) ? data.tools : ["*"],
		extensionTools: Array.isArray(data.extension_tools) ? data.extension_tools : ["*"],
		systemPrompt: body,
		source: file,
	};
}

/** Loads kind templates; files in ~/.pi/hub/kinds override the package defaults. */
export function loadKinds(dirs: string[] = [PACKAGE_KINDS_DIR, join(hubDir(), "kinds")]): Map<string, KindTemplate> {
	const out = new Map<string, KindTemplate>();
	for (const dir of dirs) {
		if (!existsSync(dir)) continue;
		for (const f of readdirSync(dir).filter((f) => f.endsWith(".md")).sort()) {
			const k = parseKind(join(dir, f));
			out.set(k.kind, k);
		}
	}
	return out;
}

export function matchesPattern(name: string, patterns: string[]): boolean {
	return patterns.some((p) => new RegExp(`^${p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`).test(name));
}
