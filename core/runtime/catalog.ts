/**
 * pi's provider catalog (~/.pi/agent/models.json: { providers: { name: { baseUrl, api, apiKey,
 * models: [{ id, … }] } } }) as the GUI sees and edits it.
 *
 * apiKey is never resolved here (provider-models.ts does that, inside hubd, to list a provider's
 * models). The GUI only gets and sets *references*: a
 * `!command` (e.g. a secret-manager lookup, run by pi at request time), `$NAME` / `${NAME}`
 * environment interpolation, or a short dummy word for servers that ignore the key ("none",
 * "ollama"). A literal key already in the file is kept as is and reported only as "literal",
 * never sent out.
 */
import { existsSync, readFileSync } from "node:fs";
import { hubPaths } from "../paths.ts";
import { writeJsonWithBackup } from "./json-file.ts";

/** pi's known chat APIs (pi-ai KnownApi). */
export const PROVIDER_APIS = [
	"openai-completions",
	"openai-responses",
	"anthropic-messages",
	"google-generative-ai",
	"mistral-conversations",
	"azure-openai-responses",
	"openai-codex-responses",
	"bedrock-converse-stream",
	"google-vertex",
	"pi-messages",
] as const;

export type KeyKind = "command" | "env" | "placeholder" | "literal" | "none";

const ENV_REF = /^\$(\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*)$/;
/** A dummy word for keyless local servers; real keys are longer and contain digits. */
const PLACEHOLDER = /^[A-Za-z][A-Za-z-]{0,15}$/;

export function keyKind(k: unknown): KeyKind {
	if (typeof k !== "string" || k === "") return "none";
	if (/^!\S/.test(k)) return "command";
	if (ENV_REF.test(k)) return "env";
	if (PLACEHOLDER.test(k)) return "placeholder";
	return "literal";
}

/** True for what the GUI may show and store: a reference or a dummy word, never a literal key. */
export function isKeyReference(k: unknown): k is string {
	const kind = keyKind(k);
	return kind === "command" || kind === "env" || kind === "placeholder";
}

export interface CatalogModel {
	id: string;
	name?: string;
}

export interface CatalogProvider {
	name: string;
	baseUrl: string | null;
	api: string | null;
	keyKind: KeyKind;
	/** The reference string; null for a literal key (never sent) or none. */
	apiKey: string | null;
	models: CatalogModel[];
}

export class CatalogError extends Error {}

type RawProvider = Record<string, unknown> & { models?: unknown };
type RawCatalog = Record<string, unknown> & { providers?: Record<string, RawProvider> };

function readRaw(path: string): RawCatalog {
	if (!existsSync(path)) return { providers: {} };
	let raw: RawCatalog;
	try {
		raw = JSON.parse(readFileSync(path, "utf8")) as RawCatalog;
	} catch (e) {
		throw new CatalogError(`Cannot read ${path}: ${(e as Error).message}`);
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new CatalogError(`${path} is not a JSON object.`);
	if (raw.providers !== undefined && (typeof raw.providers !== "object" || Array.isArray(raw.providers))) throw new CatalogError(`"providers" in ${path} is not an object.`);
	return raw;
}

function modelsOf(p: RawProvider): CatalogModel[] {
	if (!Array.isArray(p.models)) return [];
	return (p.models as { id?: unknown; name?: unknown }[])
		.filter((m) => m && typeof m.id === "string")
		.map((m) => ({ id: m.id as string, ...(typeof m.name === "string" && m.name !== m.id ? { name: m.name } : {}) }));
}

function view(name: string, p: RawProvider): CatalogProvider {
	const kind = keyKind(p.apiKey);
	return {
		name,
		baseUrl: typeof p.baseUrl === "string" ? p.baseUrl : null,
		api: typeof p.api === "string" ? p.api : null,
		keyKind: kind,
		apiKey: isKeyReference(p.apiKey) ? p.apiKey : null,
		models: modelsOf(p),
	};
}

export function readCatalog(path = hubPaths.agentModels()): { providers: CatalogProvider[]; error?: string } {
	try {
		const raw = readRaw(path);
		return { providers: Object.entries(raw.providers ?? {}).map(([n, p]) => view(n, p ?? {})) };
	} catch (e) {
		return { providers: [], error: (e as Error).message };
	}
}

export function catalogHas(providers: CatalogProvider[], provider: string, model: string): boolean {
	return !!providers.find((p) => p.name === provider)?.models.some((m) => m.id === model);
}

export interface ProviderInput {
	name: string;
	baseUrl: string;
	api: string;
	/** A reference (see keyKind). Omit (or null) on edit to keep the stored key. */
	apiKey?: string | null;
	models: string[];
	/** true: add a new provider (fails if the name exists); false: edit an existing one. */
	create: boolean;
}

const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
export const MODEL_ID = /^[^\s\u0000-\u001f]{1,200}$/;

export function validateBaseUrl(s: unknown): string {
	if (typeof s !== "string" || !s.trim()) throw new CatalogError("Base URL is missing.");
	let u: URL;
	try {
		u = new URL(s.trim());
	} catch {
		throw new CatalogError(`Base URL "${s}" is not a URL.`);
	}
	if (u.protocol !== "https:" && u.protocol !== "http:") throw new CatalogError("Base URL must start with https:// (or http:// for a local server).");
	if (u.username || u.password) throw new CatalogError("Base URL must not contain credentials; use the key reference.");
	return s.trim().replace(/\/+$/, "");
}

/**
 * Adds or edits one provider in pi's catalog. Fields of the provider the GUI does not know
 * (headers, compat, modelOverrides …) and the metadata of models that stay in the list are kept.
 * Writes atomically with a timestamped backup; returns the backup path and the new view.
 */
export function saveProvider(input: ProviderInput, path = hubPaths.agentModels()): { provider: CatalogProvider; backup?: string } {
	const name = String(input.name ?? "").trim();
	if (!NAME.test(name)) throw new CatalogError("Provider name: letters, digits, '.', '_' or '-' (up to 64).");
	const baseUrl = validateBaseUrl(input.baseUrl);
	if (!(PROVIDER_APIS as readonly string[]).includes(input.api)) throw new CatalogError(`Unknown API type "${input.api}" (one of ${PROVIDER_APIS.join(", ")}).`);
	if (!Array.isArray(input.models)) throw new CatalogError("Models must be a list of model IDs.");
	const ids = [...new Set(input.models.map((m) => String(m).trim()).filter(Boolean))];
	if (!ids.length) throw new CatalogError("Add at least one model ID.");
	if (ids.length > 5000) throw new CatalogError("Too many models (max 5000).");
	const bad = ids.find((id) => !MODEL_ID.test(id));
	if (bad !== undefined) throw new CatalogError(`Model ID "${bad.slice(0, 60)}" has spaces or control characters.`);

	const raw = readRaw(path);
	const providers = (raw.providers ??= {});
	const existing = Object.hasOwn(providers, name) ? providers[name] : undefined;
	if (input.create && existing) throw new CatalogError(`A provider "${name}" exists already; edit it instead.`);
	if (!input.create && !existing) throw new CatalogError(`No provider "${name}" in ${path}.`);
	const keyGiven = input.apiKey !== undefined && input.apiKey !== null && input.apiKey !== "";
	if (keyGiven && !isKeyReference(input.apiKey))
		throw new CatalogError("The key must be a reference, not the key itself: a command like !secret-tool lookup … , an environment variable like $MY_KEY, or a dummy word such as none for local servers.");
	if (input.create && !keyGiven) throw new CatalogError("Enter a key reference (or a dummy word such as none for a keyless local server).");

	const known = new Map(Array.isArray(existing?.models) ? (existing.models as { id?: unknown }[]).filter((m) => typeof m?.id === "string").map((m) => [m.id as string, m]) : []);
	const next: RawProvider = {
		...(existing ?? {}),
		baseUrl,
		api: input.api,
		...(keyGiven ? { apiKey: input.apiKey } : {}),
		models: ids.map((id) => known.get(id) ?? { id }),
	};
	providers[name] = next;
	const backup = writeJsonWithBackup(path, raw);
	return { provider: view(name, next), backup };
}

/**
 * Optional helper for provider setup: asks an OpenAI-style endpoint for its models
 * (GET <baseUrl>/models), without any key. Endpoints that need auth answer 401/403; the caller
 * then enters the models by hand.
 */
export async function discoverModels(baseUrl: string, opts: { fetch?: typeof fetch; timeoutMs?: number } = {}): Promise<{ ok: true; models: string[] } | { ok: false; reason: string }> {
	const url = `${validateBaseUrl(baseUrl)}/models`;
	let res: Response;
	try {
		res = await (opts.fetch ?? fetch)(url, { headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000) });
	} catch (e) {
		return { ok: false, reason: `Could not reach ${url}: ${(e as Error).message}` };
	}
	if (res.status === 401 || res.status === 403) return { ok: false, reason: `${url} needs a key to list models; enter the model IDs by hand.` };
	if (!res.ok) return { ok: false, reason: `${url} answered ${res.status}; enter the model IDs by hand.` };
	const text = await res.text();
	if (text.length > 20_000_000) return { ok: false, reason: "The model list is too large." };
	try {
		const body = JSON.parse(text) as { data?: unknown; models?: unknown };
		const list = (Array.isArray(body.data) ? body.data : Array.isArray(body.models) ? body.models : Array.isArray(body) ? body : []) as unknown[];
		const ids = list
			.map((m) => (typeof m === "string" ? m : (m as { id?: unknown; name?: unknown })?.id ?? (m as { name?: unknown })?.name))
			.filter((id): id is string => typeof id === "string" && MODEL_ID.test(id));
		if (!ids.length) return { ok: false, reason: `${url} returned no model IDs; enter them by hand.` };
		return { ok: true, models: [...new Set(ids)].sort() };
	} catch {
		return { ok: false, reason: `${url} did not return JSON; enter the model IDs by hand.` };
	}
}

/** One provider as it is in the file, for hubd's own use (its key may be literal: never send it). */
export function rawProvider(name: string, path = hubPaths.agentModels()): RawProvider | undefined {
	const providers = readRaw(path).providers ?? {};
	return Object.hasOwn(providers, name) ? (providers[name] ?? {}) : undefined;
}

/**
 * Adds one model to a provider's list (pi runs only listed models of a custom provider), keeping
 * everything else. No-op when it is listed already. Atomic write with a timestamped backup.
 */
export function addProviderModel(name: string, model: { id: string; name?: string; contextWindow?: number; maxTokens?: number }, path = hubPaths.agentModels()): { backup?: string } {
	if (!MODEL_ID.test(model.id)) throw new CatalogError(`Model ID "${model.id.slice(0, 60)}" has spaces or control characters.`);
	const raw = readRaw(path);
	const providers = raw.providers ?? {};
	if (!Object.hasOwn(providers, name)) throw new CatalogError(`No provider "${name}" in ${path}.`);
	const p = (providers[name] ??= {});
	const list = Array.isArray(p.models) ? (p.models as { id?: unknown }[]) : [];
	if (list.some((m) => m?.id === model.id)) return {};
	const entry: Record<string, unknown> = { id: model.id };
	if (model.name && model.name !== model.id) entry.name = model.name;
	if (model.contextWindow && model.contextWindow > 0) entry.contextWindow = model.contextWindow;
	if (model.maxTokens && model.maxTokens > 0) entry.maxTokens = model.maxTokens;
	p.models = [...list, entry];
	return { backup: writeJsonWithBackup(path, raw) };
}
