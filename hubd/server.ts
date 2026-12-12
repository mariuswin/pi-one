/**
 * hubd HTTP + WebSocket server for the GUI. Binds to 127.0.0.1 only.
 *
 * Security: every request needs the session token (cookie set from the start link, or a Bearer
 * header); Host must be the loopback address (against DNS rebinding); WebSocket and writing
 * requests must come from the same origin. The hub model's thinking is dropped here and never
 * reaches the browser.
 *
 * The VS Code extension's webview (origin vscode-webview://…) is the one cross-origin client: it
 * has no cookie, so it sends the token as a Bearer header (and as ?access_token= where a header is
 * impossible: the WebSocket and <img> assets). Only that origin gets CORS headers.
 */
import { timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import type { GraphStore } from "../core/graph/store.ts";
import type { NodeRow } from "../core/graph/types.ts";
import { readClaudeSession, readTranscript } from "../core/import/sessions.ts";
import type { ModelClass } from "../core/graph/types.ts";
import { describeEvent } from "../core/lifecycle/lifecycle.ts";
import { describeRepair, MODEL_CLASSES, RepairError, setPrivacy } from "../core/lifecycle/repair.ts";
import { addProviderModel, CatalogError, catalogHas, discoverModels, PROVIDER_APIS, type ProviderInput, readCatalog, saveProvider } from "../core/runtime/catalog.ts";
import { ProviderModelCache } from "../core/runtime/provider-models.ts";
// Also lets readTranscript read the sessions of configured harnesses.
import { loadHarnesses } from "../core/harness/registry.ts";
import { worktreeOf } from "../core/harness/worktree.ts";
import { loadModelClasses, RESOLVABLE_CLASSES, type ResolvableClass, setClassModel, setClassThinking, THINKING_LEVELS, type ThinkingLevel } from "../core/runtime/models.ts";
import { lockHolder } from "../core/lock.ts";
import { hubPaths } from "../core/paths.ts";
import { tooBroad } from "../core/policy/access.ts";
import { GUI_WIDGET } from "../core/gui-protocol.ts";
import { checkFile, FileAccessError, IMAGE_TYPES, listMarkdown, writeMarkdown } from "./files.ts";
import type { PiRecord, PiRpc } from "./rpc.ts";

export interface HubdOptions {
	graph: GraphStore;
	/** The pi process; replaced on restart. */
	pi: () => PiRpc | undefined;
	token: string;
	staticDir: string;
	/** Starts (or restarts) pi; returns an error text when it cannot. */
	restartPi: () => Promise<string | undefined>;
	piError: () => string | undefined;
	/** Live model lists per provider (tests pass one with a fake fetch). */
	providerModels?: ProviderModelCache;
}

export type ClientMessage =
	| { type: "pi"; record: PiRecord }
	| { type: "ui"; request: PiRecord }
	| { type: "gui"; event: Record<string, unknown> }
	| { type: "graph" }
	| { type: "pi_exit"; code: number | null; stderr: string };

const STATIC_TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json",
	".svg": "image/svg+xml",
	".png": "image/png",
	".woff2": "font/woff2",
	".woff": "font/woff",
	".ttf": "font/ttf",
	".wasm": "application/wasm",
	".ico": "image/x-icon",
};

const DIALOGS = new Set(["select", "confirm", "input", "editor"]);

/** Removes thinking blocks from a message (the GUI hides the hub's thinking; it is not even sent). */
export function stripThinking<T>(m: T): T {
	const msg = m as { content?: unknown };
	if (!msg || !Array.isArray(msg.content)) return m;
	return { ...msg, content: (msg.content as { type?: string }[]).filter((c) => !String(c?.type ?? "").includes("thinking")) } as T;
}

/** Maps one pi RPC record to what the GUI gets (or nothing). */
export function toClient(rec: PiRecord): ClientMessage | undefined {
	if (rec.type === "extension_ui_request") {
		const method = String(rec.method);
		if (method === "setWidget" && rec.widgetKey === GUI_WIDGET) {
			const line = (rec.widgetLines as string[] | undefined)?.[0];
			if (!line) return undefined;
			try {
				return { type: "gui", event: JSON.parse(line) as Record<string, unknown> };
			} catch {
				return undefined;
			}
		}
		if (DIALOGS.has(method) || method === "notify") return { type: "ui", request: rec };
		return undefined;
	}
	if (rec.type === "message_update") {
		const a = rec.assistantMessageEvent as { type?: string; delta?: string } | undefined;
		if (a?.type === "text_delta") return { type: "pi", record: { type: "text_delta", delta: a.delta ?? "" } };
		if (a?.type === "thinking_start") return { type: "pi", record: { type: "thinking" } };
		return undefined;
	}
	if (rec.type === "message_start" || rec.type === "message_end") return { type: "pi", record: { ...rec, message: stripThinking(rec.message) } };
	if (rec.type === "tool_execution_start") {
		const args = JSON.stringify(rec.args ?? {});
		return { type: "pi", record: { type: rec.type, toolCallId: rec.toolCallId, toolName: rec.toolName, args: args.length > 2000 ? `${args.slice(0, 2000)}…` : args } };
	}
	if (rec.type === "tool_execution_end") return { type: "pi", record: { type: rec.type, toolCallId: rec.toolCallId, toolName: rec.toolName, isError: rec.isError } };
	if (rec.type === "tool_execution_update") return undefined;
	return { type: "pi", record: rec };
}

/** GUI preferences. Only known keys with sane values are kept. */
export interface GuiSettings {
	/** UI scale factor; 1 = default size. */
	zoom: number;
}
export const ZOOM_MIN = 0.7;
export const ZOOM_MAX = 2.5;

export function cleanGuiSettings(raw: unknown): GuiSettings {
	const z = Number((raw as { zoom?: unknown } | null)?.zoom);
	return { zoom: Number.isFinite(z) ? Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(z * 100) / 100)) : 1 };
}

export function readGuiSettings(): GuiSettings {
	try {
		return cleanGuiSettings(JSON.parse(readFileSync(hubPaths.guiSettings(), "utf8")));
	} catch {
		return cleanGuiSettings({});
	}
}

export function writeGuiSettings(patch: unknown): GuiSettings {
	const next = cleanGuiSettings({ ...readGuiSettings(), ...(patch as object) });
	mkdirSync(dirname(hubPaths.guiSettings()), { recursive: true });
	writeFileSync(hubPaths.guiSettings(), `${JSON.stringify(next, null, "\t")}\n`);
	return next;
}

/** The folder whose Markdown files the GUI lists for a node: its vault, else its own folder (not the whole home). */
export function filesRootOf(graph: GraphStore, n: NodeRow): string | null {
	return graph.vaultForNode(n.id)?.path ?? (n.cwd && !tooBroad(n.cwd) ? n.cwd : null);
}

export function graphJson(graph: GraphStore) {
	const vaultRows = graph.listVaults();
	const vaults = new Set(vaultRows.map((v) => v.node_id));
	const sources = graph.sessionSources();
	const nodes = graph.listNodes().map((n) => ({
		id: n.id,
		slug: n.slug,
		title: n.title,
		kind: n.kind,
		status: n.status,
		private: graph.isPrivate(n.id),
		parent: n.parent_id,
		l0: n.summary_l0,
		cwd: n.cwd,
		tokens: n.tokens,
		lastActive: n.last_active,
		mergedInto: n.merged_into,
		vault: vaults.has(n.id),
		piSessions: sources.filter((s) => s.node_id === n.id && s.tool === "pi").length + (n.session_file ? 1 : 0),
		claudeSessions: sources.filter((s) => s.node_id === n.id && s.tool === "claude").length,
		filesRoot: n.status === "archived" ? null : filesRootOf(graph, n),
	}));
	const edges = graph.db.prepare("SELECT from_id, to_id, type FROM edge").all() as { from_id: string; to_id: string; type: string }[];
	// Registered notes vaults (/vault scan in pi registers them; the GUI only lists them).
	const slugOf = new Map(graph.listNodes().map((n) => [n.id, n]));
	const vaultList = vaultRows
		.filter((v) => slugOf.get(v.node_id)?.status !== "archived")
		.map((v) => ({ slug: slugOf.get(v.node_id)?.slug ?? v.node_id, path: v.path, kind: v.kind, isDefault: v.is_default === 1, private: graph.isPrivate(v.node_id) }));
	return { nodes, edges, vaults: vaultList };
}

function nodeJson(graph: GraphStore, slug: string) {
	const n = graph.getBySlug(slug);
	if (!n) return undefined;
	const live = n.session_file && existsSync(n.session_file) ? readTranscript(n.session_file, "pi").slice(-400) : [];
	return {
		id: n.id,
		slug: n.slug,
		title: n.title,
		kind: n.kind,
		status: n.status,
		private: graph.isPrivate(n.id),
		/** The node's own class; a private node runs on the `private` class whatever this says. */
		modelClass: n.model_class,
		cwd: n.cwd,
		filesRoot: filesRootOf(graph, n),
		l0: n.summary_l0,
		l1: n.summary_l1,
		brief: n.brief,
		tokens: n.tokens,
		lastActive: n.last_active,
		mergedInto: n.merged_into ? graph.getNode(n.merged_into)?.slug : null,
		parent: n.parent_id ? graph.getNode(n.parent_id)?.slug : null,
		children: graph.children(n.id).map((c) => c.slug),
		transcript: live,
		sessions: graph.sessionSources(n.id).map((s) => ({ path: s.path, tool: s.tool, sessionId: s.session_id ?? null, title: s.title ?? s.first_prompt, updated: s.updated_at, messages: s.messages, live: s.adopted === 1, ...(worktreeOf(s.cwd) ? { worktree: worktreeOf(s.cwd)!.branch } : {}) })),
		changes: graph.lifecycleEvents({ nodeId: n.id, includeUndone: true, limit: 20 }).map((e) => ({ id: e.id, at: e.at, text: describeEvent(graph, e), undone: !!e.undone_at })),
	};
}

function modelsJson() {
	const { map, error } = loadModelClasses();
	const classes = Object.fromEntries(Object.entries(map).map(([k, v]) => [k, { provider: v.provider, model: v.model, thinking: v.thinking ?? null }]));
	return { classes, levels: THINKING_LEVELS, error: error ?? null };
}

/** The catalog (providers and their models from pi's models.json) plus the class assignments. */
export function catalogJson() {
	const cat = readCatalog();
	const models = modelsJson();
	const classes = models.classes as Record<string, { provider: string; model: string }>;
	// Classes pointing at a model the catalog does not list (e.g. a built-in provider, or a removed model).
	const outside = Object.entries(classes)
		.filter(([, v]) => !catalogHas(cat.providers, v.provider, v.model))
		.map(([k]) => k);
	return { ...models, providers: cat.providers, apis: PROVIDER_APIS, outside, catalogError: cat.error ?? null };
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
	const text = typeof body === "string" ? body : JSON.stringify(body);
	res.writeHead(status, { "content-type": typeof body === "string" ? "text/plain; charset=utf-8" : "application/json", "cache-control": "no-store", ...headers });
	res.end(text);
}

async function readBody(req: IncomingMessage, limit = 5_000_000): Promise<string> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const c of req) {
		size += (c as Buffer).length;
		if (size > limit) throw new FileAccessError(413, "Too large.");
		chunks.push(c as Buffer);
	}
	return Buffer.concat(chunks).toString("utf8");
}

function tokenOk(given: string | undefined, token: string): boolean {
	if (!given) return false;
	const a = Buffer.from(given);
	const b = Buffer.from(token);
	return a.length === b.length && timingSafeEqual(a, b);
}

function cookie(req: IncomingMessage, name: string): string | undefined {
	for (const part of (req.headers.cookie ?? "").split(";")) {
		const [k, ...v] = part.trim().split("=");
		if (k === name) return decodeURIComponent(v.join("="));
	}
	return undefined;
}

/** The origin of a VS Code / VSCodium webview, the only cross-origin page hubd answers. */
export function isWebviewOrigin(o: string | undefined): o is string {
	return !!o && /^vscode-webview:\/\/[a-z0-9-]{1,64}$/i.test(o);
}

export function createHubd(opts: HubdOptions): { server: Server; broadcast: (m: ClientMessage) => void; attachPi: (pi: PiRpc) => void } {
	let port = 0;
	const clients = new Set<WebSocket>();
	/** Open dialogs, re-sent to clients that connect later. */
	const dialogs = new Map<string, PiRecord>();
	/** The latest Claude Code job list, re-sent to clients that connect later. */
	let jobs: ClientMessage | undefined;
	/** Full job prompts by job id: the stream sends each once, the replayed list carries them all. */
	let prompts = new Map<string, string>();
	const providerModels = opts.providerModels ?? new ProviderModelCache();
	const broadcast = (m: ClientMessage) => {
		const s = JSON.stringify(m);
		for (const c of clients) if (c.readyState === WebSocket.OPEN) c.send(s);
	};

	const hostOk = (req: IncomingMessage) => req.headers.host === `127.0.0.1:${port}` || req.headers.host === `localhost:${port}`;
	const originOk = (req: IncomingMessage) => {
		const o = req.headers.origin;
		return !o || o === `http://127.0.0.1:${port}` || o === `http://localhost:${port}` || isWebviewOrigin(o);
	};
	/** Cookie (the browser and app) or Bearer header; ?access_token= only where no header can be set. */
	const authed = (req: IncomingMessage, queryToken?: string | null) => {
		const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
		return tokenOk(bearer ?? cookie(req, "hubd_token") ?? queryToken ?? undefined, opts.token);
	};

	const server = createServer((req, res) => {
		void handle(req, res).catch((e: Error) => {
			if (!res.headersSent) send(res, e instanceof FileAccessError ? e.status : 500, { error: e.message });
		});
	});

	async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		if (!hostOk(req)) return send(res, 421, "Wrong host.");
		const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
		// CORS for the VS Code webview only; its preflight carries no token.
		const origin = req.headers.origin;
		if (isWebviewOrigin(origin) && url.pathname.startsWith("/api/")) {
			res.setHeader("access-control-allow-origin", origin);
			res.setHeader("vary", "origin");
			if (req.method === "OPTIONS") {
				res.writeHead(204, { "access-control-allow-methods": "GET, POST, PUT", "access-control-allow-headers": "authorization, content-type", "access-control-max-age": "600" });
				return void res.end();
			}
		}
		// Start link: sets the cookie and drops the token from the address bar.
		if (url.pathname === "/" && url.searchParams.has("token")) {
			if (!tokenOk(url.searchParams.get("token") ?? undefined, opts.token)) return send(res, 401, "Wrong token.");
			res.writeHead(302, { location: "/", "set-cookie": `hubd_token=${encodeURIComponent(opts.token)}; HttpOnly; SameSite=Strict; Path=/`, "cache-control": "no-store" });
			return void res.end();
		}
		if (!authed(req, url.pathname === "/api/asset" ? url.searchParams.get("access_token") : null)) return send(res, 401, "Open pi-one with the link that hubd printed (or start the app).");
		if (req.method !== "GET" && !originOk(req)) return send(res, 403, "Wrong origin.");
		const g = opts.graph;
		const pi = opts.pi();
		const q = (k: string) => url.searchParams.get(k) ?? "";
		const json = async <T>() => JSON.parse((await readBody(req)) || "{}") as T;
		const needPi = () => {
			if (!pi?.running) throw new FileAccessError(503, opts.piError() ?? "The hub (pi) is not running.");
			return pi;
		};

		switch (`${req.method} ${url.pathname}`) {
			case "GET /api/state":
				return send(res, 200, { pi: { running: !!pi?.running, error: opts.piError() ?? null }, hubLock: lockHolder("hub") ?? null, dialogs: [...dialogs.values()] });
			case "GET /api/graph":
				return send(res, 200, graphJson(g));
			case "GET /api/node": {
				const n = nodeJson(g, q("slug"));
				return n ? send(res, 200, n) : send(res, 404, { error: "No such node." });
			}
			case "GET /api/node/files": {
				const n = nodeJson(g, q("slug"));
				if (!n) return send(res, 404, { error: "No such node." });
				return send(res, 200, { root: n.filesRoot, files: n.filesRoot && existsSync(n.filesRoot) ? listMarkdown(n.filesRoot) : [] });
			}
			case "GET /api/transcript": {
				// Only sessions the graph knows (imported, rotated, Claude Code); never arbitrary paths.
				const src = g.getSessionSource(q("path"));
				if (!src || !existsSync(src.path)) return send(res, 404, { error: "Unknown session." });
				const info = src.tool === "claude" ? readClaudeSession(src.path)?.info : undefined;
				return send(res, 200, { tool: src.tool, sessionId: src.session_id ?? info?.sessionId ?? null, lines: readTranscript(src.path, src.tool).slice(-600) });
			}
			case "GET /api/harnesses": {
				// The coding agents jobs can run on (Claude Code and ~/.pi/hub/harnesses.json), for the node view.
				const reg = loadHarnesses();
				return send(res, 200, {
					harnesses: reg.list.map((h) => ({ id: h.id, label: h.label, external: h.external, canResume: h.canResume, missing: h.available() ?? null })),
					errors: reg.errors,
				});
			}
			case "GET /api/settings":
				return send(res, 200, readGuiSettings());
			case "PUT /api/settings":
				return send(res, 200, writeGuiSettings(await json<unknown>()));
			// Model classes and effort: ~/.pi/hub/models.json (provider, model, thinking per class).
			case "GET /api/models":
				return send(res, 200, modelsJson());
			case "PUT /api/node/model-class": {
				// The same recorded, undoable change as `pi-one-admin privacy <slug> --model-class C`.
				const { slug, modelClass } = await json<{ slug: string; modelClass: ModelClass }>();
				try {
					const e = setPrivacy(g, slug, null, { modelClass });
					return send(res, 200, { id: e.id, text: describeRepair(g, e) });
				} catch (e) {
					if (e instanceof RepairError) return send(res, 400, { error: e.message });
					throw e;
				}
			}
			case "PUT /api/models/effort": {
				const { cls, level } = await json<{ cls: ResolvableClass; level: ThinkingLevel | null }>();
				if (![...MODEL_CLASSES, "private"].includes(cls)) return send(res, 400, { error: `Unknown class "${cls}".` });
				try {
					setClassThinking(cls, level);
				} catch (e) {
					return send(res, 400, { error: (e as Error).message });
				}
				// The hub itself runs on the private class (main.ts); apply the change to it at once.
				let note: string | undefined;
				if (cls === "private" && level && pi?.running) await pi.command("set_thinking_level", { level }).catch((e: Error) => (note = `Saved, but the hub did not take it now: ${e.message}`));
				return send(res, 200, { ...modelsJson(), note });
			}
			// pi's provider catalog (~/.pi/agent/models.json) and which provider/model each class uses.
			case "GET /api/models/catalog":
				return send(res, 200, catalogJson());
			case "PUT /api/models/class-model": {
				const { cls, provider, model } = await json<{ cls: ResolvableClass; provider: string; model: string }>();
				if (!(RESOLVABLE_CLASSES as readonly string[]).includes(cls)) return send(res, 400, { error: `Unknown class "${cls}".` });
				const cat = readCatalog();
				if (cat.error) return send(res, 409, { error: cat.error });
				// A model from the provider's live list that models.json does not list yet is added to the
				// provider first: pi runs only listed models of a custom provider.
				const live = catalogHas(cat.providers, provider, model) ? undefined : providerModels.known(provider)?.find((m) => m.id === model);
				if (!live && !catalogHas(cat.providers, provider, model)) return send(res, 400, { error: `${provider}/${model} is not in pi's catalog (~/.pi/agent/models.json) nor in the provider's model list. Add it to the provider first.` });
				let backup: string | undefined;
				let added: string | undefined;
				try {
					if (live) added = addProviderModel(provider, live).backup;
					backup = setClassModel(cls, provider, model).backup ?? added;
				} catch (e) {
					return send(res, 409, { error: (e as Error).message });
				}
				// The hub runs on the private class (main.ts): switch it at once. pi's RPC only knows the
				// catalog it started with, so a just-added provider needs a hub restart.
				let note: string | undefined;
				if (cls === "private" && pi?.running) {
					await pi.command("set_model", { provider, modelId: model }).catch((e: Error) => (note = `Saved. The hub keeps its current model until it restarts (${e.message}).`));
					const level = loadModelClasses().map.private?.thinking;
					if (!note && level) await pi.command("set_thinking_level", { level }).catch(() => undefined);
				}
				if (live) note = [`Added ${model} to ${provider} in ~/.pi/agent/models.json.`, note].filter(Boolean).join(" ");
				return send(res, 200, { ...catalogJson(), backup: backup ?? null, note });
			}
			case "PUT /api/models/provider": {
				const input = await json<ProviderInput>();
				try {
					const { provider, backup } = saveProvider(input);
					const after = catalogJson();
					const broken = Object.entries(after.classes as Record<string, { provider: string; model: string }>)
						.filter(([, v]) => v.provider === provider.name && !provider.models.some((m) => m.id === v.model))
						.map(([k, v]) => `${k} (${v.model})`);
					const note = broken.length ? `These classes now name a model that is no longer listed: ${broken.join(", ")}.` : undefined;
					return send(res, 200, { ...after, saved: provider.name, backup: backup ?? null, note });
				} catch (e) {
					if (e instanceof CatalogError) return send(res, 400, { error: e.message });
					throw e;
				}
			}
			case "GET /api/models/provider-models": {
				// The provider's models, fetched live by hubd with the provider's key (cached; refresh=1
				// fetches again). Falls back to the saved list when there is no endpoint or it fails.
				try {
					return send(res, 200, await providerModels.get(q("provider"), q("refresh") === "1"));
				} catch (e) {
					if (e instanceof CatalogError) return send(res, 404, { error: e.message });
					throw e;
				}
			}
			case "POST /api/models/discover": {
				// Optional: an OpenAI-style GET <baseUrl>/models, sent without any key.
				const { baseUrl } = await json<{ baseUrl: string }>();
				try {
					return send(res, 200, await discoverModels(baseUrl));
				} catch (e) {
					if (e instanceof CatalogError) return send(res, 400, { error: e.message });
					throw e;
				}
			}
			case "GET /api/changes":
				return send(res, 200, g.lifecycleEvents({ includeUndone: true, limit: 100 }).map((e) => ({ id: e.id, at: e.at, action: e.action, auto: !!e.auto, text: describeEvent(g, e), undone: !!e.undone_at })));
			case "GET /api/file": {
				const p = checkFile(g, q("path"), "read");
				if (!existsSync(p)) return send(res, 404, { error: "No such file." });
				return send(res, 200, { path: p, content: readFileSync(p, "utf8"), mtime: statSync(p).mtime.toISOString() });
			}
			case "PUT /api/file": {
				const p = checkFile(g, q("path"), "write");
				const { content, mtime } = await json<{ content: string; mtime?: string }>();
				// Refuse to overwrite a file that changed on disk since it was loaded (e.g. a task view).
				if (mtime && existsSync(p) && statSync(p).mtime.toISOString() !== mtime) return send(res, 409, { error: "The file changed on disk. Reload it first." });
				writeMarkdown(p, content);
				return send(res, 200, { path: p, mtime: statSync(p).mtime.toISOString() });
			}
			case "GET /api/asset": {
				const p = checkFile(g, q("path"), "asset");
				if (!existsSync(p)) return send(res, 404, "Not found.");
				res.writeHead(200, {
					"content-type": IMAGE_TYPES[extname(p).toLowerCase()] ?? "text/plain; charset=utf-8",
					"content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
					"cache-control": "no-store",
				});
				return void res.end(readFileSync(p));
			}
			case "GET /api/hub/messages": {
				const data = await needPi().command<{ messages: unknown[] }>("get_messages");
				return send(res, 200, { messages: (data.messages ?? []).map(stripThinking) });
			}
			case "GET /api/hub/state":
				return send(res, 200, await needPi().command("get_state"));
			case "POST /api/hub/prompt": {
				const { text, behavior } = await json<{ text: string; behavior?: "steer" | "followUp" }>();
				if (!text?.trim()) return send(res, 400, { error: "Empty message." });
				return send(res, 200, await needPi().command("prompt", { message: text, ...(behavior ? { streamingBehavior: behavior } : {}) }));
			}
			case "POST /api/hub/abort":
				return send(res, 200, await needPi().command("abort"));
			case "POST /api/command": {
				const { text } = await json<{ text: string }>();
				if (!text?.startsWith("/")) return send(res, 400, { error: "Commands start with /." });
				return send(res, 200, await needPi().command("prompt", { message: text }));
			}
			case "POST /api/ui-response": {
				const { id, ...answer } = await json<{ id: string; value?: string; confirmed?: boolean; cancelled?: boolean }>();
				dialogs.delete(id);
				needPi().uiResponse(id, answer);
				return send(res, 200, { ok: true });
			}
			case "POST /api/pi/restart": {
				const err = await opts.restartPi();
				return err ? send(res, 409, { error: err }) : send(res, 200, { ok: true });
			}
		}
		if (url.pathname.startsWith("/api/")) return send(res, 404, { error: "Unknown API." });
		return serveStatic(url.pathname, res);
	}

	function serveStatic(pathname: string, res: ServerResponse): void {
		const root = resolve(opts.staticDir);
		const index = join(root, "index.html");
		if (!existsSync(index)) return send(res, 503, "The GUI is not built yet: run `npm run gui:build` in the pi-one folder.");
		let p = normalize(join(root, decodeURIComponent(pathname)));
		if (!p.startsWith(root + sep) && p !== root) return send(res, 403, "No.");
		if (!existsSync(p) || statSync(p).isDirectory()) p = index;
		res.writeHead(200, {
			"content-type": STATIC_TYPES[extname(p)] ?? "application/octet-stream",
			"cache-control": p === index ? "no-store" : "max-age=31536000, immutable",
		});
		res.end(readFileSync(p));
	}

	const wss = new WebSocketServer({ noServer: true });
	server.on("upgrade", (req, socket, head) => {
		const u = new URL(req.url ?? "/", "http://x");
		if (!hostOk(req) || !originOk(req) || !authed(req, u.searchParams.get("access_token")) || u.pathname !== "/ws") {
			socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
			return socket.destroy();
		}
		wss.handleUpgrade(req, socket, head, (ws) => {
			clients.add(ws);
			ws.on("close", () => clients.delete(ws));
			for (const d of dialogs.values()) ws.send(JSON.stringify({ type: "ui", request: d } satisfies ClientMessage));
			if (jobs) ws.send(JSON.stringify(jobs));
		});
	});

	server.on("listening", () => {
		const a = server.address();
		port = typeof a === "object" && a ? a.port : 0;
	});

	// Graph changes from any process (pi under hubd, lifecycle, a TUI) show up via SQLite's data_version.
	let version = -1;
	const poll = setInterval(() => {
		try {
			const v = (opts.graph.db.prepare("PRAGMA data_version").get() as { data_version: number }).data_version;
			if (version !== -1 && v !== version) broadcast({ type: "graph" });
			version = v;
		} catch {
			// graph closed during shutdown
		}
	}, 1500);
	server.on("close", () => {
		clearInterval(poll);
		for (const c of clients) c.close();
	});

	const attachPi = (pi: PiRpc) => {
		pi.on("record", (rec) => {
			if (rec.type === "extension_ui_request" && DIALOGS.has(String(rec.method))) dialogs.set(String(rec.id), rec);
			const m = toClient(rec);
			// The newest Claude Code job list, for pages that connect later.
			if (m?.type === "gui" && m.event.type === "jobs") {
				const list = (Array.isArray(m.event.jobs) ? m.event.jobs : []) as { id: string; prompt?: string }[];
				const known = prompts;
				prompts = new Map();
				for (const j of list) {
					const p = j.prompt ?? known.get(j.id);
					if (p !== undefined) prompts.set(j.id, p);
				}
				jobs = { ...m, event: { ...m.event, jobs: list.map((j) => (prompts.has(j.id) ? { ...j, prompt: prompts.get(j.id) } : j)) } };
			}
			if (m) broadcast(m);
		});
		pi.on("exit", ({ code, stderr }) => {
			dialogs.clear();
			jobs = undefined;
			prompts = new Map();
			broadcast({ type: "pi_exit", code, stderr: stderr.slice(-4000) });
		});
	};

	return { server, broadcast, attachPi };
}
