import { EventEmitter } from "node:events";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import type { ModelRuntime, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { GraphStore } from "./graph/store.ts";
import type { ItemRow, ModelClass, NewNode, NodeRow, VaultKind, VaultRow } from "./graph/types.ts";
import type { Task, TaskOrigin } from "./tasks/types.ts";
import { hubDir, hubPaths } from "./paths.ts";
import { loadKinds, type KindTemplate } from "./runtime/kinds.ts";
import { resolveModelClass } from "./runtime/models.ts";
import { NodeRuntime } from "./runtime/runtime.ts";
import { summarizeNode } from "./runtime/summaries.ts";
import { notesTools } from "./notes/tools.ts";
import { vaultTitle } from "./notes/vaults.ts";
import { RuleEngine, type RulesRunResult } from "./rules/engine.ts";
import { BD_VERSION, BdClient, BdMissingError } from "./tasks/bd.ts";
import { TaskService } from "./tasks/service.ts";
import { TaskViews } from "./tasks/views.ts";
import { taskTools } from "./tasks/tools.ts";
import { phase2Stubs, rememberTool } from "./tools.ts";

export interface ReadyTaskInfo {
	id: string;
	title: string;
	owner?: string;
	due?: string;
}

/** Events emitted by the hub core. UIs and the future daemon subscribe to them. */
export interface HubEvents {
	/** A task became ready because another task changed. Phase 2 forwards this to the owner node. */
	task_unblocked: [{ task: ReadyTaskInfo; byTask: string; byNode?: string }];
	tasks_changed: [{ node?: string; origin: TaskOrigin }];
	task_done: [{ task: Task; origin: TaskOrigin }];
	item_changed: [{ node: NodeRow; item: ItemRow }];
	notice: [{ level: "info" | "warning" | "error"; text: string }];
	rules_ran: [{ result: RulesRunResult; trigger: string }];
}

export interface HubOptions {
	/** Creates the ModelRuntime shared by node sessions and summaries. */
	modelRuntime: () => Promise<ModelRuntime>;
	/** The model currently selected in pi (fallback for unconfigured model classes). */
	fallbackModel: () => Model<any> | undefined;
	/** True for extension paths that must not load in node sessions. */
	isHubExtension: (path: string) => boolean;
	/** Whether this process hosts node sessions (hub mode) or only serves tools (node mode). */
	withRuntime: boolean;
	graphPath?: string;
	/** Rule pack search path (default: ~/.pi/hub/rules, then the bundled packs). */
	rulePackDirs?: string[];
	/** Overrides for the Beads client (tests). */
	bd?: { beadsDir?: string; bin?: string; env?: Record<string, string> };
	agentDir?: string;
	sessionDir?: string;
	kinds?: Map<string, KindTemplate>;
}

/** Bundles all core services. Created by the pi extension now and by hubd later. */
export class Hub {
	readonly graph: GraphStore;
	readonly events = new EventEmitter<HubEvents>();
	readonly kinds: Map<string, KindTemplate>;
	readonly runtime: NodeRuntime | undefined;
	readonly rules: RuleEngine;
	/** Markdown task lists; started by the hub extension in hub mode only. */
	readonly views: TaskViews;
	private modelRuntimePromise: Promise<ModelRuntime> | undefined;
	/** Extra shared-tool providers (tasks, notes) registered by later modules. */
	private readonly toolProviders: ((owner: NodeRow | undefined) => ToolDefinition[])[] = [];
	/** Supplies ready tasks for the hub map and widget; replaced by the tasks module. */
	readyTasks: () => Promise<{ tasks: ReadyTaskInfo[]; note?: string }> = async () => ({ tasks: [], note: "(task tracking not set up)" });
	private readonly itemListeners: ((node: NodeRow, item: ItemRow) => Promise<void> | void)[] = [];

	constructor(readonly opts: HubOptions) {
		mkdirSync(hubDir(), { recursive: true });
		this.graph = new GraphStore(opts.graphPath ?? hubPaths.graph());
		this.kinds = opts.kinds ?? loadKinds();
		this.addToolProvider((owner) => taskTools(this, () => this.tasks(), owner));
		this.addToolProvider(() => notesTools(this));
		this.rules = new RuleEngine(this.graph, () => this.tasks(), opts.rulePackDirs);
		this.views = new TaskViews(this.graph, () => this.tasks());
		// Rule triggers: completed tasks and property changes re-derive tasks of nodes with rule packs.
		this.events.on("task_done", ({ task, origin }) => {
			if (origin === "rules" || !task.owner) return;
			const n = this.graph.getBySlug(task.owner);
			if (n && this.rules.hasRules(n)) void this.runRules(n.slug, `task_done ${task.id}`);
		});
		this.onItem((node, item) => {
			if (item.kind !== "property") return;
			for (const n of [node, ...this.graph.descendants(node.id)]) {
				if (n.status !== "archived" && this.rules.hasRules(n)) void this.runRules(n.slug, `property ${item.key}`);
			}
		});
		this.readyTasks = async () => {
			try {
				const ready = await (await this.tasks()).ready();
				return { tasks: ready.map((t) => ({ id: t.id, title: t.title, owner: t.owner, due: t.due })) };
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
				sharedTools: (node) => this.sharedTools(node),
				nodeContext: (node) => this.nodeContext(node),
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
		const node = this.graph.createNode({ ...input, modelClass: input.modelClass ?? kind.modelClass });
		if (!node.cwd) {
			const ws = join(hubDir(), "nodes", node.slug);
			mkdirSync(ws, { recursive: true });
			return this.graph.updateNode(node.id, { cwd: ws });
		}
		return node;
	}

	/** Registers a vault as its own notes node (cwd = vault). */
	registerVault(path: string, kind: VaultKind, parentId?: string): { node: NodeRow; vault: VaultRow } {
		if (this.graph.listVaults().some((v) => v.path === resolve(path))) throw new Error(`${resolve(path)} is already registered.`);
		const node = this.createNode({ kind: "notes", title: vaultTitle(path), cwd: path, parentId });
		const vault = this.graph.addVault(node.id, path, kind);
		return { node, vault };
	}

	nodeContext(node: NodeRow): string {
		const path = this.graph.path(node.id).map((n) => n.slug).join(" / ");
		const parent = node.parent_id ? this.graph.getNode(node.parent_id) : undefined;
		const lines = [
			`You are the node "${node.title}" (slug ${node.slug}, kind ${node.kind}) in a hub of sessions. Path: ${path}.`,
			"The user reaches you through the hub. Answer as this node; stay within its scope.",
		];
		if (parent?.summary_l1) lines.push(`Parent node "${parent.title}" summary: ${parent.summary_l1}`);
		return lines.join("\n");
	}

	async resolveModel(cls: ModelClass) {
		const mr = await this.modelRuntime();
		return resolveModelClass(cls, mr, this.opts.fallbackModel());
	}

	/** Regenerates L0 and L1 of a node with the `cheap` model class. */
	async summarize(nodeId: string, signal?: AbortSignal): Promise<NodeRow> {
		if (!this.runtime) throw new Error("Summaries need the hub runtime.");
		const node = this.graph.requireNode(nodeId);
		const session = await this.runtime.openNode(nodeId);
		const { model, fallback } = await this.resolveModel("cheap");
		if (!model) throw new Error(`No model for class "cheap"${fallback ? ` (${fallback})` : ""}.`);
		const mr = await this.modelRuntime();
		const s = await summarizeNode(mr, model, node, session.messages, signal);
		return this.graph.updateNode(nodeId, { summaryL0: s.l0, summaryL1: s.l1 });
	}

	private rulesQueue: Promise<unknown> = Promise.resolve();

	/** Runs the rule engine for a node (serialized) and reports the result as an event. */
	runRules(slug: string, trigger: string): Promise<RulesRunResult> {
		const run = async () => {
			const result = await this.rules.run(slug);
			this.events.emit("rules_ran", { result, trigger });
			return result;
		};
		const p = this.rulesQueue.then(run, run);
		this.rulesQueue = p.catch(() => undefined);
		return p;
	}

	dispose(): Promise<void> | void {
		this.views.stop();
		const done = this.runtime?.disposeAll();
		return Promise.resolve(done).finally(() => this.graph.close());
	}
}
