import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, type HarnessInfo, type JobInfo, type NodeDetail, onServer, type SessionRef, type TranscriptLine } from "../api";
import { isActive, type JobFocus, jobStatus, useHarnesses, useJobFocus, useJobs } from "../jobs";
import { JobDock, LiveStrip, type Role, ToolChip, ToolRow, Turn } from "./ChatParts";
import { Composer } from "./Composer";
import { Markdown } from "./Markdown";
import { ModelPicker } from "./ModelPicker";
import { NewBelow, useStickToBottom } from "../stick";

/** "claude": the Agents tab (Claude Code and the other harnesses; the name stays for saved state). */
type Sub = "chat" | "claude" | "info";

interface Live {
	text: string;
	tool?: string;
	error?: string;
}

/**
 * A node: its own conversation, the sessions and jobs of its coding agents (Claude Code and other
 * harnesses), and its details. Its Markdown files are in Docs. A job opened elsewhere (openJob in
 * jobs.ts) switches to the Agents tab on that job's session.
 */
export function NodeView({ slug, onOpenNode }: { slug: string; onOpenNode: (slug: string) => void }) {
	const [node, setNode] = useState<NodeDetail>();
	const [error, setError] = useState<string>();
	const [sub, setSub] = useState<Sub>("chat");
	const [focus, setFocus] = useState<JobFocus>();
	const harnesses = useHarnesses();

	const reload = useCallback(() => {
		api.node(slug)
			.then((n) => {
				setNode(n);
				setError(undefined);
			})
			.catch((e: Error) => setError(e.message));
	}, [slug]);

	// A job clicked in the hub chat (or a job list): show its conversation.
	useJobFocus(slug, (f) => {
		setSub("claude");
		setFocus({ ...f });
		reload();
	});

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
	const agentSessions = node.sessions.filter((s) => s.tool !== "pi");
	// Private nodes only get local harnesses (and show past agent sessions).
	const usable = harnesses.filter((h) => !node.private || !h.external);
	const tabs: [Sub, string][] = [
		["chat", "Session"],
		...(usable.length || agentSessions.length ? [["claude", harnesses.length > 1 ? "Agents" : "Claude Code"] as [Sub, string]] : []),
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
			{sub === "claude" && <AgentPanel node={node} reload={reload} harnesses={harnesses} focus={focus} />}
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

/** How a session is selected: its id, or its file for a harness that reports none. */
const keyOf = (s: SessionRef) => s.sessionId ?? s.path;

/**
 * A coding agent in the node's folder (Claude Code or another harness): one session at a time in
 * view (the newest by default, a new one, or the one of a job opened from elsewhere), its
 * transcript, and the jobs that run or wait in it. Briefs never block: they queue behind the
 * session's running job. Jobs are cancelled from the job list above the composer; a row there
 * shows that job's session.
 */
function AgentPanel({ node, reload, harnesses, focus }: { node: NodeDetail; reload: () => void; harnesses: HarnessInfo[]; focus?: JobFocus }) {
	const [harness, setHarness] = useState(focus?.harness ?? harnesses.find((h) => !node.private || !h.external)?.id ?? "claude");
	const h: HarnessInfo = harnesses.find((x) => x.id === harness) ?? { id: harness, label: harness === "claude" ? "Claude Code" : harness, external: true, canResume: true, missing: null };
	const sessions = useMemo(() => node.sessions.filter((s) => s.tool === harness), [node.sessions, harness]);
	const [selected, setSelected] = useState<string>(focus?.sessionId ?? (focus ? NEW : sessions[0] ? keyOf(sessions[0]) : NEW));
	const [lines, setLines] = useState<TranscriptLine[]>([]);
	/** A job whose session the view follows: sent with "New session", or opened from elsewhere before its session is listed. */
	const [follow, setFollow] = useState<string | undefined>(focus?.jobId);
	const [worktree, setWorktree] = useState(false);
	const [sent, setSent] = useState(0);
	const all = useJobs();
	const jobs = useMemo(() => all.filter((j) => j.node === node.slug && (j.harness ?? "claude") === harness), [all, node.slug, harness]);
	const session = sessions.find((s) => keyOf(s) === selected);
	const path = session?.path;

	// A job opened from elsewhere (another click while this panel is open).
	useEffect(() => {
		if (!focus) return;
		setHarness(focus.harness);
		setSelected(focus.sessionId ?? NEW);
		setFollow(focus.jobId);
	}, [focus]);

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

	// Follow a job into its session once the session is listed (by its id, or by its transcript file).
	useEffect(() => {
		const j = follow ? all.find((x) => x.id === follow) : undefined;
		if (!j) return;
		const target = sessions.find((s) => (j.sessionId && s.sessionId === j.sessionId) || (j.transcript && s.path === j.transcript));
		if (target) {
			setSelected(keyOf(target));
			setFollow(undefined);
		} else if (j.transcript || j.sessionId) reload();
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [all, follow, sessions]);

	const picker =
		harnesses.length > 1 ? (
			<select
				value={harness}
				aria-label="Coding agent"
				onChange={(e) => {
					setHarness(e.target.value);
					setSelected(NEW);
					setFollow(undefined);
				}}
			>
				{harnesses.map((x) => (
					<option key={x.id} value={x.id} disabled={node.private && x.external}>
						{x.label}
						{x.missing ? " (not installed)" : ""}
					</option>
				))}
			</select>
		) : null;

	if (node.private && h.external && !sessions.length)
		return (
			<div className="pad muted">
				{picker}
				<p>This node is private: {h.label} (an external model) is not used for it.</p>
			</div>
		);
	const inSelected = (j: JobInfo) =>
		selected === NEW ? (!j.sessionId && !(j.transcript && sessions.some((s) => s.path === j.transcript))) || j.id === follow : j.sessionId === selected || (!!path && j.transcript === path);
	const here = jobs.filter((j) => isActive(j) && inSelected(j));
	// Continue exactly the session in view; a harness without resume (or a session without id) starts a new one.
	const fresh = selected === NEW || !h.canResume || !session?.sessionId;
	const target = fresh ? `--new ${worktree && node.cwd ? "--worktree " : ""}` : `--session ${session.sessionId} `;
	const command = (t: string) => (harness === "claude" ? `/claude ${node.slug} ${target}${t}` : `/delegate ${harness} ${node.slug} ${target}${t}`);
	return (
		<div className="claude">
			<div className="session-bar">
				{picker}
				<select value={selected} onChange={(e) => (setSelected(e.target.value), setFollow(undefined))} aria-label={`${h.label} session`}>
					<option value={NEW}>New session</option>
					{selected !== NEW && !session && <option value={selected}>session {selected.slice(0, 8)}…</option>}
					{sessions.map((s) => (
						<option key={s.path} value={keyOf(s)}>
							{(s.updated ?? "").slice(0, 16).replace("T", " ")} · {s.worktree ? "⑂ " : ""}
							{(s.title ?? "untitled").slice(0, 60)}
						</option>
					))}
				</select>
				{fresh && node.cwd && (
					<label className="small" title="Work in a new git worktree of the node's repository, on its own branch, so parallel jobs do not touch each other's files or the node's folder">
						<input type="checkbox" checked={worktree} onChange={(e) => setWorktree(e.target.checked)} /> own worktree
					</label>
				)}
				{session?.worktree && <span className="muted small" title="This session works in a git worktree">⑂ {session.worktree}</span>}
				{h.missing && <span className="muted small">{h.missing}</span>}
			</div>
			<div className="chat">
				<Transcript
					lines={lines}
					resetKey={`${node.slug} ${harness} ${selected}`}
					sent={sent}
					who={{ role: "claude", label: h.label }}
					empty={`${h.label} works headless in ${node.cwd ?? "the node folder"}, in the node's sandbox. Give it a brief.`}
					tail={here.length ? here.map((j) => <JobTurns key={j.id} job={j} jobs={jobs} />) : undefined}
				/>
				<Composer
					busy={false}
					placeholder={fresh ? `Brief for a new ${h.label} session` : `Brief for ${h.label} (queues behind a running job)`}
					onSend={async (t) => {
						setSent((n) => n + 1);
						const before = new Set(all.map((j) => j.id));
						await api.command(command(t));
						if (fresh) {
							// The new job shows up with the next job list; follow it into its session.
							const wait = onServer((m) => {
								if (m.type !== "gui" || m.event.type !== "jobs") return;
								const j = m.event.jobs.find((x) => !before.has(x.id) && x.node === node.slug && (x.harness ?? "claude") === harness);
								if (j) {
									setSelected(NEW);
									setFollow(j.id);
									wait();
								}
							});
							setTimeout(wait, 5000);
						}
					}}
					onStop={() => undefined}
					above={
						<JobDock
							jobs={jobs}
							hideNode
							onOpenJob={(j) => {
								setSelected(j.sessionId ?? NEW);
								setFollow(j.id);
							}}
						/>
					}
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
			<Turn role="claude" label={job.harnessLabel ?? "Claude Code"} live={job.state === "running"}>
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
						{s.tool === "claude" ? "Claude Code" : s.tool === "pi" ? "pi" : s.tool} · {s.title ?? "untitled"}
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
							<Transcript lines={past.lines} who={{ role: past.tool === "pi" ? "node" : "claude", label: past.tool === "pi" ? `◆ ${node.slug}` : past.tool === "claude" ? "Claude Code" : past.tool }} empty="Empty." />
						</div>
						<button onClick={() => setPast(undefined)}>Close</button>
					</div>
				</div>
			)}
		</div>
	);
}
