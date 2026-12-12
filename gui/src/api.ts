/** Talks to hubd: REST for state and actions, one WebSocket for live events. */

export interface GraphNode {
	id: string;
	slug: string;
	title: string;
	kind: string;
	status: "active" | "dormant" | "archived";
	private: boolean;
	parent: string | null;
	l0: string | null;
	cwd: string | null;
	tokens: number;
	lastActive: string | null;
	mergedInto: string | null;
	vault: boolean;
	piSessions: number;
	claudeSessions: number;
	/** Folder whose Markdown files the GUI lists (vault, else own folder); null for none. */
	filesRoot: string | null;
}

export interface VaultInfo {
	slug: string;
	path: string;
	kind: string;
	isDefault: boolean;
	private: boolean;
}

export interface Graph {
	nodes: GraphNode[];
	edges: { from_id: string; to_id: string; type: string }[];
	vaults: VaultInfo[];
}

export interface TranscriptLine {
	role: "user" | "assistant";
	text: string;
	at?: string;
}

export interface SessionRef {
	path: string;
	/** "pi", "claude", or the id of a configured harness. */
	tool: string;
	sessionId: string | null;
	title: string | null;
	updated: string | null;
	messages: number;
	live: boolean;
	/** The session works in a git worktree of a delegated job: its branch. */
	worktree?: string;
}

export interface Change {
	id: string;
	at: string;
	text: string;
	undone: boolean;
	action?: string;
	auto?: boolean;
}

export interface NodeDetail {
	id: string;
	slug: string;
	title: string;
	kind: string;
	status: "active" | "dormant" | "archived";
	private: boolean;
	/** The node's own model class; private nodes run on the private class regardless. */
	modelClass: ModelClassName;
	cwd: string | null;
	filesRoot: string | null;
	l0: string | null;
	l1: string | null;
	brief: string | null;
	tokens: number;
	lastActive: string | null;
	mergedInto: string | null;
	parent: string | null;
	children: string[];
	transcript: TranscriptLine[];
	sessions: SessionRef[];
	changes: Change[];
}

export type ModelClassName = "strong" | "medium" | "cheap";

/** ~/.pi/hub/models.json as hubd reports it: provider, model and effort (thinking level) per class. */
/** How a provider's apiKey is given; "literal" keys are never sent to the GUI. */
export type KeyKind = "command" | "env" | "placeholder" | "literal" | "none";

export interface CatalogProvider {
	name: string;
	baseUrl: string | null;
	api: string | null;
	keyKind: KeyKind;
	/** The key reference (!command, $ENV, dummy word); null for a literal key or none. */
	apiKey: string | null;
	models: { id: string; name?: string }[];
}

export interface CatalogInfo extends ModelsInfo {
	providers: CatalogProvider[];
	/** API types pi knows (openai-completions, anthropic-messages …). */
	apis: string[];
	/** Classes whose provider/model is not in the catalog (built-in provider or removed model). */
	outside: string[];
	catalogError: string | null;
}

export interface CatalogWrite {
	/** Path of the timestamped copy made before writing. */
	backup: string | null;
	note?: string;
}

export interface ProviderInput {
	name: string;
	baseUrl: string;
	api: string;
	apiKey?: string | null;
	models: string[];
	create: boolean;
}

/** A provider's model list as hubd fetched it: live, or the saved list (models.json) as fallback. */
export interface ProviderModels {
	provider: string;
	source: "live" | "saved" | "none";
	models: { id: string; name?: string; contextWindow?: number; maxTokens?: number }[];
	fetchedAt?: string;
	error?: string;
	fetchable: boolean;
}

export interface ModelsInfo {
	classes: Partial<Record<ModelClassName | "private", { provider: string; model: string; thinking: string | null }>>;
	levels: string[];
	error: string | null;
	note?: string;
}

export interface UiRequest {
	type: "extension_ui_request";
	id: string;
	method: "select" | "confirm" | "input" | "editor" | "notify";
	title?: string;
	message?: string;
	options?: string[];
	placeholder?: string;
	prefill?: string;
	notifyType?: "info" | "warning" | "error";
}

/** A coding agent jobs run on (GET /api/harnesses). */
export interface HarnessInfo {
	id: string;
	label: string;
	external: boolean;
	canResume: boolean;
	/** Why it cannot run (not installed), or null. */
	missing: string | null;
}

/** A delegated job of any harness (core/harness/jobs.ts JobInfo). */
export interface JobInfo {
	id: string;
	node: string;
	/** Harness id ("claude", "codex") and its name ("Claude Code"). */
	harness: string;
	harnessLabel: string;
	/** Path of the session's conversation (for api.transcript) once there is one; without it the job cannot be opened. */
	transcript?: string;
	/** The harness keeps transcripts: the job's conversation can be opened. */
	transcripts: boolean;
	/** The git worktree the job works in, instead of the node's folder. */
	worktree?: { path: string; cwd: string; branch: string };
	state: "queued" | "running" | "done" | "failed" | "aborted";
	origin: "hub" | "gui";
	sessionId?: string;
	resumes: boolean;
	lane: string;
	position: number;
	after: string[];
	/** First line of the prompt, at most 160 characters (compact displays). */
	brief: string;
	/** The whole prompt when it is longer than `brief`. Sent once per job; gui/src/jobs.ts keeps it. */
	prompt?: string;
	permissionMode: string;
	createdAt: number;
	startedAt?: number;
	endedAt?: number;
	progress: string;
	/** What it does right now, in words ("running npm test"); only while running. */
	activity?: string;
	/** When Claude Code last sent anything; epoch ms of the hub's clock. */
	lastEventAt?: number;
	events: number;
	tools: number;
	costUsd?: number;
	error?: string;
	abortedBy?: "hub" | "user";
}

export type GuiEvent =
	| { type: "stream"; target: "node"; slug: string; text: string; tool?: string }
	| { type: "done"; target: "node"; slug: string; error?: string; text?: string }
	| { type: "view"; title: string; lines: string[]; level?: string }
	| { type: "jobs"; jobs: JobInfo[]; at?: number };

export type ServerMessage =
	| { type: "pi"; record: { type: string; [k: string]: unknown } }
	| { type: "ui"; request: UiRequest }
	| { type: "gui"; event: GuiEvent }
	| { type: "graph" }
	| { type: "pi_exit"; code: number | null; stderr: string }
	| { type: "connection"; open: boolean };

/**
 * Where hubd is. The browser and the desktop app load the page from hubd itself: relative URLs and
 * the login cookie (the defaults). The VS Code webview runs on another origin and sets both: hubd's
 * base URL and the token, sent as a Bearer header (and as ?access_token= for the WebSocket and
 * images, which cannot carry headers).
 */
const hub = { base: "", token: undefined as string | undefined };

export function configureApi(c: { base: string; token?: string }): void {
	hub.base = c.base.replace(/\/+$/, "");
	hub.token = c.token || undefined;
	// A new hub (other port or token): reconnect the live socket.
	if (socket) {
		const old = socket;
		socket = undefined;
		old.close();
		connect();
	}
}

/** The hub address the api uses ("" = the page's own origin). */
export const apiBase = () => hub.base;

const withToken = (url: string) => (hub.token ? `${url}${url.includes("?") ? "&" : "?"}access_token=${encodeURIComponent(hub.token)}` : url);

export function socketUrl(): string {
	if (hub.base) return withToken(`${hub.base.replace(/^http/, "ws")}/ws`);
	return `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`;
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
	const headers: Record<string, string> = {};
	if (body !== undefined) headers["content-type"] = "application/json";
	if (hub.token) headers.authorization = `Bearer ${hub.token}`;
	const res = await fetch(hub.base + path, {
		method,
		credentials: hub.base ? "omit" : "same-origin",
		headers: Object.keys(headers).length ? headers : undefined,
		body: body !== undefined ? JSON.stringify(body) : undefined,
	});
	const text = await res.text();
	const data = text ? (JSON.parse(text) as T & { error?: string }) : ({} as T & { error?: string });
	if (!res.ok) throw new ApiError(res.status, data.error ?? text ?? res.statusText);
	return data;
}

export class ApiError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

const q = (s: string) => encodeURIComponent(s);

export const api = {
	state: () => call<{ pi: { running: boolean; error: string | null }; hubLock: { pid: number; owner: string } | null; dialogs: UiRequest[] }>("GET", "/api/state"),
	graph: () => call<Graph>("GET", "/api/graph"),
	node: (slug: string) => call<NodeDetail>("GET", `/api/node?slug=${q(slug)}`),
	nodeFiles: (slug: string) => call<{ root: string | null; files: { path: string; rel: string; mtime: string; size: number }[] }>("GET", `/api/node/files?slug=${q(slug)}`),
	harnesses: () => call<{ harnesses: HarnessInfo[]; errors: string[] }>("GET", "/api/harnesses"),
	transcript: (path: string) => call<{ tool: string; sessionId: string | null; lines: TranscriptLine[] }>("GET", `/api/transcript?path=${q(path)}`),
	changes: () => call<Change[]>("GET", "/api/changes"),
	settings: () => call<{ zoom: number }>("GET", "/api/settings"),
	saveSettings: (patch: { zoom?: number }) => call<{ zoom: number }>("PUT", "/api/settings", patch),
	readFile: (path: string) => call<{ path: string; content: string; mtime: string }>("GET", `/api/file?path=${q(path)}`),
	writeFile: (path: string, content: string, mtime?: string) => call<{ path: string; mtime: string }>("PUT", `/api/file?path=${q(path)}`, { content, mtime }),
	assetUrl: (path: string) => withToken(`${hub.base}/api/asset?path=${q(path)}`),
	hubMessages: () => call<{ messages: HubMessage[] }>("GET", "/api/hub/messages"),
	hubState: () => call<{ model?: { provider: string; id: string; name?: string }; isStreaming?: boolean }>("GET", "/api/hub/state"),
	prompt: (text: string, behavior?: "steer" | "followUp") => call<unknown>("POST", "/api/hub/prompt", { text, behavior }),
	abort: () => call<unknown>("POST", "/api/hub/abort"),
	command: (text: string) => call<unknown>("POST", "/api/command", { text }),
	uiResponse: (id: string, answer: { value?: string; confirmed?: boolean; cancelled?: boolean }) => call<unknown>("POST", "/api/ui-response", { id, ...answer }),
	restartPi: () => call<unknown>("POST", "/api/pi/restart"),
	models: () => call<ModelsInfo>("GET", "/api/models"),
	setModelClass: (slug: string, modelClass: ModelClassName) => call<{ id: string; text: string }>("PUT", "/api/node/model-class", { slug, modelClass }),
	setEffort: (cls: ModelClassName | "private", level: string | null) => call<ModelsInfo>("PUT", "/api/models/effort", { cls, level }),
	/** pi's provider catalog (~/.pi/agent/models.json) plus the class assignments. */
	catalog: () => call<CatalogInfo>("GET", "/api/models/catalog"),
	/** Points a class (strong, medium, cheap, private) at a provider and model from the catalog. */
	assignClassModel: (cls: ModelClassName | "private", provider: string, model: string) => call<CatalogInfo & CatalogWrite>("PUT", "/api/models/class-model", { cls, provider, model }),
	/** Adds (create: true) or edits a provider. apiKey is a reference (!command, $ENV) or omitted to keep the stored one. */
	saveProvider: (p: ProviderInput) => call<CatalogInfo & CatalogWrite & { saved: string }>("PUT", "/api/models/provider", p),
	/** Asks the provider's OpenAI-style /models endpoint (no key sent) for its model IDs. */
	/** A provider's models, fetched live by hubd with the provider's key (cached there; refresh fetches again). */
	providerModels: (provider: string, refresh = false) => call<ProviderModels>("GET", `/api/models/provider-models?provider=${q(provider)}${refresh ? "&refresh=1" : ""}`),
	discoverModels: (baseUrl: string) => call<{ ok: true; models: string[] } | { ok: false; reason: string }>("POST", "/api/models/discover", { baseUrl }),
};

export interface ContentBlock {
	type: string;
	text?: string;
	/** Tool call id (type "toolCall"). */
	id?: string;
	name?: string;
	arguments?: Record<string, unknown>;
}

export interface HubMessage {
	role: "user" | "assistant" | "toolResult" | "custom" | string;
	content?: string | ContentBlock[];
	customType?: string;
	details?: Record<string, unknown>;
	display?: boolean;
	toolName?: string;
	timestamp?: number;
	stopReason?: string;
	errorMessage?: string;
	/** role "toolResult": which call it answers and whether it failed (its output is not shown). */
	toolCallId?: string;
	isError?: boolean;
	durationMs?: number;
	/** role "bashExecution": the user's ! command. */
	command?: string;
}

// ------------------------------------------------------------------ live events

type Listener = (m: ServerMessage) => void;
const listeners = new Set<Listener>();
let socket: WebSocket | undefined;

export function onServer(fn: Listener): () => void {
	listeners.add(fn);
	return () => listeners.delete(fn);
}

const emit = (m: ServerMessage) => {
	for (const l of listeners) l(m);
};

export function connect(): void {
	// Idempotent (React StrictMode runs effects twice in development).
	if (socket && socket.readyState <= WebSocket.OPEN) return;
	const ws = new WebSocket(socketUrl());
	socket = ws;
	ws.onopen = () => emit({ type: "connection", open: true });
	ws.onmessage = (e) => {
		try {
			emit(JSON.parse(String(e.data)) as ServerMessage);
		} catch {
			// ignore malformed
		}
	};
	ws.onclose = () => {
		if (socket !== ws) return;
		emit({ type: "connection", open: false });
		setTimeout(connect, 1500);
	};
}

export function textOf(content: HubMessage["content"]): string {
	if (typeof content === "string") return content;
	return (content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("");
}

/** Absolute path of `rel` relative to the folder of `file`. */
export function resolvePath(file: string, rel: string): string {
	if (rel.startsWith("/")) return rel;
	const parts = file.split("/").slice(0, -1);
	for (const seg of decodeURIComponent(rel).split("/")) {
		if (seg === "..") parts.pop();
		else if (seg && seg !== ".") parts.push(seg);
	}
	return parts.join("/") || "/";
}
