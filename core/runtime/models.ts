import { chmodSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import type { ModelClass } from "../graph/types.ts";
import { hubPaths } from "../paths.ts";
import { writeJsonWithBackup } from "./json-file.ts";

/** pi's thinking levels ("effort"); pi clamps a level the model does not support to one it does. */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export interface ModelClassEntry {
	provider: string;
	model: string;
	thinking?: ThinkingLevel;
}

/** `private` is not a node setting: private nodes and their summaries always resolve to it. */
export type ResolvableClass = ModelClass | "private";

export type ModelClassMap = Partial<Record<ResolvableClass, ModelClassEntry>>;

/**
 * Reads ~/.pi/hub/models.json, e.g.
 * { "strong": { "provider": "anthropic", "model": "claude-opus-5-5", "thinking": "high" },
 *   "cheap":  { "provider": "openai", "model": "gpt-5-mini" } }
 * Missing file or class → caller falls back to the model currently selected in pi.
 * "private" (optional): the trusted model for private nodes, e.g. a TEE-hosted model. Without it,
 * private nodes use the model selected in pi, i.e. the hub's own model.
 * The file is re-read on every call, so edits take effect without a restart.
 */
export function loadModelClasses(path = hubPaths.models()): { map: ModelClassMap; error?: string } {
	if (!existsSync(path)) return { map: {} };
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
		const map: ModelClassMap = {};
		for (const cls of ["strong", "medium", "cheap", "private"] as const) {
			const e = raw[cls] as Partial<ModelClassEntry> | undefined;
			if (e && typeof e.provider === "string" && typeof e.model === "string") map[cls] = e as ModelClassEntry;
		}
		return { map };
	} catch (e) {
		return { map: {}, error: `Cannot read ${path}: ${(e as Error).message}` };
	}
}

/**
 * Sets (or with null removes) the thinking level ("effort") of one class in models.json, keeping
 * everything else in the file. Nodes on that class pick it up on their next turn.
 */
export function setClassThinking(cls: ResolvableClass, level: ThinkingLevel | null, path = hubPaths.models()): ModelClassMap {
	if (level !== null && !THINKING_LEVELS.includes(level)) throw new Error(`Unknown effort "${level}" (one of ${THINKING_LEVELS.join(", ")}).`);
	const { map, error } = loadModelClasses(path);
	if (error) throw new Error(error);
	if (!map[cls]) throw new Error(`models.json has no "${cls}" class; add its provider and model there first.`);
	const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, Record<string, unknown>>;
	if (level === null) delete raw[cls]!.thinking;
	else raw[cls]!.thinking = level;
	const tmp = `${path}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(raw, null, 2)}\n`);
	chmodSync(tmp, statSync(path).mode & 0o777);
	renameSync(tmp, path);
	return loadModelClasses(path).map;
}

export const RESOLVABLE_CLASSES = ["strong", "medium", "cheap", "private"] as const satisfies readonly ResolvableClass[];

/**
 * Points one class at a provider and model (keeping its effort and everything else in the file).
 * Writes atomically, with a timestamped backup. The caller checks that the model is in the catalog.
 */
export function setClassModel(cls: ResolvableClass, provider: string, model: string, path = hubPaths.models()): { map: ModelClassMap; backup?: string } {
	if (!(RESOLVABLE_CLASSES as readonly string[]).includes(cls)) throw new Error(`Unknown class "${cls}".`);
	if (!provider || !model) throw new Error("Provider and model are required.");
	let raw: Record<string, unknown> = {};
	if (existsSync(path)) {
		const { error } = loadModelClasses(path);
		if (error) throw new Error(error);
		raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
	}
	const prev = (raw[cls] && typeof raw[cls] === "object" ? raw[cls] : {}) as Record<string, unknown>;
	raw[cls] = { ...prev, provider, model };
	const backup = writeJsonWithBackup(path, raw);
	return { map: loadModelClasses(path).map, backup };
}

export interface ModelLookup<M> {
	getModel(provider: string, id: string): M | undefined;
}

export interface ResolvedModel<M> {
	model: M | undefined;
	thinking?: ModelClassEntry["thinking"];
	/** Human-readable reason when the class could not be resolved. */
	fallback?: string;
	/** The class names a model the registry does not have (yet). */
	missing?: boolean;
}

export function resolveModelClass<M>(cls: ResolvableClass, lookup: ModelLookup<M>, fallback: M | undefined, path?: string): ResolvedModel<M> {
	const { map, error } = loadModelClasses(path);
	const entry = map[cls];
	if (!entry) return { model: fallback, fallback: error ?? (Object.keys(map).length ? `no "${cls}" entry in models.json` : undefined) };
	const m = lookup.getModel(entry.provider, entry.model);
	if (!m) return { model: fallback, missing: true, fallback: `model ${entry.provider}/${entry.model} for class "${cls}" not found in the pi model registry` };
	return { model: m, thinking: entry.thinking };
}

/** A registry that can reload pi's catalog (pi's ModelRuntime). */
export interface RefreshableLookup<M> extends ModelLookup<M> {
	refresh?(options: { allowNetwork?: boolean }): Promise<unknown>;
}

const refreshedAt = new WeakMap<object, number>();

/**
 * Like resolveModelClass, but when the class names a model the registry does not know, reloads
 * pi's catalog (~/.pi/agent/models.json) once per change of that file and tries again. pi's
 * ModelRuntime reads the catalog only at start, so a provider added in the GUI would otherwise
 * stay unknown until the hub restarts.
 */
export async function resolveModelClassFresh<M>(cls: ResolvableClass, lookup: RefreshableLookup<M>, fallback: M | undefined, path?: string, catalogPath = hubPaths.agentModels()): Promise<ResolvedModel<M>> {
	const first = resolveModelClass(cls, lookup, fallback, path);
	if (!first.missing || typeof lookup.refresh !== "function") return first;
	let mtime = -1;
	try {
		mtime = statSync(catalogPath).mtimeMs;
	} catch {
		// no catalog file: nothing new to load
	}
	if (mtime < 0 || refreshedAt.get(lookup) === mtime) return first;
	refreshedAt.set(lookup, mtime);
	try {
		await lookup.refresh({ allowNetwork: false });
	} catch {
		return first;
	}
	return resolveModelClass(cls, lookup, fallback, path);
}
