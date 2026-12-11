import { existsSync, readFileSync } from "node:fs";
import type { ModelClass } from "../graph/types.ts";
import { hubPaths } from "../paths.ts";

export interface ModelClassEntry {
	provider: string;
	model: string;
	thinking?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
}

export type ModelClassMap = Partial<Record<ModelClass, ModelClassEntry>>;

/**
 * Reads ~/.pi/hub/models.json, e.g.
 * { "strong": { "provider": "anthropic", "model": "claude-opus-5-5", "thinking": "high" },
 *   "cheap":  { "provider": "openai", "model": "gpt-5-mini" } }
 * Missing file or class → caller falls back to the model currently selected in pi.
 * The file is re-read on every call, so edits take effect without a restart.
 */
export function loadModelClasses(path = hubPaths.models()): { map: ModelClassMap; error?: string } {
	if (!existsSync(path)) return { map: {} };
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
		const map: ModelClassMap = {};
		for (const cls of ["strong", "medium", "cheap"] as const) {
			const e = raw[cls] as Partial<ModelClassEntry> | undefined;
			if (e && typeof e.provider === "string" && typeof e.model === "string") map[cls] = e as ModelClassEntry;
		}
		return { map };
	} catch (e) {
		return { map: {}, error: `Cannot read ${path}: ${(e as Error).message}` };
	}
}

export interface ModelLookup<M> {
	getModel(provider: string, id: string): M | undefined;
}

export interface ResolvedModel<M> {
	model: M | undefined;
	thinking?: ModelClassEntry["thinking"];
	/** Human-readable reason when the class could not be resolved. */
	fallback?: string;
}

export function resolveModelClass<M>(cls: ModelClass, lookup: ModelLookup<M>, fallback: M | undefined, path?: string): ResolvedModel<M> {
	const { map, error } = loadModelClasses(path);
	const entry = map[cls];
	if (!entry) return { model: fallback, fallback: error ?? (Object.keys(map).length ? `no "${cls}" entry in models.json` : undefined) };
	const m = lookup.getModel(entry.provider, entry.model);
	if (!m) return { model: fallback, fallback: `model ${entry.provider}/${entry.model} for class "${cls}" not found in the pi model registry` };
	return { model: m, thinking: entry.thinking };
}
