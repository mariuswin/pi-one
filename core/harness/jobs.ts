/**
 * Harness jobs: delegations to a coding agent (Claude Code, or a configured harness; see
 * docs/harnesses.md) that run in the background, so the hub answers at once and stays free for the
 * next prompt.
 *
 * - A job runs its harness in a node's folder. Jobs live in lanes; a lane is one session of one
 *   harness in one node. Jobs of a lane run one after another, each continuing the
 *   session the previous one left (serial, context kept). Different lanes run in parallel, up to
 *   `maxParallel` processes at once.
 * - Default lane of a node: the lane it was dispatched to most recently while that lane is still
 *   busy, else a new lane on the node's latest Claude Code session ("queue onto the same session").
 *   `session: "new"` opens a fresh lane (starts right away); a session id opens or joins the lane of
 *   that session.
 * - `worktree: true` gives a new lane its own git worktree (core/harness/worktree.ts): the session
 *   works on a branch in a separate checkout, so parallel lanes of one node do not touch each
 *   other's files. A worktree session is continued by its session id (it keeps its worktree);
 *   "continue" stays in the node's own folder.
 * - The checks of the claude_code tool (no private, no archived node) run at dispatch and again when
 *   a queued job starts, because the node may have changed meanwhile.
 * - Finished jobs are announced with the `finished` event; the hub extension feeds hub jobs back into
 *   the hub conversation (ResultInbox). Content of prompts and answers is never logged.
 */
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import type { NodeAccess } from "../policy/access.ts";
import { runClaudeCode } from "../claude/code.ts";
import type { NodeRow } from "../graph/types.ts";
import type { Hub } from "../hub.ts";
import { readClaudeSession } from "../import/sessions.ts";
import { logEvent } from "../log.ts";
import { nodeAccess } from "../policy/access.ts";
import { ToolRuleError } from "../tools.ts";
import { CLAUDE_ID } from "./claude.ts";
import { type HarnessRegistry, loadHarnesses } from "./registry.ts";
import { createWorktree, describeWorktree, inWorktrees, type Worktree, worktreeOf } from "./worktree.ts";
import type { Harness, HarnessEvent, HarnessRunOptions, HarnessRunResult, PermissionMode } from "./types.ts";

type ClaudePermissionMode = PermissionMode;

export type JobState = "queued" | "running" | "done" | "failed" | "aborted";
/** Who asked: the hub model (result goes back into the hub conversation) or the user in the GUI. */
export type JobOrigin = "hub" | "gui";

export interface JobRequest {
	node: NodeRow;
	/** Harness id (default "claude"). */
	harness?: string;
	prompt: string;
	/** "continue" (default): queue onto the node's current session; "new": a fresh session that starts now; else a session id (or its first characters). */
	session?: string;
	model?: string;
	permissionMode?: ClaudePermissionMode;
	origin: JobOrigin;
	/** Run in a new git worktree of the node's repository (a new session on its own branch). */
	worktree?: boolean;
}

/** A job as UIs and the hub see it (no prompt text beyond a short preview). */
export interface JobInfo {
	id: string;
	node: string;
	/** Harness id ("claude", "codex") and its name ("Claude Code"). */
	harness: string;
	harnessLabel: string;
	/**
	 * Path of the session's conversation (a session source of the graph, so GET /api/transcript reads
	 * it), once there is one. Without it the GUI cannot open the job's chat.
	 */
	transcript?: string;
	/** Its harness keeps transcripts: the GUI can open the job's conversation (once `transcript` is set, or by following the job). */
	transcripts: boolean;
	state: JobState;
	origin: JobOrigin;
	/** Session the job continues or started (known once it runs). */
	sessionId?: string;
	/** True when it continues an existing session (false: it starts or started a new one). */
	resumes: boolean;
	/** Lane key: jobs with the same lane run one after another. */
	lane: string;
	/** The git worktree the job works in (instead of the node's folder). */
	worktree?: { path: string; cwd: string; branch: string };
	/** 0 = at the head of its lane (running, or waiting for a free slot); n = n jobs before it. */
	position: number;
	/** Ids of the jobs before it in its lane. */
	after: string[];
	/** First line of the prompt, at most 160 characters: for compact one-line displays. */
	brief: string;
	/**
	 * The whole prompt, only when it is longer than `brief`, and only in `snapshot()` (not in `info()`,
	 * which goes into tool results and hub messages). The GUI stream sends it once per job (extension/gui.ts).
	 */
	prompt?: string;
	permissionMode: ClaudePermissionMode;
	createdAt: number;
	startedAt?: number;
	endedAt?: number;
	/** Last lines of activity (tool calls, text), for live views. */
	progress: string;
	/** What it does right now, in words: "running npm test", "editing hubd/server.ts", "writing", "thinking". */
	activity?: string;
	/** When Claude Code last sent anything (a tool call, a text chunk, a result); epoch ms. */
	lastEventAt?: number;
	/** Events received so far (any kind): grows while the process is alive and talking. */
	events: number;
	tools: number;
	costUsd?: number;
	error?: string;
	abortedBy?: "hub" | "user";
}

export interface HarnessJob {
	id: string;
	/** Dispatch order (job ids differ per harness: cc-1, cx-2). */
	seq: number;
	harness: Harness;
	/** Transcript file of the job's session, once known. */
	transcript?: string;
	nodeId: string;
	slug: string;
	prompt: string;
	origin: JobOrigin;
	model?: string;
	permissionMode: ClaudePermissionMode;
	lane: Lane;
	/** The worktree it works in (the lane's). */
	worktree?: Worktree;
	state: JobState;
	sessionId?: string;
	/** Folder it runs in (set when it starts). */
	cwd?: string;
	resumed: boolean;
	createdAt: number;
	startedAt?: number;
	endedAt?: number;
	progress: string[];
	activity?: string;
	lastEventAt?: number;
	events: number;
	/** The tool call in flight (set at its start, cleared when its result is back). */
	tool?: { name: string; detail?: string };
	tools: number;
	text?: string;
	costUsd?: number;
	error?: string;
	abortedBy?: "hub" | "user";
}

interface Lane {
	key: string;
	nodeId: string;
	harness: string;
	/** Session the next job continues; undefined = the next job starts a new session. */
	sessionId?: string;
	/** The lane's own git worktree (its session lives there). */
	worktree?: Worktree;
	jobs: HarnessJob[];
	/** When a job was last dispatched to it (picks the default lane). */
	touched: number;
}

export interface DispatchResult {
	job: HarnessJob;
	/** Jobs before it in its lane. */
	ahead: HarnessJob[];
	/** True when it waits only for a free slot (parallel limit). */
	waitingForSlot: boolean;
}

interface JobEvents {
	changed: [];
	finished: [HarnessJob];
}

const KEEP_FINISHED = 20;
const short = (id?: string) => (id ? id.slice(0, 8) : "?");

export class HarnessJobs {
	readonly events = new EventEmitter<JobEvents>();
	/** Runs Claude Code (replaced in tests); other harnesses run with their own `run`. */
	runner: (o: HarnessRunOptions) => Promise<HarnessRunResult> = runClaudeCode;
	/** The harnesses jobs can use (replaced in tests). */
	harnesses: HarnessRegistry = loadHarnesses();
	maxParallel = 4;
	private readonly lanes = new Map<string, Lane>();
	private readonly controllers = new Map<string, AbortController>();
	private finished: HarnessJob[] = [];
	private seq = 0;
	private laneSeq = 0;

	constructor(private readonly hub: Hub) {}

	/** The harness of an id, or a ToolRuleError naming the configured ones. */
	harness(id = CLAUDE_ID): Harness {
		const h = this.harnesses.get(id);
		if (!h) throw new ToolRuleError("unknown-harness", `No harness "${id}". Configured: ${this.harnesses.list.map((x) => x.id).join(", ")} (~/.pi/hub/harnesses.json).`);
		return h;
	}

	/** Why a node may not get a job of this harness (undefined = allowed). */
	refusal(node: NodeRow | undefined, harness: Harness = this.harness()): ToolRuleError | undefined {
		if (!node) return new ToolRuleError("node-missing", "The node no longer exists.");
		if (harness.external && this.hub.graph.isPrivate(node.id)) {
			return new ToolRuleError("private-node", `Node "${node.slug}" is private; ${harness.label} is an external model. Work on it with the node itself (/focus ${node.slug}).`);
		}
		if (node.status === "archived") return new ToolRuleError("no-focus-archived", `Node "${node.slug}" is archived.`);
		return undefined;
	}

	/** Queues a job and returns at once; it runs in the background. */
	dispatch(req: JobRequest): DispatchResult {
		const harness = this.harness(req.harness);
		const refused = this.refusal(req.node, harness);
		if (refused) throw refused;
		const lane = this.laneFor(req.node, harness, req.session, req.worktree);
		const seq = ++this.seq;
		const id = `${harness.jobPrefix}-${seq}`;
		if (req.worktree && !lane.worktree) lane.worktree = createWorktree(nodeAccess(this.hub.graph, req.node).root, req.node.slug, id);
		const job: HarnessJob = {
			id,
			seq,
			harness,
			nodeId: req.node.id,
			slug: req.node.slug,
			prompt: req.prompt,
			origin: req.origin,
			model: req.model,
			permissionMode: req.permissionMode ?? "auto",
			lane,
			worktree: lane.worktree,
			state: "queued",
			resumed: false,
			createdAt: Date.now(),
			progress: [],
			events: 0,
			tools: 0,
		};
		const ahead = [...lane.jobs];
		lane.jobs.push(job);
		lane.touched = ++this.laneSeq;
		this.lanes.set(lane.key, lane);
		logEvent("routing", { action: "claude_dispatch", harness: harness.id, job: job.id, node: job.slug, origin: job.origin, lane: lane.key, ahead: ahead.length, worktree: !!lane.worktree });
		this.pump();
		this.events.emit("changed");
		return { job, ahead, waitingForSlot: !ahead.length && job.state === "queued" };
	}

	/** Aborts a queued or running job. Returns false when there is no such active job. */
	abort(id: string, by: "hub" | "user"): boolean {
		const job = this.active().find((j) => j.id === id);
		if (!job) return false;
		job.abortedBy = by;
		if (job.state === "running") {
			this.controllers.get(job.id)?.abort();
			return true;
		}
		this.remove(job);
		this.finish(job, "aborted");
		this.pump();
		return true;
	}

	/** Aborts all active jobs, optionally of one node only. Returns the number aborted. */
	abortAll(by: "hub" | "user", nodeId?: string): number {
		const jobs = this.active().filter((j) => !nodeId || j.nodeId === nodeId);
		// Queued ones first, so an aborted running job does not start the next one of its lane.
		for (const j of jobs.filter((x) => x.state === "queued")) this.abort(j.id, by);
		for (const j of jobs.filter((x) => x.state === "running")) this.abort(j.id, by);
		return jobs.length;
	}

	/** Queued and running jobs, in lane order. */
	active(): HarnessJob[] {
		return [...this.lanes.values()].flatMap((l) => l.jobs);
	}

	get(id: string): HarnessJob | undefined {
		return this.active().find((j) => j.id === id) ?? this.finished.find((j) => j.id === id);
	}

	/** Nodes with queued or running jobs (protected from the session management). */
	activeNodeIds(): string[] {
		return [...new Set(this.active().map((j) => j.nodeId))];
	}

	/** Active jobs plus the most recent finished ones, for UIs. */
	snapshot(): JobInfo[] {
		return [...this.active(), ...this.finished].map((j) => {
			const info = this.info(j);
			return j.prompt === info.brief ? info : { ...info, prompt: j.prompt };
		});
	}

	info(j: HarnessJob): JobInfo {
		const idx = j.lane.jobs.indexOf(j);
		const sessionId = j.sessionId ?? (idx >= 0 ? j.lane.sessionId : undefined);
		const transcript = j.transcript ?? (sessionId ? this.sessionFile(j.nodeId, j.harness.id, sessionId) : undefined);
		return {
			id: j.id,
			node: j.slug,
			harness: j.harness.id,
			harnessLabel: j.harness.label,
			transcripts: j.harness.transcripts,
			...(transcript ? { transcript } : {}),
			state: j.state,
			origin: j.origin,
			sessionId,
			resumes: j.startedAt ? j.resumed : !!(idx > 0 || j.lane.sessionId),
			lane: j.lane.key,
			...(j.worktree ? { worktree: { path: j.worktree.path, cwd: j.worktree.cwd, branch: j.worktree.branch } } : {}),
			position: Math.max(0, idx),
			after: idx > 0 ? j.lane.jobs.slice(0, idx).map((x) => x.id) : [],
			brief: j.prompt.split("\n")[0]!.slice(0, 160),
			permissionMode: j.permissionMode,
			createdAt: j.createdAt,
			startedAt: j.startedAt,
			endedAt: j.endedAt,
			progress: j.progress.join("\n"),
			activity: j.state === "running" ? j.activity : undefined,
			lastEventAt: j.lastEventAt,
			events: j.events,
			tools: j.tools,
			costUsd: j.costUsd,
			error: j.error,
			abortedBy: j.abortedBy,
		};
	}

	/** One line per active job, for the hub map. */
	describeActive(): string[] {
		return this.active().map((j) => {
			const where = j.state === "running" ? "running" : j.lane.jobs.indexOf(j) > 0 ? `queued after ${j.lane.jobs[j.lane.jobs.indexOf(j) - 1]!.id}` : "waiting for a free slot";
			const s = j.sessionId ?? j.lane.sessionId;
			const who = j.harness.id === CLAUDE_ID ? "" : `${j.harness.label} · `;
			const wt = j.worktree ? ` · worktree ${j.worktree.branch}` : "";
			return `${j.id} · ${who}${j.slug} · ${where} · session ${s ? short(s) : "new"}${wt} · ${j.prompt.split("\n")[0]!.slice(0, 80)}`;
		});
	}

	/** Stops everything (hub shutdown). Nothing is announced. */
	dispose(): void {
		for (const l of this.lanes.values()) for (const j of l.jobs) if (j.state === "queued") j.state = "aborted";
		for (const c of this.controllers.values()) c.abort();
		this.lanes.clear();
		this.events.removeAllListeners();
	}

	// ---------------------------------------------------------------- internals

	private laneFor(node: NodeRow, harness: Harness, session = "continue", worktree = false): Lane {
		const lanes = [...this.lanes.values()].filter((l) => l.nodeId === node.id && l.harness === harness.id);
		const fresh = (sessionId?: string, wt?: Worktree): Lane => ({ key: `${node.slug}#${++this.laneSeq}`, nodeId: node.id, harness: harness.id, sessionId, worktree: wt, jobs: [], touched: 0 });
		if (session === "new") return fresh();
		// A harness that cannot resume starts a new session for every job (they run in parallel).
		if (!harness.canResume) {
			if (session !== "continue") throw new ToolRuleError("unknown-session", `${harness.label} cannot continue a session (no "resumeCommand" in ~/.pi/hub/harnesses.json); every job starts a new one.`);
			return fresh();
		}
		const sources = this.hub.graph.sessionSources(node.id).filter((s) => s.tool === harness.id && s.session_id);
		if (session && session !== "continue") {
			const known = [...lanes.map((l) => l.sessionId), ...sources.map((s) => s.session_id)].filter((x): x is string => !!x);
			const id = known.find((s) => s === session) ?? known.find((s) => s.startsWith(session));
			if (!id) throw new ToolRuleError("unknown-session", `Node "${node.slug}" has no ${harness.label} session "${session}". Use "continue", "new" or one of: ${[...new Set(known)].map(short).join(", ") || "(none yet)"}.`);
			const busy = lanes.find((l) => l.sessionId === id);
			if (busy) {
				if (worktree && !busy.worktree) throw this.notInWorktree(node, id);
				return busy;
			}
			// A session keeps the folder it ran in: a worktree session continues in its worktree.
			const cwd = sources.find((s) => s.session_id === id)?.cwd;
			const wt = worktreeOf(cwd);
			if (inWorktrees(cwd) && (!wt || !existsSync(wt.cwd))) throw new ToolRuleError("worktree-gone", `Session ${short(id)} ran in worktree ${cwd}, which has been removed. Start a new session.`);
			if (worktree && !wt) throw this.notInWorktree(node, id);
			return fresh(id, wt);
		}
		// "continue" with a worktree: a new session in a new worktree.
		if (worktree) return fresh();
		// "continue" stays in the node's own folder: worktree lanes and sessions are left alone.
		const recent = lanes.filter((l) => !l.worktree).sort((a, b) => b.touched - a.touched)[0];
		if (recent) return recent;
		const latest = sources.find((s) => !inWorktrees(s.cwd))?.session_id ?? undefined;
		return lanes.find((l) => l.sessionId === latest && !l.worktree) ?? fresh(latest);
	}

	private notInWorktree(node: NodeRow, id: string): ToolRuleError {
		return new ToolRuleError("unknown-session", `Session ${short(id)} of "${node.slug}" works in the node's folder; a worktree needs a new session (session "new" or "continue" with worktree).`);
	}

	private latestSession(nodeId: string, harness: string): string | undefined {
		return this.hub.graph.sessionSources(nodeId).find((s) => s.tool === harness && s.session_id)?.session_id ?? undefined;
	}

	/** Transcript file of a known session of a node (a session source of the graph). */
	private sessionFile(nodeId: string, harness: string, sessionId: string): string | undefined {
		return this.hub.graph.sessionSources(nodeId).find((s) => s.tool === harness && s.session_id === sessionId)?.path;
	}

	private running(): number {
		return this.active().filter((j) => j.state === "running").length;
	}

	/** Starts the head job of every lane while slots are free (oldest dispatch first). */
	private pump(): void {
		const heads = [...this.lanes.values()].map((l) => l.jobs[0]).filter((j): j is HarnessJob => j?.state === "queued");
		heads.sort((a, b) => a.createdAt - b.createdAt || a.seq - b.seq);
		for (const job of heads) {
			if (this.running() >= this.maxParallel) break;
			void this.start(job);
		}
	}

	private async start(job: HarnessJob): Promise<void> {
		const lane = job.lane;
		job.state = "running";
		job.startedAt = Date.now();
		const node = this.hub.graph.getNode(job.nodeId);
		const refused = this.refusal(node, job.harness);
		if (refused) {
			job.error = refused.message;
			this.remove(job);
			this.finish(job, "failed");
			this.pump();
			return;
		}
		const ac = new AbortController();
		this.controllers.set(job.id, ac);
		let access = nodeAccess(this.hub.graph, node!);
		const wt = lane.worktree;
		if (wt) {
			if (!existsSync(wt.cwd)) {
				job.error = `Worktree ${wt.path} no longer exists.`;
				this.controllers.delete(job.id);
				this.remove(job);
				this.finish(job, "failed");
				this.pump();
				return;
			}
			access = worktreeAccess(access, wt);
		}
		job.cwd = access.root;
		const resume = lane.sessionId;
		job.resumed = !!resume;
		job.sessionId = resume;
		job.lastEventAt = job.startedAt;
		job.activity = `starting ${job.harness.label}`;
		// Where the session's conversation is: the known session's file, or (for a harness whose
		// transcript pi-one records) a new file that gets the prompt now, so the GUI can open it at once.
		job.transcript = job.harness.transcriptFile({ id: job.id, sessionId: resume, knownFile: resume ? this.sessionFile(job.nodeId, job.harness.id, resume) : undefined });
		if (job.transcript && job.harness.record) {
			try {
				job.harness.record.prompt(job.transcript, job.prompt);
			} catch {
				job.transcript = undefined;
			}
		}
		this.registerSession(job, false);
		this.events.emit("changed");
		const run = job.harness.id === CLAUDE_ID ? this.runner : job.harness.run;
		let r: HarnessRunResult;
		try {
			r = await run({
				prompt: job.prompt,
				cwd: access.root,
				access,
				resume,
				model: job.model,
				permissionMode: job.permissionMode,
				signal: ac.signal,
				onEvent: (e) => this.onRunEvent(job, e),
			});
		} catch (e) {
			r = { text: (e as Error).message, isError: true, tools: [], aborted: ac.signal.aborted, stderr: "" };
		}
		this.controllers.delete(job.id);
		if (r.sessionId) {
			job.sessionId = r.sessionId;
			lane.sessionId = r.sessionId;
		}
		job.text = r.text;
		if (job.transcript && job.harness.record && !r.aborted) {
			try {
				job.harness.record.answer(job.transcript, r.text);
			} catch {
				// the transcript misses the answer; the result message still has it
			}
		}
		job.costUsd = r.costUsd;
		job.tools = Math.max(job.tools, r.tools.length);
		if (r.isError && !r.aborted) job.error = r.text.split("\n")[0]!.slice(0, 300);
		this.registerSession(job, true);
		this.remove(job);
		this.finish(job, r.aborted ? "aborted" : r.isError ? "failed" : "done");
		logEvent("routing", {
			action: job.harness.id === CLAUDE_ID ? "claude_code" : "harness_run",
			harness: job.harness.id,
			job: job.id,
			node: job.slug,
			session: job.sessionId ?? null,
			resumed: job.resumed,
			costUsd: r.costUsd ?? null,
			tools: job.tools,
			error: r.isError,
			aborted: r.aborted,
			seconds: Math.round((Date.now() - job.startedAt) / 1000),
		});
		this.pump();
	}

	/** Throttle for pure heartbeats (streamed chunks): the GUI hears of them at most every 2 s. */
	private lastBeat = new Map<string, number>();

	private onRunEvent(job: HarnessJob, e: HarnessEvent): void {
		const now = Date.now();
		job.lastEventAt = now;
		job.events++;
		switch (e.type) {
			case "init":
				job.sessionId = e.sessionId;
				job.lane.sessionId = e.sessionId;
				job.activity = "thinking";
				this.registerSession(job, false);
				break;
			case "tool_start":
				job.tool = { name: e.name };
				job.activity = describeTool(e.name);
				break;
			case "tool":
				job.tools++;
				job.tool = { name: e.name, detail: e.detail };
				job.activity = describeTool(e.name, e.detail);
				this.note(job, `⚙ ${e.name} ${e.detail ?? ""}`.trim());
				break;
			case "tool_done":
				job.tool = undefined;
				job.activity = "thinking";
				break;
			case "text":
				if (!job.tool) job.activity = "writing";
				this.note(job, e.text.split("\n")[0]!.slice(0, 160));
				break;
			case "activity": {
				if (!job.tool) job.activity = e.writing ? "writing" : "thinking";
				if (now - (this.lastBeat.get(job.id) ?? 0) < 2000) return;
				break;
			}
		}
		// Claude Code writes its session file shortly after it starts: list it as soon as it is there,
		// so the GUI can open the job's conversation while it runs.
		if (!job.transcript && job.sessionId && (e.type === "tool" || e.type === "text")) this.registerSession(job, false);
		this.lastBeat.set(job.id, now);
		this.events.emit("changed");
	}

	private note(job: HarnessJob, line: string): void {
		job.progress = [...job.progress, line].slice(-12);
	}

	private remove(job: HarnessJob): void {
		const lane = job.lane;
		lane.jobs = lane.jobs.filter((j) => j !== job);
		if (!lane.jobs.length) this.lanes.delete(lane.key);
	}

	private finish(job: HarnessJob, state: JobState): void {
		job.state = state;
		job.tool = undefined;
		this.lastBeat.delete(job.id);
		job.endedAt = Date.now();
		this.finished = [job, ...this.finished].slice(0, KEEP_FINISHED);
		this.events.emit("finished", job);
		this.events.emit("changed");
	}

	/**
	 * Lists the job's session under its node (the node view shows it, the GUI opens it from the job,
	 * the next job continues it). The transcript file is the harness's: Claude Code's own session file
	 * (once it exists), the one pi-one records, or the agent's file found by its session id.
	 */
	private registerSession(job: HarnessJob, final: boolean): void {
		const h = job.harness;
		const file = job.transcript ?? h.transcriptFile({ id: job.id, sessionId: job.sessionId });
		if (!file || !existsSync(file)) return;
		job.transcript = file;
		const prev = this.hub.graph.getSessionSource(file);
		if (prev && !final && (prev.session_id || !job.sessionId)) return;
		const claude = final && h.id === CLAUDE_ID ? readClaudeSession(file)?.info : undefined;
		const lines = final && h.id !== CLAUDE_ID ? h.readTranscript(file) : undefined;
		this.hub.graph.addSessionSource({
			path: file,
			tool: h.id,
			session_id: job.sessionId ?? prev?.session_id ?? null,
			node_id: job.nodeId,
			cwd: job.cwd ?? "",
			title: claude?.title ?? prev?.title ?? (h.id === CLAUDE_ID ? null : job.prompt.split("\n")[0]!.slice(0, 80)),
			first_prompt: claude?.firstPrompt ?? prev?.first_prompt ?? job.prompt.slice(0, 200),
			started_at: claude?.startedAt ?? prev?.started_at ?? new Date(job.startedAt ?? Date.now()).toISOString(),
			updated_at: new Date().toISOString(),
			messages: claude?.messages ?? lines?.length ?? prev?.messages ?? 0,
			adopted: 1,
		});
	}
}

/**
 * What a job in a worktree may touch: the worktree instead of the node's folder (the node's own
 * checkout stays as it is), plus the repository's git directory, where commits and branches go.
 */
export function worktreeAccess(access: NodeAccess, wt: Worktree): NodeAccess {
	return { ...access, root: wt.cwd, rw: [...new Set([...access.rw.filter((p) => p !== access.root), wt.path, wt.gitDir])] };
}

/** The message that brings a finished hub job back into the hub conversation. */
export function resultMessage(job: HarnessJob): string {
	const cost = job.costUsd !== undefined ? ` · $${job.costUsd.toFixed(3)}` : "";
	const state = job.state === "aborted" ? `aborted${job.abortedBy === "user" ? " by the user" : ""}` : job.state;
	const head = `[${job.harness.label} result · ${job.id} · ${job.slug} · session ${short(job.sessionId)} · ${state} · ${job.tools} tool calls${cost}]`;
	const brief = `Brief: ${job.prompt.split("\n")[0]!.slice(0, 200)}${job.worktree ? `\nIn ${describeWorktree(job.worktree)}` : ""}`;
	const raw = job.state === "aborted" && !job.startedAt ? "(aborted before it started)" : (job.text ?? job.error ?? "");
	const text = raw.length > 30_000 ? `${raw.slice(0, 30_000)}\n[truncated]` : raw;
	return `${head}\n${brief}\n\n${text || "(no text)"}`;
}

/** How a finished job's result can reach the hub conversation right now. */
export type InboxState = "idle" | "running" | "hold";

export interface InboxPort {
	/** idle: a new hub turn can start; running: a hub turn is on (deliver as follow-up); hold: wait (compaction, no session). */
	state(): InboxState;
	/** Appends one result message; `trigger` starts a hub turn (idle) or queues it as a follow-up (running). */
	send(job: HarnessJob, trigger: boolean, followUp: boolean): void;
}

/**
 * Collects finished hub jobs and hands them to the hub conversation: several at once become one hub
 * turn (all appended, the last one starts the turn); while the hub answers they follow up its turn;
 * during a compaction (or before the session is up) they wait and are delivered afterwards.
 */
export class ResultInbox {
	private pending: HarnessJob[] = [];
	private timer: NodeJS.Timeout | undefined;

	constructor(
		private readonly port: InboxPort,
		private readonly retryMs = 1000,
		private readonly batchMs = 200,
	) {}

	push(job: HarnessJob): void {
		// The hub asked for this abort itself; it knows already.
		if (job.origin !== "hub" || job.abortedBy === "hub") return;
		this.pending.push(job);
		this.schedule(this.batchMs);
	}

	get size(): number {
		return this.pending.length;
	}

	flush(): void {
		this.timer = undefined;
		if (!this.pending.length) return;
		const state = this.port.state();
		if (state === "hold") return this.schedule(this.retryMs);
		const jobs = this.pending;
		this.pending = [];
		jobs.forEach((j, i) => {
			if (state === "running") this.port.send(j, true, true);
			else this.port.send(j, i === jobs.length - 1, false);
		});
	}

	dispose(): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
		this.pending = [];
	}

	private schedule(ms: number): void {
		if (this.timer) return;
		this.timer = setTimeout(() => this.flush(), ms);
		this.timer.unref?.();
	}
}

/** A tool call in words, for "what is it doing now": "running npm test", "editing hubd/server.ts". */
export function describeTool(name: string, detail?: string): string {
	const d = detail?.trim();
	const file = d ? (d.length > 60 ? `…${d.slice(-58)}` : d) : "";
	switch (name) {
		case "Bash":
			return d ? `running ${d.slice(0, 70)}` : "running a command";
		case "Edit":
		case "MultiEdit":
		case "Write":
		case "NotebookEdit":
			return file ? `editing ${file}` : "editing a file";
		case "Read":
			return file ? `reading ${file}` : "reading a file";
		case "Grep":
		case "Glob":
			return d ? `searching ${d.slice(0, 60)}` : "searching";
		case "WebFetch":
		case "WebSearch":
			return d ? `looking up ${d.slice(0, 60)}` : "looking something up";
		case "Task":
		case "Agent":
			return d ? `delegating: ${d.slice(0, 60)}` : "running a sub-agent";
		case "TodoWrite":
			return "updating its plan";
		default:
			return d ? `${name} ${d.slice(0, 60)}` : name;
	}
}

/** Former names (Claude Code was the only harness). */
export { HarnessJobs as ClaudeJobs };
export type ClaudeJob = HarnessJob;
