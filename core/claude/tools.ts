import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Hub } from "../hub.ts";
import { ok, ToolRuleError } from "../tools.ts";
import type { ClaudePermissionMode } from "./code.ts";
import type { JobInfo } from "../harness/jobs.ts";
import { describeWorktree, listWorktrees, removeWorktree, type Worktree } from "../harness/worktree.ts";

/** Hub tool: delegate work in a node's folder to Claude Code. Returns at once; the result comes later as a message. */
export function claudeCodeTool(hub: Hub): ToolDefinition {
	return {
		name: "claude_code",
		label: "Claude Code",
		description:
			"Delegate a task to Claude Code, running headless in the folder of a node (sandboxed like the node). " +
			"Non-blocking: it returns at once with the job id and whether the job runs now or waits in a queue. " +
			"The final answer arrives later as a message \"[Claude Code result · <job> …]\" in this conversation. " +
			"By default the job continues the node's Claude Code session; if that session is busy, the job queues behind it (serial, context kept). " +
			"session \"new\" starts a fresh session that works right away, in parallel. " +
			"Not allowed for private nodes (Claude Code is an external model). Read the delegate-to-claude-code skill before writing the prompt.",
		promptSnippet: "Delegate coding work in a node's folder to Claude Code (runs in the background)",
		promptGuidelines: [
			"Use claude_code for substantial coding work in a project (implementing, debugging, refactoring, reviewing), with a self-contained brief.",
			"claude_code returns immediately: tell the user the job id and whether it runs or is queued, then stay available. Do not wait or poll; the result arrives as a message.",
			"Several delegations are fine: related follow-ups queue onto the same session; independent work can use session \"new\" to run in parallel.",
			"Parallel jobs that edit the same project should use worktree: true, so each works on its own branch; the result names the branch and how to merge it. Continue a worktree session with its session id.",
			"Never put content from private nodes or private folders into a claude_code prompt.",
		],
		parameters: Type.Object({
			node: Type.String({ description: "Slug of the node whose folder Claude Code works in" }),
			prompt: Type.String({ description: "The complete brief for Claude Code" }),
			session: Type.Optional(
				Type.String({
					description:
						'"continue" (default): the node\'s current Claude Code session, queued behind its running job if any; "new": a fresh session that starts now; or a session id (first 8 characters suffice) to continue that session',
				}),
			),
			new_session: Type.Optional(Type.Boolean({ description: 'Same as session "new"' })),
			model: Type.Optional(Type.String({ description: "Claude Code model alias or id, e.g. opus, sonnet, haiku (default: Claude Code's setting)" })),
			permission_mode: Type.Optional(
				StringEnum(["auto", "acceptEdits", "plan"] as const, { description: "auto (default): Claude Code decides with its safety checks; plan: read-only planning" }),
			),
			worktree: Type.Optional(
				Type.Boolean({
					description:
						"Work in a new git worktree of the node's repository (own checkout and branch, new session), so it can run in parallel with other jobs on the same node without touching their files or the node's folder. The result names the branch to merge.",
				}),
			),
		}),
		async execute(_id, params) {
			const p = params as { node: string; prompt: string; session?: string; new_session?: boolean; model?: string; permission_mode?: ClaudePermissionMode; worktree?: boolean };
			const node = hub.graph.requireSlug(p.node);
			const { job, ahead, waitingForSlot } = hub.claude.dispatch({
				node,
				prompt: p.prompt,
				session: p.new_session ? "new" : p.session,
				model: p.model,
				permissionMode: p.permission_mode,
				origin: "hub",
				worktree: p.worktree,
			});
			return ok(ackText(hub.claude.info(job), ahead.map((j) => hub.claude.info(j)), waitingForSlot, hub.claude.maxParallel), { job: hub.claude.info(job) });
		},
	};
}

/** What the hub model reads after a dispatch. */
export function ackText(job: JobInfo, ahead: JobInfo[], waitingForSlot: boolean, limit: number): string {
	const label = job.harnessLabel ?? "Claude Code";
	const session = job.sessionId ? `session ${job.sessionId.slice(0, 8)}` : "a new session";
	let state: string;
	if (job.state === "running") state = job.resumes && job.sessionId ? `running now, continuing ${session}` : "running now in a new session";
	else if (ahead.length) {
		const list = ahead.map((a) => `${a.id} ${a.state}`).join(", ");
		state = `queued onto ${job.node}'s ${label} ${job.sessionId ? session : "session"} behind ${ahead.length} job${ahead.length === 1 ? "" : "s"} (${list}); it starts when ${ahead.length === 1 ? "that one finishes" : "they finish"} and keeps their context`;
	} else if (waitingForSlot) state = `waiting: ${limit} ${job.harness === "claude" || !job.harness ? "Claude Code" : "delegated"} jobs already run in parallel; it starts when one finishes`;
	else state = job.state;
	const wt = job.worktree ? ` It works in worktree ${job.worktree.path} on branch ${job.worktree.branch} (from the committed HEAD; uncommitted changes of the node's folder are not in it).` : "";
	return (
		`Dispatched ${job.id} to ${label} in ${job.node}: ${state}.${wt} ` +
		`Its answer arrives later as a message "[${label} result · ${job.id} …]". Do not wait for it: tell the user briefly and continue.`
	);
}

/**
 * Hub tool: delegate to any configured harness (docs/harnesses.md), like claude_code does for
 * Claude Code. Only offered when harnesses besides Claude Code are configured.
 */
export function delegateTool(hub: Hub): ToolDefinition {
	const list = hub.claude.harnesses.list;
	return {
		name: "delegate",
		label: "Delegate",
		description:
			"Delegate a task in a node's folder to a coding agent (harness), running headless and sandboxed like the node. " +
			`Harnesses: ${list.map((h) => `${h.id} (${h.label}${h.external ? "" : ", local"}${h.canResume ? "" : ", no session resume"})`).join(", ")}. ` +
			"Non-blocking like claude_code: returns the job id at once; the answer arrives later as a message \"[<harness> result · <job> …]\". " +
			"Sessions, queueing and the private-node rule work as for claude_code (a local harness may work on private nodes).",
		promptSnippet: "Delegate coding work in a node's folder to a configured coding agent (runs in the background)",
		promptGuidelines: ["Use delegate when the user asks for a specific coding agent other than Claude Code; claude_code stays the default for Claude Code."],
		parameters: Type.Object({
			harness: StringEnum(list.map((h) => h.id) as [string, ...string[]], { description: "Which coding agent" }),
			node: Type.String({ description: "Slug of the node whose folder the agent works in" }),
			prompt: Type.String({ description: "The complete brief" }),
			session: Type.Optional(Type.String({ description: '"continue" (default), "new", or a session id (first 8 characters suffice)' })),
			model: Type.Optional(Type.String({ description: "Model for the agent (default: its own setting)" })),
			worktree: Type.Optional(
				Type.Boolean({
					description:
						"Work in a new git worktree of the node's repository (own checkout and branch, new session), so it can run in parallel with other jobs on the same node without touching their files or the node's folder. The result names the branch to merge.",
				}),
			),
		}),
		async execute(_id, params) {
			const p = params as { harness: string; node: string; prompt: string; session?: string; model?: string; worktree?: boolean };
			const node = hub.graph.requireSlug(p.node);
			const { job, ahead, waitingForSlot } = hub.claude.dispatch({ harness: p.harness, node, prompt: p.prompt, session: p.session, model: p.model, origin: "hub", worktree: p.worktree });
			return ok(ackText(hub.claude.info(job), ahead.map((j) => hub.claude.info(j)), waitingForSlot, hub.claude.maxParallel), { job: hub.claude.info(job) });
		},
	};
}

/** Hub tool: list delegated jobs (every harness), or abort one. */
export function claudeJobsTool(hub: Hub): ToolDefinition {
	return {
		name: "claude_jobs",
		label: "Delegated jobs",
		description:
			"List the delegated jobs of Claude Code and the other harnesses (running, queued, recently finished), or abort a queued or running one with `abort` (a job id, or \"all\"). " +
			"`worktrees: true` lists the git worktrees of jobs (also of earlier runs) with their branch and changes; `remove_worktree` (its name, branch or job id) removes one after its branch was merged or is no longer wanted.",
		promptSnippet: "List or abort delegated jobs (Claude Code and other harnesses)",
		parameters: Type.Object({
			abort: Type.Optional(Type.String({ description: 'Job id to abort, e.g. cc-3, or "all"' })),
			worktrees: Type.Optional(Type.Boolean({ description: "List the worktrees of delegated jobs" })),
			node: Type.Optional(Type.String({ description: "With worktrees: only this node's" })),
			remove_worktree: Type.Optional(Type.String({ description: "Worktree to remove: its name, branch or job id. Its branch stays when it has commits." })),
			force: Type.Optional(Type.Boolean({ description: "With remove_worktree: also drop uncommitted changes" })),
		}),
		async execute(_id, params) {
			const { abort, worktrees, node, remove_worktree, force } = params as { abort?: string; worktrees?: boolean; node?: string; remove_worktree?: string; force?: boolean };
			if (remove_worktree) {
				const all = listWorktrees();
				const hits = all.filter((w) => w.name === remove_worktree || w.branch === remove_worktree || w.job === remove_worktree);
				if (!hits.length) throw new ToolRuleError("no-such-worktree", `No worktree "${remove_worktree}". Worktrees: ${all.map((w) => w.name).join(", ") || "(none)"}.`);
				if (hits.length > 1) throw new ToolRuleError("ambiguous-worktree", `"${remove_worktree}" matches ${hits.map((w) => w.name).join(", ")}; use the name.`);
				const wt = hits[0]!;
				const busy = hub.claude.active().find((j) => j.worktree?.path === wt.path);
				if (busy) throw new ToolRuleError("worktree-busy", `Job ${busy.id} works in worktree ${wt.name}; wait for it or abort it first.`);
				return ok(removeWorktree(wt, force));
			}
			if (worktrees) {
				const list = listWorktrees(node ? hub.graph.requireSlug(node).slug : undefined);
				if (!list.length) return ok("No worktrees.");
				const line = (w: Worktree) => `${w.name} · ${w.node} · ${describeWorktree(w)}`;
				return ok(list.map(line).join("\n"), { worktrees: list });
			}
			if (abort) {
				const n = abort === "all" ? hub.claude.abortAll("hub") : hub.claude.abort(abort, "hub") ? 1 : 0;
				if (!n) throw new ToolRuleError("no-such-job", `No queued or running job "${abort}".`);
				return ok(abort === "all" ? `Aborted ${n} job${n === 1 ? "" : "s"}.` : `Aborted ${abort}.`);
			}
			const jobs = hub.claude.snapshot();
			if (!jobs.length) return ok("No delegated jobs.");
			const line = (j: JobInfo) =>
				`${j.id} · ${j.harness === "claude" ? "" : `${j.harnessLabel} · `}${j.node} · ${j.state}${j.state === "queued" && j.after.length ? ` after ${j.after.at(-1)}` : ""} · session ${j.sessionId?.slice(0, 8) ?? "new"}${j.worktree ? ` · worktree ${j.worktree.branch}` : ""} · ${j.brief.slice(0, 80)}`;
			return ok(jobs.map(line).join("\n"), { jobs });
		},
	};
}

/** Hub tool: create a node (non-destructive; private by default inside private folders). */
export function nodeCreateTool(hub: Hub): ToolDefinition {
	return {
		name: "node_create",
		label: "Create node",
		description:
			"Create a node: a separate pi session with its own context, for a project folder, an area or a topic. " +
			"Use it when the user starts work that does not fit an existing node. Returns the slug.",
		promptSnippet: "Create a node (project, area, topic)",
		parameters: Type.Object({
			title: Type.String(),
			kind: Type.Optional(Type.String({ description: `One of: ${[...hub.kinds.keys()].join(", ")} (default: coding with a git folder, else general)` })),
			cwd: Type.Optional(Type.String({ description: "Folder the node works in (~ allowed). Without it the node gets its own workspace." })),
			parent: Type.Optional(Type.String({ description: "Slug of the parent node" })),
			private: Type.Optional(Type.Boolean({ description: "Run only on the private model. Default: from the folder (policy)." })),
		}),
		async execute(_id, params) {
			const p = params as { title: string; kind?: string; cwd?: string; parent?: string; private?: boolean };
			const cwd = p.cwd?.replace(/^~(?=$|\/)/, homedir());
			if (cwd && !existsSync(cwd)) throw new ToolRuleError("folder-missing", `Folder ${cwd} does not exist.`);
			const existing = cwd ? hub.graph.nodeByCwd(cwd) : undefined;
			if (existing) return ok(`A node for ${cwd} exists already: ${existing.slug}.`, { slug: existing.slug });
			// An archived node of the folder comes back instead of a duplicate.
			const archived = cwd ? hub.graph.listNodes({ status: "archived" }).find((n) => n.cwd === resolve(cwd) && !n.merged_into) : undefined;
			if (archived) return ok(`${hub.lifecycle.restore(archived)} It is the node for ${cwd}.`, { slug: archived.slug });
			const kind = p.kind ?? (cwd && existsSync(join(cwd, ".git")) ? "coding" : "general");
			const parent = p.parent ? hub.graph.requireSlug(p.parent) : undefined;
			const n = hub.createNode({ kind, title: p.title, cwd: cwd ?? null, parentId: parent?.id, private: p.private });
			return ok(`Created node ${n.slug} (${n.kind}${hub.graph.isPrivate(n.id) ? ", private" : ""}${n.cwd ? ` in ${n.cwd}` : ""}).`, { slug: n.slug });
		},
	};
}
