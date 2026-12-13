import { StringEnum } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { NodeRow } from "../graph/types.ts";
import type { Hub } from "../hub.ts";
import { assertInScope, ok, ownerOf, scopeOf } from "../tools.ts";
import type { TaskService } from "./service.ts";
import { checkTaskSpec, isDraft, parseTaskBody, taskBody } from "./standard.ts";
import type { Task } from "./types.ts";

export function formatTask(t: Task, closedIds?: Set<string>): string {
	const open = closedIds ? t.blockedBy.filter((b) => !closedIds.has(b)) : t.blockedBy;
	const box = t.superseded ? "[~]" : t.status === "closed" ? "[x]" : t.status === "in_progress" ? "[/]" : "[ ]";
	const bits = [
		t.owner ? `@${t.owner}` : "",
		t.due ? `due ${t.due}` : "",
		t.estimateMinutes ? `~${t.estimateMinutes}m` : "",
		t.parent ? `parent ${t.parent}` : "",
		open.length && t.status !== "closed" ? `blocked by ${open.join(",")}` : "",
		t.superseded ? "superseded" : "",
		t.status !== "closed" && !t.superseded && isDraft(t.description) ? "draft" : "",
	].filter(Boolean);
	return `${box} ${t.id} ${t.title}${bits.length ? ` (${bits.join(", ")})` : ""}`;
}

/** Indented tree of tasks (children under parents). */
export function taskTree(tasks: Task[]): string[] {
	const ids = new Set(tasks.map((t) => t.id));
	const kids = new Map<string, Task[]>();
	const roots: Task[] = [];
	for (const t of tasks) {
		if (t.parent && ids.has(t.parent)) kids.set(t.parent, [...(kids.get(t.parent) ?? []), t]);
		else roots.push(t);
	}
	const out: string[] = [];
	const closed = new Set(tasks.filter((t) => t.status === "closed").map((t) => t.id));
	const walk = (t: Task, depth: number) => {
		out.push(`${"  ".repeat(depth)}${formatTask(t, closed)}`);
		for (const c of kids.get(t.id) ?? []) walk(c, depth + 1);
	};
	for (const r of roots) walk(r, 0);
	return out;
}

const nodeParam = Type.Optional(Type.String({ description: "Owner node slug. Required in the hub; defaults to the current node." }));

export function taskTools(hub: Hub, svc: () => Promise<TaskService>, owner: NodeRow | undefined): ToolDefinition[] {
	/** Loads a task and rejects it unless it belongs to the calling node's scope. */
	const taskInScope = async (id: string): Promise<Task> => {
		const t = await (await svc()).show(id);
		assertInScope(hub, owner, t.owner ?? "(no node)");
		return t;
	};
	const guidelines = [
		"Use task_add for concrete, checkable work items; nest with parent and order with blocked_by instead of writing plans as prose.",
		"Use task_link with type=blocks when one task must finish before another can start, also across nodes.",
		"When a task_* call is rejected by a rule, explain the rule to the user instead of retrying blindly.",
		"A task marked draft lacks a goal or done-when checks (the user wrote it in the Markdown view, or it predates the task standard). " +
			"When the user works on it or asks about it, propose the missing parts in their words and write them with task_update once they agree. " +
			"Never replace text the user wrote without asking.",
	];
	return [
		{
			name: "task_add",
			label: "Add task",
			description:
				"Create a task in the hub's task graph (Beads), in the pi-one task standard: an imperative title, a goal (the outcome), " +
				"done_when checks someone else can verify, and context a fresh session needs. Returns its id.",
			promptSnippet: "Create a task (goal, done_when checks, context; optionally nested, blocked, with deadline and estimate)",
			promptGuidelines: guidelines,
			parameters: Type.Object({
				title: Type.String({ description: "Imperative, the outcome in a few words (under 80 characters)" }),
				goal: Type.String({ description: "One or two sentences: the outcome and why it matters, not the activity" }),
				done_when: Type.Array(Type.String(), {
					description: "Checks someone else can verify: a command and its result, a test, a file, a behaviour the user sees. Not 'the agent says it is done'.",
				}),
				context: Type.Optional(Type.String({ description: "Constraints, decisions already made, pointers (files, nodes, sessions, tasks, URLs)" })),
				parent: Type.Optional(Type.String({ description: "Parent task id" })),
				blocked_by: Type.Optional(Type.Array(Type.String(), { description: "Ids of tasks that must be done first" })),
				due: Type.Optional(Type.String({ description: "Deadline YYYY-MM-DD, only for a real deadline" })),
				estimate_minutes: Type.Optional(Type.Number()),
				node: nodeParam,
			}),
			async execute(_id, params) {
				const p = params as {
					title: string; goal: string; done_when: string[]; context?: string; parent?: string; blocked_by?: string[]; due?: string; estimate_minutes?: number; node?: string;
				};
				const node = ownerOf(hub, owner, p.node);
				const spec = { goal: p.goal, doneWhen: p.done_when, context: p.context };
				checkTaskSpec(p.title, spec);
				const t = await (await svc()).add({
					owner: node.slug, title: p.title.trim(), description: taskBody(spec), parent: p.parent, blockedBy: p.blocked_by, due: p.due, estimateMinutes: p.estimate_minutes,
				});
				return ok(`Created ${formatTask(t)}`, { task: t });
			},
		},
		{
			name: "task_update",
			label: "Update task",
			description:
				"Change a task's title, deadline, or its text in the task standard (goal, done_when, context). Text fields given replace those parts; " +
				"a draft needs goal and done_when together. The user sees and edits the same text in the Markdown view.",
			promptSnippet: "Update a task: title, deadline, goal, done_when checks, context (completes drafts)",
			parameters: Type.Object({
				id: Type.String(),
				title: Type.Optional(Type.String()),
				goal: Type.Optional(Type.String()),
				done_when: Type.Optional(Type.Array(Type.String())),
				context: Type.Optional(Type.String({ description: "Replaces the context; empty string removes it" })),
				due: Type.Optional(Type.String({ description: "Deadline YYYY-MM-DD; empty string removes it" })),
			}),
			async execute(_id, params) {
				const p = params as { id: string; title?: string; goal?: string; done_when?: string[]; context?: string; due?: string };
				const t = await taskInScope(p.id);
				let description: string | undefined;
				if (p.goal !== undefined || p.done_when !== undefined || p.context !== undefined) {
					const old = parseTaskBody(t.description);
					const spec = { goal: p.goal ?? old?.goal ?? "", doneWhen: p.done_when ?? old?.doneWhen ?? [], context: p.context ?? old?.context };
					checkTaskSpec(p.title ?? t.title, spec);
					description = taskBody(spec);
				} else if (p.title !== undefined) checkTaskSpec(p.title, { goal: "-", doneWhen: ["-"] });
				const u = await (await svc()).update(p.id, {
					title: p.title?.trim(), description, due: p.due === undefined ? undefined : p.due.trim() || null,
				});
				return ok(`Updated ${formatTask(u)}`, { task: u });
			},
		},
		{
			name: "task_link",
			label: "Link tasks",
			description: "Link two tasks. parent: `from` becomes parent of `to`. blocks: `from` must be done before `to`. relates: informational.",
			promptSnippet: "Link tasks (parent, blocks, relates)",
			parameters: Type.Object({ from: Type.String(), to: Type.String(), type: StringEnum(["parent", "blocks", "relates"] as const) }),
			async execute(_id, params) {
				const p = params as { from: string; to: string; type: "parent" | "blocks" | "relates" };
				// The task that gains the link must be ours; `from` may be any known task (cross-node blockers).
				await taskInScope(p.to);
				await (await svc()).link(p.from, p.to, p.type);
				return ok(`Linked ${p.from} -${p.type}-> ${p.to}.`);
			},
		},
		{
			name: "task_ready",
			label: "Ready tasks",
			description: "List tasks that are ready: open and without open blockers.",
			promptSnippet: "List ready tasks (open, no open blockers)",
			parameters: Type.Object({
				node: nodeParam,
				all_nodes: Type.Optional(Type.Boolean({ description: "Ready tasks of all nodes" })),
			}),
			async execute(_id, params) {
				const p = params as { node?: string; all_nodes?: boolean };
				const slug = p.all_nodes ? undefined : (p.node ?? owner?.slug);
				assertInScope(hub, owner, slug);
				const scope = scopeOf(hub, owner);
				const tasks = (await (await svc()).ready(slug)).filter((t) => !scope || (t.owner && scope.has(t.owner)));
				return ok(tasks.length ? tasks.map((t) => formatTask(t)).join("\n") : "No ready tasks.", { tasks });
			},
		},
		{
			name: "task_done",
			label: "Complete task",
			description: "Mark a task as done. Rejected while it has open children or open blockers.",
			promptSnippet: "Mark a task as done",
			parameters: Type.Object({ id: Type.String(), reason: Type.Optional(Type.String()) }),
			async execute(_id, params) {
				const p = params as { id: string; reason?: string };
				await taskInScope(p.id);
				const t = await (await svc()).done(p.id, p.reason);
				return ok(`Done: ${formatTask(t)}`, { task: t });
			},
		},
		{
			name: "task_list",
			label: "List tasks",
			description: "List tasks of a node as a tree (open tasks; all=true includes closed and superseded).",
			promptSnippet: "List a node's tasks as a tree",
			parameters: Type.Object({ node: nodeParam, all: Type.Optional(Type.Boolean()) }),
			async execute(_id, params) {
				const p = params as { node?: string; all?: boolean };
				const slug = p.node ?? owner?.slug;
				assertInScope(hub, owner, slug);
				const tasks = await (await svc()).list({ owner: slug, all: p.all });
				return ok(tasks.length ? taskTree(tasks).join("\n") : "No tasks.", { tasks });
			},
		},
		{
			name: "task_show",
			label: "Show task",
			description: "Show one task with description, links, status and metadata.",
			parameters: Type.Object({ id: Type.String() }),
			async execute(_id, params) {
				const t = await taskInScope((params as { id: string }).id);
				const lines = [formatTask(t), t.description, t.related.length ? `related: ${t.related.join(", ")}` : "", t.closeReason ? `closed: ${t.closeReason}` : "",
					Object.keys(t.metadata).length ? `metadata: ${JSON.stringify(t.metadata)}` : ""].filter(Boolean);
				return ok(lines.join("\n"), { task: t });
			},
		},
	];
}
