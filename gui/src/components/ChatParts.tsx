/**
 * Building blocks of the chat transcripts (hub chat and node sessions), so every role looks the
 * same everywhere: who speaks (role label + colour), tool activity (chips with their outcome),
 * replies of nodes (cards) and notices (lifecycle changes, command output, warnings).
 */
import type { ReactNode } from "react";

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

export type ToolState = "running" | "ok" | "error";

/** A tool call of the speaker, with its outcome when known. */
export function ToolChip({ label, state, ms }: { label: string; state: ToolState; ms?: number }) {
	const icon = state === "running" ? "…" : state === "error" ? "✗" : "✓";
	return (
		<span className={`chip tool-${state}`} title={state === "error" ? "failed" : state === "running" ? "running" : ms !== undefined ? `done in ${(ms / 1000).toFixed(1)} s` : "done"}>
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
