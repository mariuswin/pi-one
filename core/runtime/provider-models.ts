/**
 * A provider's model list, fetched live from the provider (inside hubd: the key never leaves it).
 *
 * The provider comes from pi's catalog (~/.pi/agent/models.json). Its apiKey and header values
 * resolve like pi resolves them: `!command` runs the command and takes its stdout, `$NAME` /
 * `${NAME}` read the environment, anything else is used as is. Resolved values stay in this
 * process; errors name the URL and HTTP status, never a key or a response body.
 *
 * Endpoints by API type:
 * - anthropic-messages: GET <base>/v1/models (x-api-key, anthropic-version), paged by after_id;
 * - google-generative-ai: GET <base>/models (x-goog-api-key), paged by pageToken; only models
 *   that can generateContent;
 * - openai-completions, openai-responses, mistral-conversations, pi-messages: GET <base>/models
 *   (Authorization: Bearer) — OpenAI, OpenRouter, Mistral, Groq, xAI, Ollama, LM Studio, vLLM …
 * Other types (Azure, Bedrock, Vertex, Codex) have no simple list: the saved list is used.
 */
import { exec } from "node:child_process";
import { CatalogError, MODEL_ID, rawProvider } from "./catalog.ts";

export interface LiveModel {
	id: string;
	name?: string;
	contextWindow?: number;
	maxTokens?: number;
}

export interface ProviderModels {
	provider: string;
	/** live: from the provider; saved: the list in models.json (fallback); none: neither. */
	source: "live" | "saved" | "none";
	models: LiveModel[];
	/** When the live list was fetched (ISO); set for source "live". */
	fetchedAt?: string;
	/** Why there is no live list (fetch failed, or no endpoint). */
	error?: string;
	/** False for API types without a models endpoint. */
	fetchable: boolean;
}

type Raw = Record<string, unknown>;
type Fetch = typeof fetch;

/** Base URLs of pi's built-in providers, for an entry in models.json that only overrides the key. */
const BUILTIN: Record<string, { baseUrl: string; api: string }> = {
	anthropic: { baseUrl: "https://api.anthropic.com", api: "anthropic-messages" },
	openai: { baseUrl: "https://api.openai.com/v1", api: "openai-responses" },
	google: { baseUrl: "https://generativelanguage.googleapis.com/v1beta", api: "google-generative-ai" },
	openrouter: { baseUrl: "https://openrouter.ai/api/v1", api: "openai-completions" },
	mistral: { baseUrl: "https://api.mistral.ai/v1", api: "mistral-conversations" },
	groq: { baseUrl: "https://api.groq.com/openai/v1", api: "openai-completions" },
	xai: { baseUrl: "https://api.x.ai/v1", api: "openai-completions" },
	cerebras: { baseUrl: "https://api.cerebras.ai/v1", api: "openai-completions" },
	deepseek: { baseUrl: "https://api.deepseek.com/v1", api: "openai-completions" },
};

const OPENAI_STYLE = new Set(["openai-completions", "openai-responses", "mistral-conversations", "pi-messages"]);

/** Which request lists the models of this provider, or undefined when there is none. */
export function listingKind(api: string | undefined): "anthropic" | "google" | "openai" | undefined {
	if (api === "anthropic-messages") return "anthropic";
	if (api === "google-generative-ai") return "google";
	if (api && OPENAI_STYLE.has(api)) return "openai";
	return undefined;
}

const keyCache = new Map<string, { value: string | undefined; at: number }>();
const KEY_TTL = 10 * 60_000;

/** Resolves an apiKey/header value like pi: "!command" output, "$NAME" interpolation, else as is. */
export async function resolveValue(config: unknown, env: NodeJS.ProcessEnv = process.env, opts: { run?: (cmd: string) => Promise<string>; fresh?: boolean } = {}): Promise<string | undefined> {
	if (typeof config !== "string" || config === "") return undefined;
	if (config.startsWith("!")) {
		const hit = keyCache.get(config);
		if (hit && !opts.fresh && Date.now() - hit.at < KEY_TTL) return hit.value;
		const out = await (opts.run ?? runCommand)(config.slice(1)).then((s) => s.trim() || undefined);
		keyCache.set(config, { value: out, at: Date.now() });
		return out;
	}
	return config.replace(/\$\$|\$!|\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, a?: string, b?: string) => (m === "$$" ? "$" : m === "$!" ? "!" : (env[(a ?? b) as string] ?? ""))) || undefined;
}

function runCommand(cmd: string): Promise<string> {
	return new Promise((resolve, reject) =>
		exec(cmd, { timeout: 30_000, maxBuffer: 64 * 1024, env: process.env }, (err, stdout) => {
			// The command's output may be the key: never put it (or stderr) into the error.
			if (err) reject(new Error(`The key command failed${typeof err.code === "number" ? ` (exit ${err.code})` : err.killed ? " (timed out)" : ""}.`));
			else resolve(stdout);
		}),
	);
}

function apiBase(kind: "anthropic" | "google" | "openai", baseUrl: string): string {
	const b = baseUrl.replace(/\/+$/, "");
	if (kind === "anthropic") return /\/v1$/.test(b) ? b : `${b}/v1`;
	return b;
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined);

async function getJson(url: string, headers: Record<string, string>, f: Fetch, timeoutMs: number): Promise<Raw> {
	let res: Response;
	try {
		res = await f(url, { headers: { accept: "application/json", ...headers }, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
	} catch (e) {
		const why = (e as Error).name === "TimeoutError" ? "timed out" : (e as Error).message;
		throw new Error(`Could not reach ${url}: ${why}`);
	}
	if (res.status === 401 || res.status === 403) throw Object.assign(new Error(`${url} refused the key (${res.status}). Check the provider's key reference.`), { auth: true });
	if (!res.ok) throw new Error(`${url} answered ${res.status}.`);
	const text = await res.text();
	if (text.length > 20_000_000) throw new Error(`${url}: the model list is too large.`);
	try {
		return JSON.parse(text) as Raw;
	} catch {
		throw new Error(`${url} did not return JSON.`);
	}
}

/** Fetches the list; throws an Error whose message is safe to show. */
export async function fetchModelList(p: { baseUrl: string; api: string; key?: string; headers?: Record<string, string> }, opts: { fetch?: Fetch; timeoutMs?: number } = {}): Promise<LiveModel[]> {
	const kind = listingKind(p.api);
	if (!kind) throw new Error(`No models endpoint for the ${p.api} API.`);
	const f = opts.fetch ?? fetch;
	const t = opts.timeoutMs ?? 15_000;
	const base = apiBase(kind, p.baseUrl);
	const out: LiveModel[] = [];
	if (kind === "anthropic") {
		const h = { ...(p.key ? { "x-api-key": p.key } : {}), "anthropic-version": "2023-06-01", ...p.headers };
		let after: string | undefined;
		for (let page = 0; page < 20; page++) {
			const body = await getJson(`${base}/models?limit=1000${after ? `&after_id=${encodeURIComponent(after)}` : ""}`, h, f, t);
			for (const m of Array.isArray(body.data) ? (body.data as Raw[]) : []) if (typeof m.id === "string") out.push({ id: m.id, name: typeof m.display_name === "string" ? m.display_name : undefined, contextWindow: num(m.max_input_tokens), maxTokens: num(m.max_tokens) });
			if (!body.has_more || typeof body.last_id !== "string") break;
			after = body.last_id;
		}
	} else if (kind === "google") {
		const h = { ...(p.key ? { "x-goog-api-key": p.key } : {}), ...p.headers };
		let token: string | undefined;
		for (let page = 0; page < 20; page++) {
			const body = await getJson(`${base}/models?pageSize=1000${token ? `&pageToken=${encodeURIComponent(token)}` : ""}`, h, f, t);
			for (const m of Array.isArray(body.models) ? (body.models as Raw[]) : []) {
				const methods = m.supportedGenerationMethods;
				if (typeof m.name !== "string" || (Array.isArray(methods) && !methods.includes("generateContent"))) continue;
				out.push({ id: m.name.replace(/^models\//, ""), name: typeof m.displayName === "string" ? m.displayName : undefined, contextWindow: num(m.inputTokenLimit), maxTokens: num(m.outputTokenLimit) });
			}
			if (typeof body.nextPageToken !== "string" || !body.nextPageToken) break;
			token = body.nextPageToken;
		}
	} else {
		const h = { ...(p.key ? { authorization: `Bearer ${p.key}` } : {}), ...p.headers };
		const body = await getJson(`${base}/models`, h, f, t);
		const list = (Array.isArray(body.data) ? body.data : Array.isArray(body.models) ? body.models : Array.isArray(body) ? body : []) as unknown[];
		for (const m of list) {
			if (typeof m === "string") out.push({ id: m });
			else if (m && typeof m === "object") {
				const r = m as Raw;
				const id = typeof r.id === "string" ? r.id : typeof r.name === "string" ? r.name : undefined;
				if (!id) continue;
				const top = r.top_provider as Raw | undefined;
				out.push({ id, name: typeof r.name === "string" && r.name !== id ? r.name : undefined, contextWindow: num(r.context_length) ?? num(r.context_window), maxTokens: num(top?.max_completion_tokens) });
			}
		}
	}
	const seen = new Set<string>();
	const models = out.filter((m) => MODEL_ID.test(m.id) && !seen.has(m.id) && seen.add(m.id));
	if (!models.length) throw new Error(`${base}/models returned no models.`);
	return models
		.map((m) => Object.fromEntries(Object.entries(m).filter(([, v]) => v !== undefined)) as unknown as LiveModel)
		.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Model lists per provider for the life of hubd: a list is fetched once and kept for TTL
 * (refresh fetches again); concurrent requests for one provider share one fetch. The cache key
 * includes the provider's baseUrl, api and key reference, so an edited provider is fetched anew.
 */
export class ProviderModelCache {
	private entries = new Map<string, { at: number; models: LiveModel[] }>();
	private inflight = new Map<string, Promise<LiveModel[]>>();

	constructor(private opts: { path?: string; fetch?: Fetch; ttlMs?: number; env?: NodeJS.ProcessEnv; run?: (cmd: string) => Promise<string>; timeoutMs?: number } = {}) {}

	/** The live list if one was fetched (and is still fresh), for checks on the server side. */
	known(provider: string): LiveModel[] | undefined {
		for (const [k, e] of this.entries) if (k.startsWith(`${provider}\u0000`)) return e.models;
		return undefined;
	}

	async get(provider: string, refresh = false): Promise<ProviderModels> {
		const raw = rawProvider(provider, this.opts.path);
		if (!raw) throw new CatalogError(`No provider "${provider}" in pi's catalog.`);
		const saved = (Array.isArray(raw.models) ? (raw.models as Raw[]) : [])
			.filter((m) => typeof m?.id === "string")
			.map((m) => ({ id: m.id as string, ...(typeof m.name === "string" && m.name !== m.id ? { name: m.name } : {}) }));
		const fallback = (error: string, fetchable: boolean): ProviderModels => ({ provider, source: saved.length ? "saved" : "none", models: saved, error, fetchable });

		const builtin = BUILTIN[provider];
		const api = typeof raw.api === "string" ? raw.api : builtin?.api;
		const baseUrl = typeof raw.baseUrl === "string" ? raw.baseUrl : builtin?.baseUrl;
		if (!listingKind(api)) return fallback(`No models endpoint for ${api ? `the ${api} API` : "this provider (no API type)"}; showing the saved list.`, false);
		if (!baseUrl) return fallback("The provider has no base URL; showing the saved list.", false);

		const key = [provider, baseUrl, api, typeof raw.apiKey === "string" ? raw.apiKey : ""].join("\u0000");
		const hit = this.entries.get(key);
		const ttl = this.opts.ttlMs ?? 10 * 60_000;
		if (hit && !refresh && Date.now() - hit.at < ttl) return { provider, source: "live", models: hit.models, fetchedAt: new Date(hit.at).toISOString(), fetchable: true };

		let job = refresh ? undefined : this.inflight.get(key);
		if (!job) {
			job = this.fetchOnce(raw, baseUrl, api as string, refresh);
			this.inflight.set(key, job);
			job.finally(() => this.inflight.get(key) === job && this.inflight.delete(key)).catch(() => undefined);
		}
		try {
			const models = await job;
			for (const k of this.entries.keys()) if (k.startsWith(`${provider}\u0000`)) this.entries.delete(k);
			const at = Date.now();
			this.entries.set(key, { at, models });
			return { provider, source: "live", models, fetchedAt: new Date(at).toISOString(), fetchable: true };
		} catch (e) {
			return fallback((e as Error).message, true);
		}
	}

	private async fetchOnce(raw: Raw, baseUrl: string, api: string, fresh: boolean): Promise<LiveModel[]> {
		const env = this.opts.env ?? process.env;
		const r = { run: this.opts.run, fresh };
		const key = await resolveValue(raw.apiKey, env, r);
		const headers: Record<string, string> = {};
		if (raw.headers && typeof raw.headers === "object") {
			for (const [k, v] of Object.entries(raw.headers as Raw)) {
				const val = await resolveValue(v, env, r);
				if (val !== undefined) headers[k] = val;
			}
		}
		try {
			return await fetchModelList({ baseUrl, api, key, headers }, { fetch: this.opts.fetch, timeoutMs: this.opts.timeoutMs });
		} catch (e) {
			// A refused key may be a stale command result: resolve it again next time.
			if ((e as { auth?: boolean }).auth && typeof raw.apiKey === "string") keyCache.delete(raw.apiKey);
			throw e;
		}
	}
}

/** For tests. */
export function clearKeyCache(): void {
	keyCache.clear();
}
