/** The delegated job list (every harness), as the hub last sent it (hubd replays it to pages that connect later). */
import { useEffect, useState } from "react";
import { api, type HarnessInfo, type JobInfo, onServer } from "./api";

let jobs: JobInfo[] = [];
/**
 * Page clock minus hub clock, from the list's send time. The smallest value seen is the best guess:
 * a list replayed on connect is older than it says, so it can only overestimate. Usually ~0 (same machine).
 */
let skew: number | undefined;
const subs = new Set<(j: JobInfo[]) => void>();
let attached = false;

function attach() {
	if (attached) return;
	attached = true;
	onServer((m) => {
		if (m.type === "pi_exit") jobs = [];
		else if (m.type === "gui" && m.event.type === "jobs") {
			// The full prompt comes with a job's first list only; later lists inherit it from here.
			const known = new Map(jobs.map((j) => [j.id, j.prompt]));
			jobs = m.event.jobs.map((j) => (j.prompt !== undefined || known.get(j.id) === undefined ? j : { ...j, prompt: known.get(j.id) }));
			if (m.event.at) skew = Math.min(skew ?? Infinity, Date.now() - m.event.at);
		} else return;
		for (const s of subs) s(jobs);
	});
}

// Listen from the start: hubd sends the current list right after the socket opens.
attach();

export function useJobs(): JobInfo[] {
	const [list, setList] = useState(jobs);
	useEffect(() => {
		subs.add(setList);
		setList(jobs);
		return () => {
			subs.delete(setList);
		};
	}, []);
	return list;
}

export const isActive = (j: JobInfo) => j.state === "queued" || j.state === "running";

/** One short status for a job: "running", "queued after cc-2", "waiting for a slot", "done". */
export function jobStatus(j: JobInfo): string {
	if (j.state === "queued") return j.after.length ? `queued after ${j.after.at(-1)}` : "waiting for a free slot";
	if (j.state === "aborted") return j.abortedBy === "user" ? "cancelled" : "aborted";
	return j.state;
}

/** The hub's "now" as this page sees it. */
export const hubNow = () => Date.now() - (skew ?? 0);

/** Re-renders every `ms` while `on` (a running job's clock); does nothing otherwise. */
export function useTick(on: boolean, ms = 1000): number {
	const [, set] = useState(0);
	useEffect(() => {
		if (!on) return;
		const t = setInterval(() => set((n) => n + 1), ms);
		return () => clearInterval(t);
	}, [on, ms]);
	return hubNow();
}

/** 47s, 2m 14s, 1h 03m. */
export function fmtDuration(ms: number): string {
	const s = Math.max(0, Math.floor(ms / 1000));
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
	return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

/** Seconds of silence after which a running job says so (it may be in a long, quiet command). */
export const QUIET_MS = 30_000;

export interface Pulse {
	/** Time since the job started. */
	elapsed: number;
	/** Time since Claude Code last sent anything. */
	quiet: number;
	/** True after QUIET_MS without events. */
	silent: boolean;
}

export function pulseOf(j: JobInfo, now: number): Pulse | undefined {
	if (j.state !== "running" || !j.startedAt) return undefined;
	const quiet = now - (j.lastEventAt ?? j.startedAt);
	return { elapsed: now - j.startedAt, quiet, silent: quiet >= QUIET_MS };
}

/** Slugs of nodes with a running Claude Code job (and, separately, with only queued ones). */
export function busyNodes(list: JobInfo[]): { running: Set<string>; queued: Set<string> } {
	const running = new Set(list.filter((j) => j.state === "running").map((j) => j.node));
	const queued = new Set(list.filter((j) => j.state === "queued" && !running.has(j.node)).map((j) => j.node));
	return { running, queued };
}

export const cancelJob = (id: string) => api.command(`/claude-abort ${id}`);

// ---------------------------------------------------------------- opening a job's conversation

/** Whether a job's conversation can be opened: its harness keeps transcripts. */
export const canOpenJob = (j: Pick<JobInfo, "transcripts" | "transcript">) => j.transcripts !== false || !!j.transcript;

/** A request to show a job's conversation: the node view of `slug` opens its Agents tab on it. */
export interface JobFocus {
	slug: string;
	harness: string;
	sessionId?: string;
	jobId: string;
}

let pendingFocus: JobFocus | undefined;
const focusSubs = new Set<(f: JobFocus) => void>();

/**
 * Opens a job's conversation without leaving the GUI: opens its node (onOpenNode, whatever the
 * shell does for that) and asks the node view to show the job's harness and session.
 */
export function openJob(j: Pick<JobInfo, "id" | "node" | "harness" | "sessionId">, onOpenNode: (slug: string) => void): void {
	pendingFocus = { slug: j.node, harness: j.harness ?? "claude", sessionId: j.sessionId, jobId: j.id };
	for (const s of focusSubs) s(pendingFocus);
	onOpenNode(j.node);
}

/** The node view of `slug` takes job focus requests for it (one pending before it mounted, and later ones). */
export function useJobFocus(slug: string, take: (f: JobFocus) => void): void {
	useEffect(() => {
		const sub = (f: JobFocus) => {
			if (f.slug !== slug) return;
			pendingFocus = undefined;
			take(f);
		};
		if (pendingFocus) sub(pendingFocus);
		focusSubs.add(sub);
		return () => {
			focusSubs.delete(sub);
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [slug]);
}

// ---------------------------------------------------------------- harnesses

const CLAUDE_ONLY: HarnessInfo[] = [{ id: "claude", label: "Claude Code", external: true, canResume: true, missing: null }];
let harnessList: Promise<HarnessInfo[]> | undefined;

/** The harnesses jobs can run on (asked once per page; Claude Code alone if hubd cannot say). */
export function useHarnesses(): HarnessInfo[] {
	const [list, setList] = useState<HarnessInfo[]>(CLAUDE_ONLY);
	useEffect(() => {
		harnessList ??= api
			.harnesses()
			.then((r) => (r.harnesses.length ? r.harnesses : CLAUDE_ONLY))
			.catch(() => {
				harnessList = undefined;
				return CLAUDE_ONLY;
			});
		let live = true;
		void harnessList.then((l) => live && setList(l));
		return () => {
			live = false;
		};
	}, []);
	return list;
}
