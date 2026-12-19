export type NodeStatus = "active" | "dormant" | "archived";
export type ModelClass = "strong" | "medium" | "cheap";
export type EdgeType = "depends_on" | "shares" | "references";
export type ItemKind = "fact" | "decision" | "todo" | "preference" | "property";
export type Visibility = "private" | "parent" | "global";

/** Built-in node kinds. Additional kinds can be added as kinds/<kind>.md templates. */
export const BUILTIN_KINDS = ["coding", "tasks", "notes", "area", "general"] as const;

export interface NodeRow {
	id: string;
	kind: string;
	parent_id: string | null;
	title: string;
	slug: string;
	cwd: string | null;
	session_file: string | null;
	model_class: ModelClass;
	status: NodeStatus;
	summary_l0: string | null;
	summary_l1: string | null;
	summary_l2: string | null;
	tokens: number;
	last_active: string | null;
	created_at: string;
	/** 1 = private: runs only on the `private` model class (default: the hub's model). Inherited by descendants. */
	private: number;
	/** When summary_l0/l1 were last written; older than last_active means the summary is stale. */
	summary_at: string | null;
	/** Context handed to the node's next fresh session (after a compaction, a merge or a split). */
	brief: string | null;
	/** Set when the node was merged into another node (it is archived then). */
	merged_into: string | null;
}

export type LifecycleAction = "dormant" | "archive" | "restore" | "merge" | "split" | "compact" | RepairAction;
/** Deliberate repairs through bin/pi-one-admin.ts (never automatic). */
export type RepairAction = "reparent" | "privacy" | "move_cwd" | "reassign" | "stale" | "rename";

/** A note for a node: delivered into its session at its next turn (core/notes.ts). */
export interface NodeNoteRow {
	id: string;
	/** null: a note for the hub session itself. */
	node_id: string | null;
	/** Who wrote it: "hub", "user", or a node slug. */
	sender: string;
	text: string;
	created_at: string;
	delivered_at: string | null;
}

export interface LifecycleEventRow {
	id: string;
	at: string;
	action: LifecycleAction;
	node_id: string;
	other_id: string | null;
	reason: string;
	/** JSON with what is needed to undo the action. */
	undo: string;
	/** 1 = done by the automatic session management, 0 = by a command. */
	auto: number;
	undone_at: string | null;
}

export interface NewNode {
	kind: string;
	title: string;
	slug?: string;
	parentId?: string | null;
	cwd?: string | null;
	sessionFile?: string | null;
	modelClass?: ModelClass;
	private?: boolean;
}

export interface NodeUpdate {
	title?: string;
	kind?: string;
	cwd?: string | null;
	sessionFile?: string | null;
	modelClass?: ModelClass;
	status?: NodeStatus;
	summaryL0?: string | null;
	summaryL1?: string | null;
	summaryL2?: string | null;
	tokens?: number;
	lastActive?: string;
	private?: boolean;
	summaryAt?: string | null;
	brief?: string | null;
	mergedInto?: string | null;
}

export type GrantMode = "ro" | "rw";

export interface PathGrantRow {
	node_id: string;
	path: string;
	mode: GrantMode;
}

export interface SessionSourceRow {
	path: string;
	/** "pi", "claude", or the id of a configured harness. */
	tool: string;
	session_id: string | null;
	node_id: string;
	cwd: string;
	title: string | null;
	first_prompt: string | null;
	started_at: string | null;
	updated_at: string | null;
	messages: number;
	adopted: number;
	imported_at: string;
	/** When the session was merged into the node's one session (lifecycle mergeSessions); null = open. */
	folded_at?: string | null;
}

export interface EdgeRow {
	from_id: string;
	to_id: string;
	type: EdgeType;
	contract_id: string | null;
}

export interface ItemRow {
	id: string;
	node_id: string;
	kind: ItemKind;
	key: string | null;
	value: string | null;
	text: string;
	visibility: Visibility;
	superseded_by: string | null;
	created_at: string;
}

export interface NewItem {
	nodeId: string;
	kind: ItemKind;
	text?: string;
	key?: string | null;
	value?: string | null;
	visibility?: Visibility;
}

