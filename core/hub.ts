import { EventEmitter } from "node:events";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import type { ModelRuntime, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { GraphStore } from "./graph/store.ts";
import type { ItemRow, ModelClass, NewNode, NodeRow } from "./graph/types.ts";
import { hubDir, hubPaths } from "./paths.ts";
import { loadKinds, type KindTemplate } from "./runtime/kinds.ts";
import { resolveModelClass } from "./runtime/models.ts";
import { NodeRuntime } from "./runtime/runtime.ts";
import { summarizeNode } from "./runtime/summaries.ts";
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
	tasks_changed: [{ node?: string }];
	item_changed: [{ node: NodeRow; item: ItemRow }];
	notice: [{ level: "info" | "warning" | "error"; text: string }];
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

	dispose(): Promise<void> | void {
		const done = this.runtime?.disposeAll();
		return Promise.resolve(done).finally(() => this.graph.close());
	}
}
