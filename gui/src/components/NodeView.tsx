import { useCallback, useEffect, useRef, useState } from "react";
import { api, type NodeDetail, onServer, type TranscriptLine } from "../api";
import { type Role, ToolChip, ToolRow, Turn } from "./ChatParts";
import { Markdown } from "./Markdown";

type Sub = "chat" | "claude" | "files" | "info";

interface Live {
	text: string;
	tool?: string;
	error?: string;
}

/** A node: its own conversation, its Claude Code sessions, its Markdown files and its history. */
export function NodeView({ slug, onOpenFile, onOpenNode }: { slug: string; onOpenFile: (path: string) => void; onOpenNode: (slug: string) => void }) {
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
			if (m.type === "graph") reload();
			if (m.type === "gui" && m.event.type === "done" && m.event.slug === slug) reload();
		});
	}, [reload, slug]);

	if (error) return <div className="error-bar">{error}</div>;
	if (!node) return <div className="muted pad">Loading…</div>;
	const claude = node.sessions.filter((s) => s.tool === "claude");
	const canClaude = !node.private;

	return (
		<div className="node">
			<div className="node-head">
				<div>
					<span className="title">{node.title}</span> <span className="muted">{node.slug}</span>
					<span className="pill">{node.kind}</span>
					{node.private && <span className="pill private">private</span>}
					{node.status !== "active" && <span className="pill">{node.status}</span>}
				</div>
				{node.l0 && <div className="muted small">{node.l0}</div>}
				<div className="tabs-inline">
					{(["chat", "claude", "files", "info"] as Sub[])
						.filter((s) => s !== "claude" || canClaude || claude.length)
						.map((s) => (
							<button key={s} className={sub === s ? "active" : ""} onClick={() => setSub(s)}>
								{s === "chat" ? "Session" : s === "claude" ? `Claude Code${claude.length ? ` (${claude.length})` : ""}` : s === "files" ? "Files" : "Info"}
							</button>
						))}
					{node.status !== "active" && <button onClick={() => void api.command(`/restore ${node.slug}`)}>Restore</button>}
				</div>
			</div>
			{sub === "chat" && <NodeChat node={node} reload={reload} />}
			{sub === "claude" && <ClaudePanel node={node} reload={reload} />}
			{sub === "files" && <FilesPanel slug={node.slug} onOpenFile={onOpenFile} />}
			{sub === "info" && <InfoPanel node={node} onOpenNode={onOpenNode} />}
		</div>
	);
}

function Transcript({ lines, live, empty, who }: { lines: TranscriptLine[]; live?: Live; empty: string; who: { role: Role; label: string } }) {
	const end = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const log = end.current?.parentElement;
		if (log) log.scrollTop = log.scrollHeight;
	}, [lines, live]);
	return (
		<div className="chat-log">
			{!lines.length && !live && <div className="empty">{empty}</div>}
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
			<div ref={end} />
		</div>
	);
}

function Composer({ busy, placeholder, onSend, onStop, extra }: { busy: boolean; placeholder: string; onSend: (t: string) => Promise<void>; onStop: () => void; extra?: React.ReactNode }) {
	const [input, setInput] = useState("");
	const [error, setError] = useState<string>();
	const send = async () => {
		const t = input.trim();
		if (!t || busy) return;
		setInput("");
		try {
			await onSend(t);
			setError(undefined);
		} catch (e) {
			setError((e as Error).message);
			setInput(t);
		}
	};
	return (
		<>
			{error && <div className="error-bar">{error}</div>}
			<div className="composer">
				<textarea
					value={input}
					placeholder={placeholder}
					onChange={(e) => setInput(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === "Enter" && !e.shiftKey) {
							e.preventDefault();
							void send();
						}
					}}
				/>
				{extra}
				{busy ? (
					<button className="danger" onClick={onStop}>
						Stop
					</button>
				) : (
					<button onClick={() => void send()}>Send</button>
				)}
			</div>
		</>
	);
}

/** Streams of one target (node or Claude Code) for this node, from the extension's GUI events. */
function useLive(slug: string, target: "node" | "claude", onDone: () => void) {
	const [live, setLive] = useState<Live>();
	const done = useRef(onDone);
	done.current = onDone;
	useEffect(
		() =>
			onServer((m) => {
				if (m.type !== "gui" || m.event.type === "view" || m.event.slug !== slug || m.event.target !== target) return;
				const e = m.event;
				if (e.type === "stream") setLive({ text: e.text, tool: e.tool });
				else {
					setLive(e.error ? { text: "", error: e.error } : undefined);
					done.current();
				}
			}),
		[slug, target],
	);
	return [live, setLive] as const;
}

function NodeChat({ node, reload }: { node: NodeDetail; reload: () => void }) {
	const [live, setLive] = useLive(node.slug, "node", reload);
	const [pending, setPending] = useState<string>();
	useEffect(() => {
		if (!live) setPending(undefined);
	}, [live]);
	const lines = pending ? [...node.transcript, { role: "user" as const, text: pending }] : node.transcript;
	return (
		<div className="chat">
			<Transcript lines={lines} live={live} who={{ role: "node", label: `◆ ${node.slug}` }} empty="No conversation yet. Write the first message." />
			<Composer
				busy={!!live && !live.error}
				placeholder={`Message ${node.slug} directly (its own session; the hub is not involved)`}
				onSend={async (t) => {
					setPending(t);
					setLive({ text: "" });
					await api.command(`/ask ${node.slug} ${t}`);
				}}
				onStop={() => void api.command("/abort-node")}
			/>
		</div>
	);
}

function ClaudePanel({ node, reload }: { node: NodeDetail; reload: () => void }) {
	const sessions = node.sessions.filter((s) => s.tool === "claude");
	const [selected, setSelected] = useState<string | undefined>(sessions[0]?.path);
	const [lines, setLines] = useState<TranscriptLine[]>([]);
	const [fresh, setFresh] = useState(false);
	const [pending, setPending] = useState<string>();
	const load = useCallback((path?: string) => {
		if (!path) return setLines([]);
		api.transcript(path)
			.then((t) => setLines(t.lines))
			.catch(() => setLines([]));
	}, []);
	const [live, setLive] = useLive(node.slug, "claude", () => {
		setPending(undefined);
		reload();
	});
	useEffect(() => {
		if (!selected && sessions[0]) setSelected(sessions[0].path);
	}, [sessions, selected]);
	// After a run, the newest session is the one that ran.
	useEffect(() => {
		if (!live && sessions[0] && sessions[0].path !== selected) setSelected(sessions[0].path);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [node]);
	useEffect(() => load(selected), [selected, load, node]);

	if (node.private) return <div className="pad muted">This node is private: Claude Code (an external model) is not used for it.</div>;
	return (
		<div className="claude">
			<div className="session-bar">
				<select value={selected ?? ""} onChange={(e) => setSelected(e.target.value || undefined)}>
					{!sessions.length && <option value="">no Claude Code session yet</option>}
					{sessions.map((s) => (
						<option key={s.path} value={s.path}>
							{(s.updated ?? "").slice(0, 16).replace("T", " ")} · {s.messages} msgs · {(s.title ?? "untitled").slice(0, 60)}
						</option>
					))}
				</select>
				<span className="muted small">Runs headless in {node.cwd ?? "the node folder"}, in the node's sandbox.</span>
			</div>
			<div className="chat">
				<Transcript lines={pending ? [...lines, { role: "user", text: pending }] : lines} live={live} who={{ role: "claude", label: "Claude Code" }} empty="Give Claude Code a task. It continues the newest session unless you tick “new session”." />
				<Composer
					busy={!!live && !live.error}
					placeholder="Brief for Claude Code: goal, context, what done means"
					onSend={async (t) => {
						setPending(t);
						setLive({ text: "" });
						await api.command(`/claude ${node.slug} ${fresh ? "--new " : ""}${t}`);
					}}
					onStop={() => void api.command("/abort-node")}
					extra={
						<label className="check">
							<input type="checkbox" checked={fresh} onChange={(e) => setFresh(e.target.checked)} /> new session
						</label>
					}
				/>
			</div>
		</div>
	);
}

function FilesPanel({ slug, onOpenFile }: { slug: string; onOpenFile: (path: string) => void }) {
	const [data, setData] = useState<{ root: string | null; files: { path: string; rel: string; mtime: string }[] }>();
	const [filter, setFilter] = useState("");
	useEffect(() => {
		api.nodeFiles(slug).then(setData).catch(() => setData({ root: null, files: [] }));
	}, [slug]);
	if (!data) return <div className="pad muted">Loading…</div>;
	if (!data.root) return <div className="pad muted">This node has no folder of its own.</div>;
	const f = filter.toLowerCase();
	return (
		<div className="files pad">
			<div className="files-bar">
				<input className="search" placeholder="Filter…" value={filter} onChange={(e) => setFilter(e.target.value)} />
				<button
					onClick={() => {
						const name = window.prompt("New note (path below the node folder):", "notes/new-note.md");
						if (name) onOpenFile(`${data.root}/${name.replace(/^\/+/, "").replace(/(\.md)?$/, ".md")}`);
					}}
				>
					New note
				</button>
			</div>
			<div className="muted small">{data.root}</div>
			{data.files
				.filter((x) => !f || x.rel.toLowerCase().includes(f))
				.map((x) => (
					<div key={x.path} className="file-row" onClick={() => onOpenFile(x.path)}>
						<span>📄 {x.rel}</span>
						<span className="muted small">{x.mtime.slice(0, 10)}</span>
					</div>
				))}
			{!data.files.length && <div className="muted">No Markdown files.</div>}
		</div>
	);
}

function InfoPanel({ node, onOpenNode }: { node: NodeDetail; onOpenNode: (slug: string) => void }) {
	const [past, setPast] = useState<{ title: string; tool: string; lines: TranscriptLine[] }>();
	return (
		<div className="info pad">
			<dl>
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
			<h4>Sessions</h4>
			{node.sessions.map((s) => (
				<div key={s.path} className="file-row" onClick={() => api.transcript(s.path).then((t) => setPast({ title: s.title ?? s.path, tool: s.tool, lines: t.lines }))}>
					<span>
						{s.tool === "claude" ? "CC" : "pi"} · {s.title ?? "untitled"}
					</span>
					<span className="muted small">
						{(s.updated ?? "").slice(0, 10)} · {s.messages} msgs
					</span>
				</div>
			))}
			{!node.sessions.length && <div className="muted">Only the live session.</div>}
			<h4>Changes by the session management</h4>
			{node.changes.map((c) => (
				<div key={c.id} className="change">
					<span className={c.undone ? "muted strike" : ""}>
						{c.at.slice(0, 16).replace("T", " ")} · {c.text}
					</span>
					{!c.undone && <button onClick={() => void api.command(`/undo ${c.id}`)}>Undo</button>}
				</div>
			))}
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
