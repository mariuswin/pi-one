export type NodeStatus = "active" | "dormant" | "archived";
export type ModelClass = "strong" | "medium" | "cheap";
export type EdgeType = "depends_on" | "shares" | "references";
export type ItemKind = "fact" | "decision" | "todo" | "preference" | "property";
export type Visibility = "private" | "parent" | "global";
export type VaultKind = "obsidian" | "plain" | "other";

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
}

export type GrantMode = "ro" | "rw";

export interface PathGrantRow {
	node_id: string;
	path: string;
	mode: GrantMode;
}

export interface SessionSourceRow {
	path: string;
	tool: "pi" | "claude";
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

export interface VaultRow {
	id: string;
	node_id: string;
	path: string;
	kind: VaultKind;
	is_default: number;
	detected_at: string;
	structured_at: string | null;
}
