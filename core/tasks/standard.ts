/**
 * The pi-one task standard. Every task the hub or a node creates has the same shape, so any
 * session (or the user, months later) can pick it up without the conversation it came from:
 *
 *   title      imperative, the outcome in a few words ("Run delegated jobs as pi sessions")
 *   Goal       one or two sentences: the outcome and why it matters, not the activity
 *   Done when  checks someone else can verify: a command and its result, a test, a file, a
 *              behaviour the user sees. Not "the agent says it is done".
 *   Context    optional: constraints, decisions already made, pointers (files, nodes, sessions,
 *              tasks, URLs) — everything a fresh session needs and cannot guess
 *
 * Machine and human write the same thing: the hub with task_add / task_update, you in the
 * Markdown view (~/.pi/hub/views/<slug>.md), where these parts stand indented under the task
 * line. The checks are plain bullets ("- …"), because a checkbox line there is a task.
 * A task whose text lacks a goal or checks (yours, or one from before the standard) is a
 * draft: accepted as written, and the hub offers to complete it with you.
 *
 * Structure lives in Beads, not in the text: the owner node (label node:<slug>) is where the
 * work happens, a parent groups tasks (it is done only when its children are), blocked_by
 * orders them, a due date only for a real deadline.
 */
import { TaskRuleError } from "./service.ts";

export interface TaskSpec {
	goal: string;
	doneWhen: string[];
	context?: string;
}

const MAX_TITLE = 80;

/** Throws a TaskRuleError when the title or the spec breaks the standard. */
export function checkTaskSpec(title: string, spec: TaskSpec): void {
	const t = title.trim();
	if (!t) throw new TaskRuleError("title-required", "A task needs a title.");
	if (t.length > MAX_TITLE) throw new TaskRuleError("task-standard", `The title is ${t.length} characters; keep it under ${MAX_TITLE} and put details into goal or context.`);
	if (!spec.goal.trim()) throw new TaskRuleError("task-standard", "A task needs a goal: the outcome in one or two sentences.");
	const done = spec.doneWhen.map((d) => d.trim()).filter(Boolean);
	if (!done.length) throw new TaskRuleError("task-standard", "A task needs at least one done_when check that someone else can verify (a command and its result, a test, a visible behaviour).");
}

/** The description text of a task in the standard format (Markdown). */
export function taskBody(spec: TaskSpec): string {
	const lines = [`Goal: ${spec.goal.trim()}`, "", "Done when:", ...spec.doneWhen.map((d) => d.trim()).filter(Boolean).map((d) => `- ${d}`)];
	if (spec.context?.trim()) lines.push("", "Context:", spec.context.trim());
	return lines.join("\n");
}

/** Reads a description back; undefined for tasks written before the standard (free text). */
export function parseTaskBody(text: string | undefined): TaskSpec | undefined {
	if (!text) return undefined;
	// Lenient: blank lines between the parts are optional, checks may carry an old "[ ]" box.
	const m = /^Goal:[ \t]*([\s\S]*?)\n\s*Done when:[ \t]*\n((?:[ \t]*[-*+] .*(?:\n|$))+)(?:\s*Context:[ \t]*\n?([\s\S]*))?$/.exec(text.trim());
	if (!m) return undefined;
	const doneWhen = m[2]!.trim().split("\n").map((l) => l.trim().replace(/^[-*+] (?:\[.\] )?/, "").trim()).filter(Boolean);
	if (!m[1]!.trim() || !doneWhen.length) return undefined;
	return { goal: m[1]!.trim(), doneWhen, context: m[3]?.trim() || undefined };
}

/** A task without a goal or done-when checks: written by hand, or from before the standard. */
export const isDraft = (description: string | undefined): boolean => !parseTaskBody(description);
