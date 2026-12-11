/**
 * Claude Code jobs: delegations that run in the background, so the hub answers at once and stays
 * free for the next prompt.
 *
 * - A job runs `claude -p` in a node's folder (runClaudeCode). Jobs live in lanes; a lane is one
 *   Claude Code session of one node. Jobs of a lane run one after another, each continuing the
 *   session the previous one left (serial, context kept). Different lanes run in parallel, up to
 *   `maxParallel` processes at once.
 * - Default lane of a node: the lane it was dispatched to most recently while that lane is still
 *   busy, else a new lane on the node's latest Claude Code session ("queue onto the same session").
 *   `session: "new"` opens a fresh lane (starts right away); a session id opens or joins the lane of
 *   that session.
 * - The checks of the claude_code tool (no private, no archived node) run at dispatch and again when
 *   a queued job starts, because the node may have changed meanwhile.
 * - Finished jobs are announced with the `finished` event; the hub extension feeds hub jobs back into
 *   the hub conversation (ResultInbox). Content of prompts and answers is never logged.
 */
import { EventEmitter } from "node:events";
import type { NodeRow } from "../graph/types.ts";
import type { Hub } from "../hub.ts";
import { readClaudeSession } from "../import/sessions.ts";
import { logEvent } from "../log.ts";
import { nodeAccess } from "../policy/access.ts";
import { ToolRuleError } from "../tools.ts";
import { type ClaudeEvent, type ClaudePermissionMode, type ClaudeRunOptions, type ClaudeRunResult, claudeSessionFile, runClaudeCode } from "./code.ts";

export type JobState = "queued" | "running" | "done" | "failed" | "aborted";
/** Who asked: the hub model (result goes back into the hub conversation) or the user in the GUI. */
export type JobOrigin = "hub" | "gui";

export interface JobRequest {
	node: NodeRow;
	prompt: string;
	/** "continue" (default): queue onto the node's current session; "new": a fresh session that starts now; else a session id (or its first characters). */
	session?: string;
	model?: string;
	permissionMode?: ClaudePermissionMode;
	origin: JobOrigin;
}

/** A job as UIs and the hub see it (no prompt text beyond a short preview). */
export interface JobInfo {
	id: string;
	node: string;
	state: JobState;
	origin: JobOrigin;
	/** Session the job continues or started (known once it runs). */
	sessionId?: string;
	/** True when it continues an existing session (false: it starts or started a new one). */
	resumes: boolean;
	/** Lane key: jobs with the same lane run one after another. */
	lane: string;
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

export interface ClaudeJob {
	id: string;
	nodeId: string;
	slug: string;
	prompt: string;
	origin: JobOrigin;
	model?: string;
	permissionMode: ClaudePermissionMode;
	lane: Lane;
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
	/** Session the next job continues; undefined = the next job starts a new session. */
	sessionId?: string;
	jobs: ClaudeJob[];
	/** When a job was last dispatched to it (picks the default lane). */
	touched: number;
}

export interface DispatchResult {
	job: ClaudeJob;
	/** Jobs before it in its lane. */
	ahead: ClaudeJob[];
	/** True when it waits only for a free slot (parallel limit). */
	waitingForSlot: boolean;
}

interface JobEvents {
	changed: [];
	finished: [ClaudeJob];
}

const KEEP_FINISHED = 20;
const short = (id?: string) => (id ? id.slice(0, 8) : "?");

export class ClaudeJobs {
	readonly events = new EventEmitter<JobEvents>();
	/** Runs Claude Code (replaced in tests). */
	runner: (o: ClaudeRunOptions) => Promise<ClaudeRunResult> = runClaudeCode;
	maxParallel = 4;
	private readonly lanes = new Map<string, Lane>();
	private readonly controllers = new Map<string, AbortController>();
	private finished: ClaudeJob[] = [];
	private seq = 0;
	private laneSeq = 0;

	constructor(private readonly hub: Hub) {}

	/** Why a node may not get a Claude Code job (undefined = allowed). */
	refusal(node: NodeRow | undefined): ToolRuleError | undefined {
		if (!node) return new ToolRuleError("node-missing", "The node no longer exists.");
		if (this.hub.graph.isPrivate(node.id)) {
			return new ToolRuleError("private-node", `Node "${node.slug}" is private; Claude Code is an external model. Work on it with the node itself (/focus ${node.slug}).`);
		}
		if (node.status === "archived") return new ToolRuleError("no-focus-archived", `Node "${node.slug}" is archived.`);
		return undefined;
	}

	/** Queues a job and returns at once; it runs in the background. */
	dispatch(req: JobRequest): DispatchResult {
		const refused = this.refusal(req.node);
		if (refused) throw refused;
		const lane = this.laneFor(req.node, req.session);
		const job: ClaudeJob = {
			id: `cc-${++this.seq}`,
			nodeId: req.node.id,
			slug: req.node.slug,
			prompt: req.prompt,
			origin: req.origin,
			model: req.model,
			permissionMode: req.permissionMode ?? "auto",
			lane,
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
		logEvent("routing", { action: "claude_dispatch", job: job.id, node: job.slug, origin: job.origin, lane: lane.key, ahead: ahead.length });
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
	active(): ClaudeJob[] {
		return [...this.lanes.values()].flatMap((l) => l.jobs);
	}

	get(id: string): ClaudeJob | undefined {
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

	info(j: ClaudeJob): JobInfo {
		const idx = j.lane.jobs.indexOf(j);
		return {
			id: j.id,
			node: j.slug,
			state: j.state,
			origin: j.origin,
			sessionId: j.sessionId ?? (idx >= 0 ? j.lane.sessionId : undefined),
			resumes: j.startedAt ? j.resumed : !!(idx > 0 || j.lane.sessionId),
			lane: j.lane.key,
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
			return `${j.id} · ${j.slug} · ${where} · session ${s ? short(s) : "new"} · ${j.prompt.split("\n")[0]!.slice(0, 80)}`;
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

	private laneFor(node: NodeRow, session = "continue"): Lane {
		const busy = [...this.lanes.values()].filter((l) => l.nodeId === node.id);
		const fresh = (sessionId?: string): Lane => ({ key: `${node.slug}#${++this.laneSeq}`, nodeId: node.id, sessionId, jobs: [], touched: 0 });
		if (session === "new") return fresh();
		if (session && session !== "continue") {
			const known = [
				...busy.map((l) => l.sessionId),
				...this.hub.graph
					.sessionSources(node.id)
					.filter((s) => s.tool === "claude")
					.map((s) => s.session_id),
			].filter((x): x is string => !!x);
			const id = known.find((s) => s === session) ?? known.find((s) => s.startsWith(session));
			if (!id) throw new ToolRuleError("unknown-session", `Node "${node.slug}" has no Claude Code session "${session}". Use "continue", "new" or one of: ${[...new Set(known)].map(short).join(", ") || "(none yet)"}.`);
			return busy.find((l) => l.sessionId === id) ?? fresh(id);
		}
		const recent = busy.sort((a, b) => b.touched - a.touched)[0];
		if (recent) return recent;
		const latest = this.latestSession(node.id);
		return busy.find((l) => l.sessionId === latest) ?? fresh(latest);
	}

	private latestSession(nodeId: string): string | undefined {
		return this.hub.graph.sessionSources(nodeId).find((s) => s.tool === "claude" && s.session_id)?.session_id ?? undefined;
	}

	private running(): number {
		return this.active().filter((j) => j.state === "running").length;
	}

	/** Starts the head job of every lane while slots are free (oldest dispatch first). */
	private pump(): void {
		const heads = [...this.lanes.values()].map((l) => l.jobs[0]).filter((j): j is ClaudeJob => j?.state === "queued");
		heads.sort((a, b) => a.createdAt - b.createdAt || Number(a.id.slice(3)) - Number(b.id.slice(3)));
		for (const job of heads) {
			if (this.running() >= this.maxParallel) break;
			void this.start(job);
		}
	}

	private async start(job: ClaudeJob): Promise<void> {
		const lane = job.lane;
		job.state = "running";
		job.startedAt = Date.now();
		const node = this.hub.graph.getNode(job.nodeId);
		const refused = this.refusal(node);
		if (refused) {
			job.error = refused.message;
			this.remove(job);
			this.finish(job, "failed");
			this.pump();
			return;
		}
		const ac = new AbortController();
		this.controllers.set(job.id, ac);
		const access = nodeAccess(this.hub.graph, node!);
		job.cwd = access.root;
		const resume = lane.sessionId;
		job.resumed = !!resume;
		job.sessionId = resume;
		job.lastEventAt = job.startedAt;
		job.activity = "starting Claude Code";
		this.events.emit("changed");
		let r: ClaudeRunResult;
		try {
			r = await this.runner({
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
		job.costUsd = r.costUsd;
		job.tools = Math.max(job.tools, r.tools.length);
		if (r.isError && !r.aborted) job.error = r.text.split("\n")[0]!.slice(0, 300);
		this.registerSession(job, true);
		this.remove(job);
		this.finish(job, r.aborted ? "aborted" : r.isError ? "failed" : "done");
		logEvent("routing", {
			action: "claude_code",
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

	private onRunEvent(job: ClaudeJob, e: ClaudeEvent): void {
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
		this.lastBeat.set(job.id, now);
		this.events.emit("changed");
	}

	private note(job: ClaudeJob, line: string): void {
		job.progress = [...job.progress, line].slice(-12);
	}

	private remove(job: ClaudeJob): void {
		const lane = job.lane;
		lane.jobs = lane.jobs.filter((j) => j !== job);
		if (!lane.jobs.length) this.lanes.delete(lane.key);
	}

	private finish(job: ClaudeJob, state: JobState): void {
		job.state = state;
		job.tool = undefined;
		this.lastBeat.delete(job.id);
		job.endedAt = Date.now();
		this.finished = [job, ...this.finished].slice(0, KEEP_FINISHED);
		this.events.emit("finished", job);
		this.events.emit("changed");
	}

	/** Lists the job's Claude Code session under its node (the node view shows it, the next job continues it). */
	private registerSession(job: ClaudeJob, final: boolean): void {
		if (!job.sessionId) return;
		const file = claudeSessionFile(job.sessionId);
		if (!file) return;
		const known = this.hub.graph.getSessionSource(file);
		if (known && !final) return;
		const info = final ? readClaudeSession(file)?.info : undefined;
		this.hub.graph.addSessionSource({
			path: file,
			tool: "claude",
			session_id: job.sessionId,
			node_id: job.nodeId,
			cwd: job.cwd ?? "",
			title: info?.title ?? known?.title ?? null,
			first_prompt: info?.firstPrompt ?? job.prompt.slice(0, 200),
			started_at: info?.startedAt ?? known?.started_at ?? new Date(job.startedAt ?? Date.now()).toISOString(),
			updated_at: new Date().toISOString(),
			messages: info?.messages ?? known?.messages ?? 0,
			adopted: 1,
		});
	}
}

/** The message that brings a finished hub job back into the hub conversation. */
export function resultMessage(job: ClaudeJob): string {
	const cost = job.costUsd !== undefined ? ` · $${job.costUsd.toFixed(3)}` : "";
	const state = job.state === "aborted" ? `aborted${job.abortedBy === "user" ? " by the user" : ""}` : job.state;
	const head = `[Claude Code result · ${job.id} · ${job.slug} · session ${short(job.sessionId)} · ${state} · ${job.tools} tool calls${cost}]`;
	const brief = `Brief: ${job.prompt.split("\n")[0]!.slice(0, 200)}`;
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
	send(job: ClaudeJob, trigger: boolean, followUp: boolean): void;
}

/**
 * Collects finished hub jobs and hands them to the hub conversation: several at once become one hub
 * turn (all appended, the last one starts the turn); while the hub answers they follow up its turn;
 * during a compaction (or before the session is up) they wait and are delivered afterwards.
 */
export class ResultInbox {
	private pending: ClaudeJob[] = [];
	private timer: NodeJS.Timeout | undefined;

	constructor(
		private readonly port: InboxPort,
		private readonly retryMs = 1000,
		private readonly batchMs = 200,
	) {}

	push(job: ClaudeJob): void {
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
