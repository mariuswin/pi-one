import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import type { ModelRuntime, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { GraphStore } from "./graph/store.ts";
import type { ItemRow, LifecycleEventRow, ModelClass, NewNode, NodeRow } from "./graph/types.ts";
import type { Task, TaskOrigin } from "./tasks/types.ts";
import { hubDir, hubPaths } from "./paths.ts";
import { loadKinds, type KindTemplate } from "./runtime/kinds.ts";
import { type ResolvableClass, resolveModelClassFresh } from "./runtime/models.ts";
import { NodeRuntime } from "./runtime/runtime.ts";
import { summarizeNode } from "./runtime/summaries.ts";
import { Lifecycle } from "./lifecycle/lifecycle.ts";
import { lifecycleTools } from "./lifecycle/tools.ts";
import { applyImport, type ImportPlan, type ImportResult, readTranscript } from "./import/sessions.ts";
import { pastSessionTools } from "./import/tools.ts";
import { ClaudeJobs } from "./claude/jobs.ts";
import { claudeCodeTool, claudeJobsTool, nodeCreateTool } from "./claude/tools.ts";
import { privateByPath, tooBroad } from "./policy/access.ts";
import { logEvent } from "./log.ts";
import { BD_VERSION, BdClient, BdMissingError } from "./tasks/bd.ts";
import { TaskService } from "./tasks/service.ts";
import { isDraft } from "./tasks/standard.ts";
import { defaultMailDeps, type MailDeps } from "./mail/mail.ts";
import { mailTools } from "./mail/tools.ts";
import { TaskViews } from "./tasks/views.ts";
import { taskTools } from "./tasks/tools.ts";
import { phase2Stubs, rememberTool } from "./tools.ts";
import { Herdr, type HcRunner } from "./herdr.ts";
import { NodeSessions } from "./node-sessions.ts";
import { sessionTools } from "./session-tools.ts";

export interface ReadyTaskInfo {
	id: string;
	title: string;
	owner?: string;
	due?: string;
	/** No goal or done-when checks yet (core/tasks/standard.ts). */
	draft?: boolean;
}

/** Events emitted by the hub core. UIs and the future daemon subscribe to them. */
export interface HubEvents {
	/** A task became ready because another task changed. Phase 2 forwards this to the owner node. */
	task_unblocked: [{ task: ReadyTaskInfo; byTask: string; byNode?: string }];
	tasks_changed: [{ node?: string; origin: TaskOrigin }];
	task_done: [{ task: Task; origin: TaskOrigin }];
	item_changed: [{ node: NodeRow; item: ItemRow }];
	notice: [{ level: "info" | "warning" | "error"; text: string }];
	/** The automatic session management (or an undo) changed the graph. */
	graph_changed: [{ events: LifecycleEventRow[]; text: string }];
}

export interface HubOptions {
	/**
	 * Where the discovery pass looks for sessions started outside the hub. Unset: it does not look
	 * (tests must never read the user's real sessions); the extension passes pi's and Claude Code's.
	 */
	discoverDirs?: { pi: string; claude: string };
	/** herdr-core (`hc`) for running node sessions; tests pass a fake. Default: the real one. */
	herdr?: HcRunner;
	/** The pi command line that node sessions start with in herdr (default ["pi"]). */
	piArgv?: string[];
	/** notmuch and emacsclient for the mail tools; tests pass fixtures. Default: the real ones. */
	mail?: MailDeps;
	/** Creates the ModelRuntime shared by node sessions and summaries. */
	modelRuntime: () => Promise<ModelRuntime>;
	/** The model currently selected in pi (fallback for unconfigured model classes). */
	fallbackModel: () => Model<any> | undefined;
	/** True for extension paths that must not load in node sessions. */
	isHubExtension: (path: string) => boolean;
	/** Whether this process hosts node sessions (hub mode) or only serves tools (node mode). */
	withRuntime: boolean;
	/** Tool patterns turned off in every node session (the hub's --no-web; see node-tools.ts). */
	hubDenyTools?: () => string[];
	graphPath?: string;
	/** Overrides for the Beads client (tests). */
	bd?: { beadsDir?: string; bin?: string; env?: Record<string, string> };
	agentDir?: string;
	sessionDir?: string;
	kinds?: Map<string, KindTemplate>;
}

/** Bundles all core services. Created by the pi extension. */
export class Hub {
	readonly graph: GraphStore;
	readonly events = new EventEmitter<HubEvents>();
	readonly kinds: Map<string, KindTemplate>;
	readonly runtime: NodeRuntime | undefined;
	/** Markdown task lists; started by the hub extension in hub mode only. */
	readonly views: TaskViews;
	/** Automatic session management: summaries, compaction, same-folder merge. */
	readonly lifecycle: Lifecycle;
	/** Delegations to Claude Code and the other harnesses, running in the background (queued per session, parallel across sessions). */
	readonly claude: ClaudeJobs;
	/** Node sessions in herdr: open them, send into them. */
	readonly sessions: NodeSessions;
	private modelRuntimePromise: Promise<ModelRuntime> | undefined;
	/** Extra shared-tool providers (tasks, past sessions) registered by later modules. */
	private mailDeps: MailDeps | undefined;
	private readonly toolProviders: ((owner: NodeRow | undefined) => ToolDefinition[])[] = [];
	/** Supplies ready tasks for the hub map and widget; replaced by the tasks module. */
	readyTasks: () => Promise<{ tasks: ReadyTaskInfo[]; note?: string }> = async () => ({ tasks: [], note: "(task tracking not set up)" });
	private readonly itemListeners: ((node: NodeRow, item: ItemRow) => Promise<void> | void)[] = [];

	constructor(readonly opts: HubOptions) {
		mkdirSync(hubDir(), { recursive: true });
		this.graph = new GraphStore(opts.graphPath ?? hubPaths.graph());
		this.kinds = opts.kinds ?? loadKinds();
		this.lifecycle = new Lifecycle(this);
		this.claude = new ClaudeJobs(this);
		this.sessions = new NodeSessions(this.graph, new Herdr(opts.herdr), { sessionDir: opts.sessionDir, piArgv: opts.piArgv });
		this.addToolProvider((owner) => taskTools(this, () => this.tasks(), owner));
		this.addToolProvider((owner) => pastSessionTools(this, owner));
		// Mail only where the model is the trusted one: the hub and private nodes (see core/mail/tools.ts).
		this.addToolProvider((owner) => (owner && !this.graph.isPrivate(owner.id) ? [] : mailTools(() => this.opts.mail ?? (this.mailDeps ??= defaultMailDeps()))));
		// Hub-only tools: act on the graph and delegate to Claude Code.
		this.addToolProvider((owner) =>
			owner ? [] : [nodeCreateTool(this), claudeCodeTool(this), claudeJobsTool(this), ...lifecycleTools(this), ...sessionTools(this)],
		);
		this.views = new TaskViews(this.graph, () => this.tasks());
		this.readyTasks = async () => {
			try {
				const ready = await (await this.tasks()).ready();
				return { tasks: ready.map((t) => ({ id: t.id, title: t.title, owner: t.owner, due: t.due, draft: isDraft(t.description) })) };
			} catch (e) {
				return { tasks: [], note: e instanceof BdMissingError ? "(Beads/bd not installed: tasks disabled)" : `(tasks unavailable: ${(e as Error).message.split("\n")[0]})` };
			}
		};
		if (opts.withRuntime) {
			this.runtime = new NodeRuntime({
				graph: this.graph,
				kinds: this.kinds,
				agentDir: opts.agentDir,
				sessionDir: opts.sessionDir,
				modelRuntime: () => this.modelRuntime(),
				fallbackModel: opts.fallbackModel,
				isHubExtension: opts.isHubExtension,
				hubDenyTools: opts.hubDenyTools,
				sharedTools: (node) => this.sharedTools(node),
				nodeContext: (node) => this.nodeContext(node),
				askWrite: (node, path) => this.approveWrite(node, path),
				onTurnEnd: (node) => this.lifecycle.afterTurn(node),
			});
		}
	}

	private tasksPromise: Promise<TaskService> | undefined;

	/** The task service. Rejects with BdMissingError (install hint) when bd is not available. */
	tasks(): Promise<TaskService> {
		this.tasksPromise ??= (async () => {
			const bd = new BdClient({ beadsDir: this.opts.bd?.beadsDir ?? hubPaths.beads(), bin: this.opts.bd?.bin, env: this.opts.bd?.env });
			const v = await bd.version();
			if (v !== BD_VERSION) {
				this.events.emit("notice", { level: "warning", text: `pi-one is tested with bd ${BD_VERSION}; found ${v}. Task commands may misbehave.` });
			}
			return new TaskService(bd, {
				onUnblocked: (e) =>
					this.events.emit("task_unblocked", { task: { id: e.task.id, title: e.task.title, owner: e.task.owner, due: e.task.due }, byTask: e.byTask, byNode: e.byNode }),
				onChanged: (owners, origin) => {
					for (const node of owners.length ? owners : [undefined]) this.events.emit("tasks_changed", { node, origin });
				},
				onDone: (task, origin) => this.events.emit("task_done", { task, origin }),
			});
		})().catch((e) => {
			this.tasksPromise = undefined;
			throw e;
		});
		return this.tasksPromise;
	}

	modelRuntime(): Promise<ModelRuntime> {
		this.modelRuntimePromise ??= this.opts.modelRuntime();
		return this.modelRuntimePromise;
	}

	addToolProvider(p: (owner: NodeRow | undefined) => ToolDefinition[]): void {
		this.toolProviders.push(p);
	}

	onItem(listener: (node: NodeRow, item: ItemRow) => Promise<void> | void): void {
		this.itemListeners.push(listener);
	}

	async onItemChanged(node: NodeRow, item: ItemRow): Promise<void> {
		this.events.emit("item_changed", { node, item });
		for (const l of this.itemListeners) await l(node, item);
	}

	/** Tools available in every node (and in the hub with an explicit `node` argument). */
	sharedTools(owner: NodeRow | undefined): ToolDefinition[] {
		return [rememberTool(this, owner), ...this.toolProviders.flatMap((p) => p(owner)), ...phase2Stubs()];
	}

	/** Creates a node. Non-coding nodes without cwd get a private workspace directory. */
	createNode(input: NewNode): NodeRow {
		const kind = this.kinds.get(input.kind);
		if (!kind) throw new Error(`Unknown kind "${input.kind}". Known kinds: ${[...this.kinds.keys()].join(", ")}.`);
		// Notes and nodes in private folders (policy.json) are private by default: they stay on the trusted model.
		const priv = input.private ?? (input.kind === "notes" || (input.cwd ? privateByPath(input.cwd) : false));
		const node = this.graph.createNode({ ...input, modelClass: input.modelClass ?? kind.modelClass, private: priv });
		if (!node.cwd) {
			const ws = join(hubDir(), "nodes", node.slug);
			mkdirSync(ws, { recursive: true });
			return this.graph.updateNode(node.id, { cwd: ws });
		}
		return node;
	}

	nodeContext(node: NodeRow): string {
		const path = this.graph.path(node.id).map((n) => n.slug).join(" / ");
		const parent = node.parent_id ? this.graph.getNode(node.parent_id) : undefined;
		const lines = [
			`You are the node "${node.title}" (slug ${node.slug}, kind ${node.kind}) in a hub of sessions. Path: ${path}.`,
			"The user reaches you through the hub. Answer as this node; stay within its scope.",
		];
		// A private parent's summary never reaches a node that may run on an external model.
		if (parent?.summary_l1 && (!this.graph.isPrivate(parent.id) || this.graph.isPrivate(node.id))) {
			lines.push(`Parent node "${parent.title}" summary: ${parent.summary_l1}`);
		}
		// Set by the session management: a handover after a compaction, merged-in nodes.
		if (node.brief) lines.push("", "## Brief from earlier sessions of this node", node.brief, "Earlier sessions are readable with past_sessions.");
		return lines.join("\n");
	}

	async resolveModel(cls: ResolvableClass) {
		const mr = await this.modelRuntime();
		return resolveModelClassFresh(cls, mr, this.opts.fallbackModel());
	}

	/** Regenerates L0 and L1 of a node with the `cheap` model class (`private` for private nodes). */
	async summarize(nodeId: string, signal?: AbortSignal): Promise<NodeRow> {
		if (!this.runtime) throw new Error("Summaries need the hub runtime.");
		const node = this.graph.requireNode(nodeId);
		// Taken before the model call: a turn that ends meanwhile leaves the summary stale.
		const startedAt = new Date().toISOString();
		const session = await this.runtime.openNode(nodeId);
		// Private nodes are summarized by the trusted `private` model, never by `cheap`.
		const cls = this.graph.isPrivate(node.id) ? "private" : "cheap";
		const { model, fallback } = await this.resolveModel(cls);
		if (!model) throw new Error(`No model for class "${cls}"${fallback ? ` (${fallback})` : ""}.`);
		// Work done outside the hub since the last summary (Claude Code, other pi sessions in its folder,
		// found by the discovery pass) belongs in it too: the newest three, their latest part.
		const outside = this.graph
			.sessionSources(node.id)
			.filter((src) => src.path !== node.session_file && src.updated_at && (!node.summary_at || src.updated_at > node.summary_at))
			.slice(0, 3)
			.reverse()
			.flatMap((src) => readTranscript(src.path, src.tool).slice(-40).map((l) => ({ role: l.role, content: l.text })));
		const s = await summarizeNode(await this.modelRuntime(), model, node, [...outside, ...session.messages] as never, signal);
		return this.graph.updateNode(nodeId, { summaryL0: s.l0, summaryL1: s.l1, summaryAt: startedAt });
	}

	/** Set by the UI: asks the user whether a node may write outside its folder. */
	approver: ((node: NodeRow, folder: string) => Promise<boolean>) | undefined;

	/** A yes is remembered as a read-write grant on the project folder (nearest folder with .git, else the file's folder). */
	async approveWrite(node: NodeRow, path: string): Promise<string | undefined> {
		if (!this.approver) return undefined;
		let folder = existsSync(path) && statSync(path).isDirectory() ? path : dirname(path);
		for (let d = folder; d !== dirname(d) && !tooBroad(d); d = dirname(d)) {
			if (existsSync(join(d, ".git"))) {
				folder = d;
				break;
			}
		}
		if (tooBroad(folder)) return undefined;
		const ok = await this.approver(node, folder);
		if (ok) this.graph.grantPath(node.id, folder, "rw");
		logEvent("routing", { action: "write_approval", node: node.slug, folder, ok });
		return ok ? folder : undefined;
	}

	/** Creates the nodes of an import plan. Imported session files are only read, never changed. */
	importSessions(plan: ImportPlan): ImportResult {
		return applyImport(this.graph, plan, (input) => this.createNode({ ...input, sessionFile: input.sessionFile ?? null }));
	}

	/** Summaries from imported sessions (newest five), on `private` for private nodes, else `cheap`. */
	async summarizeImported(nodeId: string, signal?: AbortSignal): Promise<NodeRow> {
		const node = this.graph.requireNode(nodeId);
		const cls = this.graph.isPrivate(node.id) ? "private" : "cheap";
		const { model, fallback } = await this.resolveModel(cls);
		if (!model) throw new Error(`No model for class "${cls}"${fallback ? ` (${fallback})` : ""}.`);
		const sources = this.graph.sessionSources(node.id).slice(0, 5).reverse();
		const messages = sources.flatMap((s) => readTranscript(s.path, s.tool).map((l) => ({ role: l.role, content: l.text })));
		if (!messages.length) return node;
		const s = await summarizeNode(await this.modelRuntime(), model, node, messages as never, signal);
		return this.graph.updateNode(nodeId, { summaryL0: s.l0, summaryL1: s.l1, summaryAt: new Date().toISOString() });
	}

	dispose(): Promise<void> | void {
		this.views.stop();
		this.claude.dispose();
		const done = this.runtime?.disposeAll();
		return Promise.resolve(done).finally(() => this.graph.close());
	}
}
