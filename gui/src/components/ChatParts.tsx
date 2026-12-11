/**
 * Building blocks of the chat transcripts (hub chat and node sessions), so every role looks the
 * same everywhere: who speaks (role label + colour), tool activity (chips with their outcome),
 * replies of nodes (cards) and notices (lifecycle changes, command output, warnings).
 */
import type { ReactNode } from "react";
import type { JobInfo } from "../api";
import { cancelJob, isActive, jobStatus } from "../jobs";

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
export function ToolChip({ label, state, ms, title }: { label: string; state: ToolState; ms?: number; title?: string }) {
	const icon = state === "running" ? "…" : state === "queued" ? "⋯" : state === "error" ? "✗" : state === "cancelled" ? "–" : "✓";
	return (
		<span className={`chip tool-${state}`} title={title ?? (state === "error" ? "failed" : state === "running" ? "running" : ms !== undefined ? `done in ${(ms / 1000).toFixed(1)} s` : "done")}>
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
 * The Claude Code pipeline above the composer: one quiet line per queued or running job, with its
 * place in the queue, its latest activity, and the one way to cancel it.
 */
export function JobDock({ jobs, onOpenNode, hideNode }: { jobs: JobInfo[]; onOpenNode?: (slug: string) => void; hideNode?: boolean }) {
	const active = jobs.filter(isActive);
	if (!active.length) return null;
	return (
		<div className="job-dock" aria-label="Claude Code jobs">
			{active.map((j) => {
				const last = j.progress.split("\n").at(-1) ?? "";
				return (
					<div key={j.id} className={`job job-${j.state}`}>
						<span className={`job-dot ${j.state}`} aria-hidden />
						<span className="job-id">{j.id}</span>
						{hideNode ? null : onOpenNode ? (
							<button className="link job-node" onClick={() => onOpenNode(j.node)} title={`Open ${j.node}`}>
								{j.node}
							</button>
						) : (
							<span className="job-node">{j.node}</span>
						)}
						<span className="job-state">{jobStatus(j)}</span>
						<span className="job-text ellipsis" title={j.brief}>
							{j.state === "running" && last ? last : j.brief}
						</span>
						<button className="job-cancel" onClick={() => void cancelJob(j.id)} title={`Cancel ${j.id}`} aria-label={`Cancel ${j.id}`}>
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
