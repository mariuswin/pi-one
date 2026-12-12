/**
 * Building blocks of the chat transcripts (hub chat and node sessions), so every role looks the
 * same everywhere: who speaks (role label + colour), tool activity (chips with their outcome),
 * replies of nodes (cards) and notices (lifecycle changes, command output, warnings).
 */
import type { KeyboardEvent, ReactNode } from "react";
import type { JobInfo } from "../api";
import { cancelJob, canOpenJob, fmtDuration, isActive, jobStatus, pulseOf, useTick } from "../jobs";

export type Role = "user" | "hub" | "node" | "claude";

const time = (at?: number | string) => {
	if (at === undefined) return undefined;
	const d = new Date(at);
	return Number.isNaN(d.getTime()) ? undefined : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
};

/** One turn of one speaker: a role label on top, then the content. */
export function Turn({ role, label, at, children, live, continued }: { role: Role; label: string; at?: number | string; children: ReactNode; live?: boolean; continued?: boolean }) {
	const t = time(at);
	return (
		<div className={`turn turn-${role}${live ? " live" : ""}${continued ? " continued" : ""}`}>
			{!continued && (
				<div className="turn-head">
					<span className="who">{label}</span>
					{t && <span className="when">{t}</span>}
					{live && <span className="pulse" aria-label="working" />}
				</div>
			)}
			<div className="turn-body">{children}</div>
		</div>
	);
}

export type ToolState = "running" | "queued" | "ok" | "error" | "cancelled";

/** A tool call of the speaker, with its outcome when known. */
/** One tool call as a chip; with `onClick` (a delegation whose conversation can be opened) it is a button. */
export function ToolChip({ label, state, ms, title, onClick }: { label: string; state: ToolState; ms?: number; title?: string; onClick?: () => void }) {
	const icon = state === "running" ? "…" : state === "queued" ? "⋯" : state === "error" ? "✗" : state === "cancelled" ? "–" : "✓";
	const t = title ?? (state === "error" ? "failed" : state === "running" ? "running" : ms !== undefined ? `done in ${(ms / 1000).toFixed(1)} s` : "done");
	if (onClick)
		return (
			<button type="button" className={`chip chip-button tool-${state}`} title={t} onClick={onClick}>
				<span className="chip-icon">{icon}</span>
				{label}
			</button>
		);
	return (
		<span className={`chip tool-${state}`} title={t}>
			<span className="chip-icon">{icon}</span>
			{label}
		</span>
	);
}

export function ToolRow({ children }: { children: ReactNode }) {
	return <div className="tools">{children}</div>;
}

export type NoticeLevel = "info" | "warning" | "error";

/** Something that happened around the conversation: a graph change, a command's output, a warning. */
export function Notice({ level = "info", title, at, children }: { level?: NoticeLevel; title?: string; at?: number; children: ReactNode }) {
	const t = time(at);
	return (
		<div className={`notice notice-${level}`}>
			<span className="notice-icon" aria-label={level}>
				{level === "error" ? "✗" : level === "warning" ? "!" : "i"}
			</span>
			<div className="notice-main">
				{title && <div className="notice-title">{title}</div>}
				<div className="notice-body">{children}</div>
			</div>
			{t ? <span className="when">{t}</span> : <span />}
		</div>
	);
}

/**
 * The pipeline of delegated jobs above the composer (Claude Code and other harnesses): one quiet
 * line per queued or running job, with its place in the queue, its latest activity, and the one way
 * to cancel it. With `onOpenJob`, a row whose harness keeps transcripts opens the job's conversation.
 */
export function JobDock({ jobs, onOpenNode, onOpenJob, hideNode }: { jobs: JobInfo[]; onOpenNode?: (slug: string) => void; onOpenJob?: (job: JobInfo) => void; hideNode?: boolean }) {
	const active = jobs.filter(isActive);
	const now = useTick(active.some((j) => j.state === "running"));
	if (!active.length) return null;
	return (
		<div className="job-dock" aria-label="Delegated jobs">
			{active.map((j) => {
				const p = pulseOf(j, now);
				const label = j.harnessLabel ?? "Claude Code";
				const open = onOpenJob && canOpenJob(j) ? () => onOpenJob(j) : undefined;
				return (
					<div
						key={j.id}
						className={`job job-${j.state}${open ? " job-openable" : ""}`}
						{...(open
							? {
									role: "button",
									tabIndex: 0,
									title: `Open the conversation of ${j.id} (${label})`,
									onClick: open,
									onKeyDown: (e: KeyboardEvent) => {
										if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
											e.preventDefault();
											open();
										}
									},
								}
							: {})}
					>
						<span className={`job-dot ${j.state}`} aria-hidden />
						<span className="job-id">{j.id}</span>
						{j.harness && j.harness !== "claude" && <span className="job-harness">{label}</span>}
						{j.worktree && (
							<span className="job-worktree" title={`Works in worktree ${j.worktree.path} on branch ${j.worktree.branch}`}>
								⑂ worktree
							</span>
						)}
						{hideNode ? null : onOpenNode ? (
							<button className="link job-node" onClick={(e) => (e.stopPropagation(), onOpenNode(j.node))} title={`Open ${j.node}`}>
								{j.node}
							</button>
						) : (
							<span className="job-node">{j.node}</span>
						)}
						<span className="job-state">{p ? fmtDuration(p.elapsed) : jobStatus(j)}</span>
						<span className="job-text ellipsis" title={j.brief}>
							{p ? (j.activity ?? "working") : j.brief}
						</span>
						{p && (
							<span className={`job-quiet${p.silent ? " silent" : ""}`} title={`Time since ${label} last sent anything`}>
								{p.silent ? `quiet ${fmtDuration(p.quiet)}` : `${fmtDuration(p.quiet)} ago`}
							</span>
						)}
						<button className="job-cancel" onClick={(e) => (e.stopPropagation(), void cancelJob(j.id))} title={`Cancel ${j.id}`} aria-label={`Cancel ${j.id}`}>
							×
						</button>
					</div>
				);
			})}
		</div>
	);
}

/** A reply that came back from elsewhere (a node, a Claude Code job): a card with who and what. */
export function ReplyCard({ who, meta, state, onOpen, children }: { who: string; meta?: string; state?: string; onOpen?: () => void; children: ReactNode }) {
	return (
		<details className={`reply-card${state ? ` reply-${state}` : ""}`} open>
			<summary>
				{onOpen ? (
					<button className="link who" onClick={(e) => (e.preventDefault(), onOpen())} title="Open">
						{who}
					</button>
				) : (
					<span className="who">{who}</span>
				)}
				{meta && <span className="muted small ellipsis">{meta}</span>}
			</summary>
			<div className="reply-body">{children}</div>
		</details>
	);
}

/**
 * A running or queued Claude Code job, live: how long it runs, what it does right now, when it was
 * last heard from (and, after a silence, that it is quiet but its process still runs), tool calls so
 * far. Only the dot moves; everything else is what Claude Code actually reported.
 */
export function LiveStrip({ job, jobs }: { job: JobInfo; jobs: JobInfo[] }) {
	// A queued job ticks too: it shows how long the job before it runs.
	const now = useTick(job.state === "running" || job.state === "queued");
	const p = pulseOf(job, now);
	if (job.state === "queued") {
		const before = job.after.length ? jobs.find((x) => x.id === job.after.at(-1)) : undefined;
		const bp = before ? pulseOf(before, now) : undefined;
		return (
			<div className="live-strip queued" role="status">
				<div className="live-main">
					<span className="job-dot queued" aria-hidden />
					<span className="live-state">Queued</span>
					<span className="muted">
						{job.after.length
							? `#${job.position + 1} in this session · waits behind ${job.after.at(-1)}${before ? ` (${jobStatus(before)}${bp ? ` ${fmtDuration(bp.elapsed)}` : ""})` : ""}`
							: "waiting for a free slot (4 Claude Code jobs run at most)"}
					</span>
				</div>
			</div>
		);
	}
	if (!p) return null;
	return (
		<div className={`live-strip${p.silent ? " silent" : ""}`} role="status" aria-live="off">
			<div className="live-main">
				<span className="job-dot running" aria-hidden />
				<span className="live-state">Working</span>
				<span className="live-elapsed">{fmtDuration(p.elapsed)}</span>
				{job.tools > 0 && (
					<span className="muted">
						· {job.tools} tool call{job.tools === 1 ? "" : "s"}
					</span>
				)}
			</div>
			<div className="live-now">{job.activity ?? "working"}</div>
			<div className="live-beat">
				{p.silent
					? `no events for ${fmtDuration(p.quiet)} · the process still runs (long commands can be silent)`
					: `last activity ${fmtDuration(p.quiet)} ago`}
			</div>
		</div>
	);
}
