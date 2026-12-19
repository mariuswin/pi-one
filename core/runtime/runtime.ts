import { mkdirSync, statSync } from "node:fs";
import type { Model } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	type AgentSessionEvent,
	createAgentSession,
	DefaultResourceLoader,
	getAgentDir,
	type ModelRuntime,
	SessionManager,
	SettingsManager,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { GraphStore } from "../graph/store.ts";
import type { NodeRow } from "../graph/types.ts";
import { type KindTemplate, loadKinds, matchesPattern } from "./kinds.ts";
import { acquireLock, nodeLockName } from "../lock.ts";
import { logEvent } from "../log.ts";
import { canRead, nodeAccess, within } from "../policy/access.ts";
import { selectNodeTools } from "../policy/node-tools.ts";
import { nodeBuiltinTools } from "../policy/tools.ts";
import { type ResolvableClass, resolveModelClassFresh } from "./models.ts";
import { takeNotes } from "../notes.ts";

/** Size and mtime of a session file ("" when there is none yet). */
function fileStamp(path: string | undefined): string {
	if (!path) return "";
	try {
		const st = statSync(path);
		return `${st.size}:${st.mtimeMs}`;
	} catch {
		return "";
	}
}

/** Custom entry written into every node session so that any pi instance can recognize it. */
export const NODE_MARKER = "pi-one-node";

export type NodeEvent =
	| { type: "turn_start"; node: NodeRow; prompt: string }
	| { type: "text_delta"; node: NodeRow; delta: string }
	| { type: "thinking"; node: NodeRow }
	| { type: "tool_start"; node: NodeRow; toolCallId: string; name: string; args: unknown }
	| { type: "tool_end"; node: NodeRow; toolCallId: string; name: string; isError: boolean }
	| { type: "turn_end"; node: NodeRow; result: NodeTurnResult };

export interface NodeTurnResult {
	nodeId: string;
	slug: string;
	prompt: string;
	text: string;
	aborted: boolean;
	error?: string;
	tokens: number | null;
	contextWindow: number | null;
	toolCalls: number;
	modelNote?: string;
}

export interface NodeRuntimeOptions {
	graph: GraphStore;
	/** Lazily creates the shared ModelRuntime for all node sessions. */
	modelRuntime: () => Promise<ModelRuntime>;
	/** Asks the user to allow a node write outside its folder (hub UI). Without it, such writes fail. */
	askWrite?: (node: NodeRow, path: string) => Promise<string | undefined>;
	/** Model used when a model class is not configured (the model selected in pi). */
	fallbackModel: () => Model<any> | undefined;
	/** Hub tools that every node gets (remember, task_*, past_sessions). */
	sharedTools: (node: NodeRow) => ToolDefinition[];
	/** Tool patterns the hub turns off in every node (e.g. the web tools when the hub runs with --no-web). */
	hubDenyTools?: () => string[];
	/** True for extension paths that must not load in node sessions (the hub extension itself). */
	isHubExtension: (path: string) => boolean;
	/** Extra system-prompt text per node (identity, parent context). */
	nodeContext?: (node: NodeRow) => string;
	kinds?: Map<string, KindTemplate>;
	agentDir?: string;
	/** Session directory override (tests). Default: pi's per-cwd session dir, so `pi -r` finds nodes. */
	sessionDir?: string;
	/** Called after every finished node turn, once the runtime is free again. */
	onTurnEnd?: (node: NodeRow, result: NodeTurnResult) => void;
}

interface OpenNode {
	session: AgentSession;
	/** What the session was built from (folder, ancestry, privacy, grants); see structure(). */
	structure: string;
	/** Tools the node may use (node-tools.ts); a turn's own tool list can only narrow this. */
	allowed: string[];
	lastUsed: number;
	/** Size and mtime of the session file after the hub last wrote it; a change means someone else did. */
	stamp: string;
	modelNote?: string;
	lastFallback?: string;
}

/** The parts of an assistant message the turn result needs. */
interface TurnReply {
	stopReason?: string;
	errorMessage?: string;
	content?: { type: string; text?: string }[];
}

/**
 * Owns the AgentSessions of graph nodes. At most one node turn runs at a time.
 * No TUI or extension-API coupling: events go out through callbacks.
 */
export class NodeRuntime {
	private readonly open = new Map<string, OpenNode>();
	private readonly opening = new Map<string, Promise<OpenNode>>();
	private active: { nodeId: string; session: AgentSession } | undefined;
	private readonly kinds: Map<string, KindTemplate>;

	constructor(private readonly opts: NodeRuntimeOptions) {
		this.kinds = opts.kinds ?? loadKinds();
	}

	get busy(): boolean {
		return this.active !== undefined;
	}

	get activeNodeId(): string | undefined {
		return this.active?.nodeId;
	}

	kind(kind: string): KindTemplate | undefined {
		return this.kinds.get(kind);
	}

	kindNames(): string[] {
		return [...this.kinds.keys()];
	}

	isOpen(nodeId: string): boolean {
		return this.open.has(nodeId);
	}

	/** Opens (or creates) the session of a node. */
	async openNode(nodeId: string): Promise<AgentSession> {
		const existing = this.open.get(nodeId);
		// The graph can change under an open session (another process, e.g. pi-one-admin): a session
		// keeps the folder, access rules and context it was built with, so rebuild it when they moved.
		if (existing && this.active?.nodeId !== nodeId && existing.structure !== this.structure(nodeId)) this.dispose(nodeId);
		// The user may have worked in the node's own session meanwhile (M-m J): reload it from the file,
		// or the next turn would continue from the old end and fork the conversation.
		else if (existing && this.active?.nodeId !== nodeId && existing.stamp !== fileStamp(existing.session.sessionFile)) this.dispose(nodeId);
		const current = this.open.get(nodeId);
		if (current) {
			current.lastUsed = Date.now();
			return current.session;
		}
		let p = this.opening.get(nodeId);
		if (!p) {
			p = this.doOpen(nodeId).finally(() => this.opening.delete(nodeId));
			this.opening.set(nodeId, p);
		}
		return (await p).session;
	}

	private async doOpen(nodeId: string): Promise<OpenNode> {
		const { graph } = this.opts;
		let node = graph.requireNode(nodeId);
		const cwd = node.cwd ?? process.cwd();
		const agentDir = this.opts.agentDir ?? getAgentDir();
		const kind = this.kinds.get(node.kind) ?? this.kinds.get("general");

		let sm: SessionManager;
		let fresh = false;
		if (node.session_file) {
			sm = SessionManager.open(node.session_file, this.opts.sessionDir);
		} else {
			sm = SessionManager.create(cwd, this.opts.sessionDir);
			fresh = true;
			node = graph.updateNode(node.id, { sessionFile: sm.getSessionFile() ?? null });
		}

		const settingsManager = SettingsManager.create(cwd, agentDir);
		const append: string[] = [];
		if (kind?.systemPrompt) append.push(kind.systemPrompt);
		const extra = this.opts.nodeContext?.(node);
		if (extra) append.push(extra);
		const access = nodeAccess(graph, node);
		access.askWrite = this.opts.askWrite ? (path) => this.opts.askWrite!(node, path) : undefined;
		mkdirSync(access.root, { recursive: true });
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			appendSystemPrompt: append,
			// Context files (AGENTS.md …) only from folders the node may read, plus the global agent dir.
			agentsFilesOverride: (base) => ({ agentsFiles: base.agentsFiles.filter((f) => within(f.path, agentDir) || canRead(access, f.path)) }),
			extensionsOverride: (base) => ({
				...base,
				extensions: base.extensions.filter((e) => !this.opts.isHubExtension(e.path)),
			}),
		});
		await resourceLoader.reload();

		const modelRuntime = await this.opts.modelRuntime();
		const resolved = await resolveModelClassFresh(this.classOf(node), modelRuntime, this.opts.fallbackModel());
		const ownTools = [...nodeBuiltinTools(access, node.slug), ...this.opts.sharedTools(node)];

		const { session } = await createAgentSession({
			cwd,
			agentDir,
			modelRuntime,
			model: resolved.model,
			thinkingLevel: resolved.thinking,
			settingsManager,
			resourceLoader,
			sessionManager: sm,
			// Same names as the built-ins: path-checked file tools and sandboxed bash replace them.
			customTools: ownTools,
		});
		await session.bindExtensions({ mode: "print" });

		// pi-one's tools follow the kind's allowlist, other packages' tools are on unless the kind,
		// the policy or the hub turns them off, and private nodes never get the web tools.
		const own = new Set(ownTools.map((t) => t.name));
		const { active, dropped } = selectNodeTools(
			session.getAllTools().map((t) => ({ name: t.name, own: own.has(t.name) || t.sourceInfo?.path?.startsWith("builtin:") === true })),
			{
				kindTools: kind?.tools ?? ["*"],
				extensionTools: kind?.extensionTools ?? ["*"],
				private: graph.isPrivate(node.id),
				policy: access.policy,
				hubDeny: this.opts.hubDenyTools?.(),
			},
		);
		session.setActiveToolsByName(active);
		const off = dropped.filter((d) => d.reason !== "kind");
		if (off.length) logEvent("routing", { action: "node_tools_off", node: node.slug, tools: off.map((d) => `${d.name}:${d.reason}`) });

		if (fresh) {
			sm.appendCustomEntry(NODE_MARKER, { nodeId: node.id, slug: node.slug, kind: node.kind });
			session.setSessionName(`[hub] ${node.title}`);
		}

		const entry: OpenNode = { session, structure: this.structure(nodeId), allowed: active, lastUsed: Date.now(), stamp: fileStamp(session.sessionFile), modelNote: resolved.fallback, lastFallback: resolved.fallback };
		this.open.set(nodeId, entry);
		return entry;
	}

	/**
	 * Sends a prompt to a node and streams events. Rejects if another node turn is running.
	 * Resolves when the node has settled.
	 */
	async prompt(nodeId: string, text: string, onEvent?: (e: NodeEvent) => void, opts: { tools?: string[] } = {}): Promise<NodeTurnResult> {
		if (this.active) {
			const busyNode = this.opts.graph.getNode(this.active.nodeId);
			throw new Error(`Node "${busyNode?.slug ?? this.active.nodeId}" is still working. Wait or abort it first.`);
		}
		const node = this.opts.graph.assertFocusable(nodeId);
		// The node's lock: held by a session the user opened on this node (M-m J), and by the hub for the
		// length of a turn, so the two never write the same session file at once.
		const lock = acquireLock(nodeLockName(nodeId), "hub");
		if (!lock.ok) throw new Error(`The user is working in "${node.slug}" directly (its own session, pid ${lock.holder.pid}). Ask them there, or wait until they close it.`);
		// Reserve the slot before any await so two prompts cannot both start.
		this.active = { nodeId, session: undefined as unknown as AgentSession };
		let unsubscribe: (() => void) | undefined;
		let text_ = "";
		let toolCalls = 0;
		let error: string | undefined;
		let aborted = false;
		let finished: NodeTurnResult | undefined;
		const turnReplies: TurnReply[] = [];
		try {
			const session = await this.openNode(nodeId);
			this.active.session = session;
			const entry = this.open.get(nodeId)!;
			await this.applyModelClass(node, session, entry);
			onEvent?.({ type: "turn_start", node, prompt: text });
			unsubscribe = session.subscribe((ev: AgentSessionEvent) => {
				if (ev.type === "message_update") {
					const a = ev.assistantMessageEvent;
					if (a.type === "text_delta") onEvent?.({ type: "text_delta", node, delta: a.delta });
					else if (a.type === "thinking_delta") onEvent?.({ type: "thinking", node });
				} else if (ev.type === "tool_execution_start") {
					toolCalls++;
					onEvent?.({ type: "tool_start", node, toolCallId: ev.toolCallId, name: ev.toolName, args: ev.args });
				} else if (ev.type === "tool_execution_end") {
					onEvent?.({ type: "tool_end", node, toolCallId: ev.toolCallId, name: ev.toolName, isError: ev.isError });
				} else if (ev.type === "message_end" && ev.message.role === "assistant") {
					turnReplies.push(ev.message as TurnReply);
				} else if (ev.type === "agent_settled") {
					aborted = ev.aborted;
				}
			});
			const previousTools = session.getActiveToolNames();
			// A turn's tool list narrows the node's tools; it never adds one the node may not have (e.g. web in a private node).
			if (opts.tools) session.setActiveToolsByName(entry.allowed.filter((n) => matchesPattern(n, opts.tools!)));
			// Notes left for the node go in front of the message; delivered once the turn ran.
			const notes = takeNotes(this.opts.graph, nodeId);
			try {
				await session.prompt(notes ? `${notes.text}\n\n---\n\n${text}` : text, { source: "extension" });
				notes?.commit();
			} catch (e) {
				error = (e as Error).message;
			} finally {
				if (opts.tools) session.setActiveToolsByName(previousTools);
			}
			// The assistant messages of this turn come from the events, not from session.messages: pi may
			// compact the session (or drop a failed attempt before a retry) during the turn, which
			// rewrites that list, so slicing it by the length before the prompt can lose the reply.
			const last = turnReplies.at(-1);
			if (last?.stopReason === "aborted") aborted = true;
			if (last?.stopReason === "error" && !error) error = last.errorMessage ?? "model error";
			// Only text produced in this turn: an aborted turn must not repeat the previous answer.
			text_ = turnReplies
				.map((m) => (m.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join(""))
				.filter((t) => t.trim())
				.at(-1) ?? "";
			const usage = session.getContextUsage();
			this.opts.graph.touch(nodeId, usage?.tokens ?? undefined);
			entry.lastUsed = Date.now();
			entry.stamp = fileStamp(session.sessionFile);
			const result: NodeTurnResult = {
				nodeId,
				slug: node.slug,
				prompt: text,
				text: text_,
				aborted,
				error,
				tokens: usage?.tokens ?? null,
				contextWindow: usage?.contextWindow ?? null,
				toolCalls,
				modelNote: entry.modelNote,
			};
			entry.modelNote = undefined;
			onEvent?.({ type: "turn_end", node, result });
			finished = result;
			return result;
		} finally {
			unsubscribe?.();
			this.active = undefined;
			lock.release();
			if (finished) this.opts.onTurnEnd?.(this.opts.graph.getNode(nodeId) ?? node, finished);
		}
	}

	/** Queues a steering message into the running node turn. */
	async steer(text: string): Promise<boolean> {
		const s = this.active?.session;
		if (!s) return false;
		await s.steer(text);
		return true;
	}

	/** Aborts the running node turn, if any. */
	async abort(): Promise<void> {
		const s = this.active?.session;
		if (s) await s.abort();
	}

	usage(nodeId: string): { tokens: number | null; contextWindow: number; percent: number | null } | undefined {
		return this.open.get(nodeId)?.session.getContextUsage();
	}

	/** Re-reads models.json before each turn, so a changed class applies without reopening the node. */
	private async applyModelClass(node: NodeRow, session: AgentSession, entry: OpenNode): Promise<void> {
		const resolved = await resolveModelClassFresh(this.classOf(node), await this.opts.modelRuntime(), this.opts.fallbackModel());
		// Report a fallback once per change, not on every turn.
		if (resolved.fallback !== entry.lastFallback) entry.modelNote = resolved.fallback;
		entry.lastFallback = resolved.fallback;
		const cur = session.model;
		if (resolved.model && (cur?.provider !== resolved.model.provider || cur?.id !== resolved.model.id)) await session.setModel(resolved.model);
		if (resolved.thinking && session.thinkingLevel !== resolved.thinking) session.setThinkingLevel(resolved.thinking);
		logEvent("routing", { action: "node_turn", node: node.slug, private: this.opts.graph.isPrivate(node.id), provider: session.model?.provider, model: session.model?.id });
	}

	/** Fingerprint of everything a session's tools and context are built from. */
	private structure(nodeId: string): string {
		const g = this.opts.graph;
		const n = g.getNode(nodeId);
		if (!n) return "";
		return JSON.stringify([n.slug, n.cwd, n.session_file, n.kind, g.isPrivate(nodeId), g.path(nodeId).map((a) => a.id), g.effectiveGrants(nodeId).map((x) => `${x.mode}:${x.path}`).sort()]);
	}

	/** Private nodes (or children of private nodes) run only on the `private` class. */
	classOf(node: NodeRow): ResolvableClass {
		return this.opts.graph.isPrivate(node.id) ? "private" : node.model_class;
	}

	modelOf(nodeId: string): string | undefined {
		const m = this.open.get(nodeId)?.session.model;
		return m ? `${m.provider}/${m.id}` : undefined;
	}

	dispose(nodeId: string): void {
		if (this.active?.nodeId === nodeId) return;
		const e = this.open.get(nodeId);
		if (!e) return;
		e.session.dispose();
		this.open.delete(nodeId);
	}

	/** Disposes sessions idle for longer than maxIdleMs (except the running one). */
	disposeIdle(maxIdleMs: number): string[] {
		const cutoff = Date.now() - maxIdleMs;
		const closed: string[] = [];
		for (const [id, e] of this.open) {
			if (e.lastUsed < cutoff && this.active?.nodeId !== id) {
				this.dispose(id);
				closed.push(id);
			}
		}
		return closed;
	}

	async disposeAll(): Promise<void> {
		await this.abort();
		for (const id of [...this.open.keys()]) {
			this.open.get(id)?.session.dispose();
			this.open.delete(id);
		}
	}
}
