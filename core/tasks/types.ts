export type TaskStatus = "open" | "in_progress" | "blocked" | "deferred" | "closed" | "pinned" | "hooked";
export type LinkType = "parent" | "blocks" | "relates";
export type TaskOrigin = "agent" | "user" | "markdown" | "rules";

/** Raw issue as returned by `bd list --json` / `bd show --json` (fields we use). */
export interface BdIssue {
	id: string;
	title: string;
	description?: string;
	status: TaskStatus;
	priority?: number;
	labels?: string[] | null;
	due_at?: string | null;
	estimated_minutes?: number | null;
	parent?: string | null;
	close_reason?: string | null;
	closed_at?: string | null;
	updated_at?: string;
	metadata?: Record<string, unknown> | null;
	dependencies?: { issue_id: string; depends_on_id: string; type: string }[] | null;
}

export interface Task {
	id: string;
	title: string;
	description: string;
	status: TaskStatus;
	/** Owner node slug from the `node:<slug>` label. */
	owner?: string;
	/** Local date YYYY-MM-DD. */
	due?: string;
	estimateMinutes?: number;
	parent?: string;
	/** Ids of tasks that block this one (blocks edges: this depends on them). */
	blockedBy: string[];
	related: string[];
	labels: string[];
	closeReason?: string;
	closedAt?: string;
	updatedAt?: string;
	metadata: Record<string, unknown>;
	superseded: boolean;
}

export interface NewTask {
	owner: string;
	title: string;
	description?: string;
	parent?: string;
	blockedBy?: string[];
	due?: string;
	estimateMinutes?: number;
	priority?: number;
	labels?: string[];
	metadata?: Record<string, unknown>;
}
