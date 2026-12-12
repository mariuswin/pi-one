import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, type JobInfo, type NodeDetail, onServer, type TranscriptLine } from "../api";
import { isActive, jobStatus, useJobs } from "../jobs";
import { JobDock, LiveStrip, type Role, ToolChip, ToolRow, Turn } from "./ChatParts";
import { Composer } from "./Composer";
import { Markdown } from "./Markdown";
import { ModelPicker } from "./ModelPicker";
import { NewBelow, useStickToBottom } from "../stick";

type Sub = "chat" | "claude" | "info";

interface Live {
	text: string;
	tool?: string;
	error?: string;
}

/** A node: its own conversation, its Claude Code sessions and jobs, and its details. Its Markdown files are in Docs. */
export function NodeView({ slug, onOpenNode }: { slug: string; onOpenNode: (slug: string) => void }) {
	const [node, setNode] = useState<NodeDetail>();
	const [error, setError] = useState<string>();
	const [sub, setSub] = useState<Sub>("chat");

	const reload = useCallback(() => {
		api.node(slug)
			.then((n) => {
				setNode(n);
				setError(undefined);
			})
			.catch((e: Error) => setError(e.message));
	}, [slug]);

	useEffect(() => {
		reload();
		return onServer((m) => {
			// A reconnect (hubd back) clears a failed load ("Failed to fetch") as well.
			if (m.type === "graph" || (m.type === "connection" && m.open)) reload();
			if (m.type === "gui" && m.event.type === "done" && m.event.slug === slug) reload();
		});
	}, [reload, slug]);

	if (error) return <div className="error-bar">{error}</div>;
	if (!node) return <div className="muted pad">Loading…</div>;
	const claude = node.sessions.filter((s) => s.tool === "claude");
	const tabs: [Sub, string][] = [
		["chat", "Session"],
		...(!node.private || claude.length ? [["claude", "Claude Code"] as [Sub, string]] : []),
		["info", "Info"],
	];

	return (
		<div className="node">
			<div className="node-head">
				<div className="node-title">
					<span className="title">{node.title}</span>
					{node.private && (
						<span className="lock" title="private: only your private model">
							🔒
						</span>
					)}
					<span className="muted small">{[node.slug !== node.title.toLowerCase() ? node.slug : "", node.status !== "active" ? node.status : ""].filter(Boolean).join(" · ")}</span>
				</div>
				{node.l0 && <div className="muted small node-l0">{node.l0}</div>}
				<div className="subtabs" role="tablist">
					{tabs.map(([s, label]) => (
						<button key={s} role="tab" aria-selected={sub === s} className={sub === s ? "active" : ""} onClick={() => setSub(s)}>
							{label}
						</button>
					))}
				</div>
			</div>
			{sub === "chat" && <NodeChat node={node} reload={reload} />}
			{sub === "claude" && <ClaudePanel node={node} reload={reload} onOpenNode={onOpenNode} />}
			{sub === "info" && <InfoPanel node={node} onOpenNode={onOpenNode} />}
		</div>
	);
}

/**
 * A conversation that sticks to the bottom while you are there (see stick.tsx). `resetKey`: another
 * node or session starts at the bottom again.
 */
function Transcript({
	lines,
	live,
	empty,
	who,
	tail,
	resetKey,
	sent,
}: {
	lines: TranscriptLine[];
	live?: Live;
	empty: string;
	who: { role: Role; label: string };
	tail?: ReactNode;
	resetKey?: string;
	/** Counts the user's own sends: each one pins the view to the bottom again. */
	sent?: number;
}) {
	const stick = useStickToBottom<HTMLDivElement>([lines, live, tail], resetKey);
	const { pin } = stick;
	useLayoutEffect(() => {
		if (sent) pin();
	}, [sent, pin]);
	return (
		<div className="chat-log" ref={stick.ref}>
			{!lines.length && !live && !tail && <div className="empty">{empty}</div>}
			{lines.map((l, i) =>
				l.role === "user" ? (
					<Turn key={i} role="user" label="Prompt" at={l.at}>
						<div className="user-text">{l.text}</div>
					</Turn>
				) : (
					<Turn key={i} role={who.role} label={who.label} at={l.at} continued={lines[i - 1]?.role === "assistant"}>
						<Markdown text={l.text} />
					</Turn>
				),
			)}
			{live && (
				<Turn role={who.role} label={who.label} live>
					{live.tool && (
						<ToolRow>
							<ToolChip label={live.tool} state="running" />
						</ToolRow>
					)}
					{live.text ? <Markdown text={live.text} /> : <div className="muted thinking">working…</div>}
					{live.error && <div className="error-bar inline">{live.error}</div>}
				</Turn>
			)}
			{tail}
			<NewBelow show={stick.unseen} onClick={stick.jump} />
		</div>
	);
}

/** The node's own turn as the extension streams it. */
function useLive(slug: string, onDone: () => void) {
	const [live, setLive] = useState<Live>();
	const done = useRef(onDone);
	done.current = onDone;
	useEffect(
		() =>
			onServer((m) => {
				if (m.type !== "gui" || (m.event.type !== "stream" && m.event.type !== "done") || m.event.slug !== slug) return;
				const e = m.event;
				if (e.type === "stream") setLive({ text: e.text, tool: e.tool });
				else {
					setLive(e.error ? { text: "", error: e.error } : undefined);
					done.current();
				}
			}),
		[slug],
	);
	return [live, setLive] as const;
}

function NodeChat({ node, reload }: { node: NodeDetail; reload: () => void }) {
	const [live, setLive] = useLive(node.slug, reload);
	const [pending, setPending] = useState<string>();
	const [sent, setSent] = useState(0);
	useEffect(() => {
		if (!live) setPending(undefined);
	}, [live]);
	const lines = pending ? [...node.transcript, { role: "user" as const, text: pending }] : node.transcript;
	return (
		<div className="chat">
			<Transcript lines={lines} live={live} resetKey={node.slug} sent={sent} who={{ role: "node", label: `◆ ${node.slug}` }} empty="No conversation yet. Write the first message." />
			<Composer
				busy={!!live && !live.error}
				placeholder={`Message ${node.slug} (its own session)`}
				onSend={async (t) => {
					setSent((n) => n + 1);
					setPending(t);
					setLive({ text: "" });
					await api.command(`/ask ${node.slug} ${t}`);
				}}
				onStop={() => void api.command("/abort-node")}
				extra={<ModelPicker node={node} />}
			/>
		</div>
	);
}

const NEW = "";

/**
 * Claude Code in the node's folder: one session at a time in view (the newest by default, or a
 * new one), its transcript, and the jobs that run or wait in it. Briefs never block: they queue
 * behind the session's running job. Jobs are cancelled from the job list above the composer.
 */
function ClaudePanel({ node, reload, onOpenNode }: { node: NodeDetail; reload: () => void; onOpenNode: (slug: string) => void }) {
	const sessions = node.sessions.filter((s) => s.tool === "claude");
	const [selected, setSelected] = useState<string>(sessions[0]?.sessionId ?? NEW);
	const [lines, setLines] = useState<TranscriptLine[]>([]);
	/** A job sent with "New session": the view follows it into the session it creates. */
	const [follow, setFollow] = useState<string>();
	const [sent, setSent] = useState(0);
	const all = useJobs();
	const jobs = useMemo(() => all.filter((j) => j.node === node.slug), [all, node.slug]);
	const path = sessions.find((s) => s.sessionId === selected)?.path;

	const load = useCallback(() => {
		if (!path) return setLines([]);
		api.transcript(path)
			.then((t) => setLines(t.lines))
			.catch(() => setLines([]));
	}, [path]);
	useEffect(load, [load]);

	// A job that ended changed its session file: read it again (and the session list).
	const ended = jobs.filter((j) => !isActive(j)).map((j) => j.id).join();
	useEffect(() => {
		if (!ended) return;
		load();
		reload();
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [ended]);

	useEffect(() => {
		const j = follow ? all.find((x) => x.id === follow) : undefined;
		if (j?.sessionId && sessions.some((s) => s.sessionId === j.sessionId)) {
			setSelected(j.sessionId);
			setFollow(undefined);
		}
	}, [all, follow, sessions]);

	if (node.private) return <div className="pad muted">This node is private: Claude Code (an external model) is not used for it.</div>;
	const here = jobs.filter((j) => isActive(j) && (selected === NEW ? !j.sessionId || j.id === follow : j.sessionId === selected));
	return (
		<div className="claude">
			<div className="session-bar">
				<select value={selected} onChange={(e) => setSelected(e.target.value)} aria-label="Claude Code session">
					<option value={NEW}>New session</option>
					{sessions.map((s) => (
						<option key={s.path} value={s.sessionId ?? s.path}>
							{(s.updated ?? "").slice(0, 16).replace("T", " ")} · {(s.title ?? "untitled").slice(0, 60)}
						</option>
					))}
				</select>
			</div>
			<div className="chat">
				<Transcript
					lines={lines}
					resetKey={`${node.slug} ${selected}`}
					sent={sent}
					who={{ role: "claude", label: "Claude Code" }}
					empty={`Claude Code works headless in ${node.cwd ?? "the node folder"}, in the node's sandbox. Give it a brief.`}
					tail={here.length ? here.map((j) => <JobTurns key={j.id} job={j} jobs={jobs} />) : undefined}
				/>
				<Composer
					busy={false}
					placeholder={selected === NEW ? "Brief for a new Claude Code session" : "Brief for Claude Code (queues behind a running job)"}
					onSend={async (t) => {
						setSent((n) => n + 1);
						const before = new Set(all.map((j) => j.id));
						await api.command(`/claude ${node.slug} ${selected === NEW ? "--new " : ""}${t}`);
						if (selected === NEW) {
							// The new job shows up with the next job list; follow it into its session.
							const wait = onServer((m) => {
								if (m.type !== "gui" || m.event.type !== "jobs") return;
								const j = m.event.jobs.find((x) => !before.has(x.id) && x.node === node.slug);
								if (j) {
									setFollow(j.id);
									wait();
								}
							});
							setTimeout(wait, 5000);
						}
					}}
					onStop={() => undefined}
					above={<JobDock jobs={jobs} hideNode />}
				/>
			</div>
		</div>
	);
}

/** A job in the transcript: its whole prompt, then its live activity or its place in the queue. */
function JobTurns({ job, jobs }: { job: JobInfo; jobs: JobInfo[] }) {
	// What it did so far, below what it does now (the newest line is the strip's "now").
	const lines = job.progress ? job.progress.split("\n").slice(-5) : [];
	return (
		<>
			<Turn role="user" label="Prompt">
				<div className="user-text">{job.prompt ?? job.brief}</div>
			</Turn>
			<Turn role="claude" label="Claude Code" live={job.state === "running"}>
				<LiveStrip job={job} jobs={jobs} />
				{job.state === "running" && lines.length > 0 && <div className="job-progress">{lines.join("\n")}</div>}
			</Turn>
		</>
	);
}

function InfoPanel({ node, onOpenNode }: { node: NodeDetail; onOpenNode: (slug: string) => void }) {
	const [past, setPast] = useState<{ title: string; tool: string; lines: TranscriptLine[] }>();
	return (
		<div className="info pad">
			<dl>
				<dt>Kind</dt>
				<dd>{node.kind}</dd>
				<dt>Status</dt>
				<dd>
					{node.status}
					{node.status !== "active" && (
						<>
							{" · "}
							<button className="link" onClick={() => void api.command(`/restore ${node.slug}`)}>
								restore
							</button>
						</>
					)}
				</dd>
				<dt>Folder</dt>
				<dd>{node.cwd ?? "—"}</dd>
				{node.parent && (
					<>
						<dt>Parent</dt>
						<dd>
							<button className="link" onClick={() => onOpenNode(node.parent!)}>
								{node.parent}
							</button>
						</dd>
					</>
				)}
				{node.children.length > 0 && (
					<>
						<dt>Children</dt>
						<dd>
							{node.children.map((c) => (
								<button key={c} className="link" onClick={() => onOpenNode(c)}>
									{c}
								</button>
							))}
						</dd>
					</>
				)}
				<dt>Context</dt>
				<dd>{node.tokens ? `${Math.round(node.tokens / 1000)}k tokens` : "—"}</dd>
			</dl>
			{node.l1 && (
				<>
					<h4>Summary</h4>
					<Markdown text={node.l1} />
				</>
			)}
			{node.brief && (
				<details>
					<summary>Brief for the next session</summary>
					<Markdown text={node.brief} />
				</details>
			)}
			<h4>Past sessions</h4>
			{node.sessions.map((s) => (
				<button key={s.path} className="row-button" onClick={() => api.transcript(s.path).then((t) => setPast({ title: s.title ?? s.path, tool: s.tool, lines: t.lines }))}>
					<span>
						{s.tool === "claude" ? "Claude Code" : "pi"} · {s.title ?? "untitled"}
					</span>
					<span className="muted small">
						{(s.updated ?? "").slice(0, 10)} · {s.messages} msgs
					</span>
				</button>
			))}
			{!node.sessions.length && <div className="muted">Only the live session.</div>}
			<h4>Changes by the session management</h4>
			{node.changes.map((c) => (
				<div key={c.id} className={`change-line${c.undone ? " muted strike" : ""}`}>
					<span className="muted small">{c.at.slice(0, 16).replace("T", " ")}</span> {c.text}
				</div>
			))}
			{node.changes.length > 0 && <div className="muted small">Undo is in Changes.</div>}
			{!node.changes.length && <div className="muted">None.</div>}
			{past && (
				<div className="modal" onClick={() => setPast(undefined)}>
					<div className="modal-box wide" onClick={(e) => e.stopPropagation()}>
						<div className="card-title">{past.title}</div>
						<div className="modal-scroll">
							<Transcript lines={past.lines} who={{ role: past.tool === "claude" ? "claude" : "node", label: past.tool === "claude" ? "Claude Code" : `◆ ${node.slug}` }} empty="Empty." />
						</div>
						<button onClick={() => setPast(undefined)}>Close</button>
					</div>
				</div>
			)}
		</div>
	);
}
