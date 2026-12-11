import { useCallback, useEffect, useRef, useState } from "react";
import { api, type ContentBlock, type HubMessage, onServer, textOf } from "../api";
import { Markdown } from "./Markdown";

/** One short line per tool call of the hub ("asked offrace", "Claude Code in pi-one"). */
export function describeTool(name: string, args: Record<string, unknown> = {}): string {
	const s = (k: string) => (typeof args[k] === "string" ? (args[k] as string) : "");
	switch (name) {
		case "node_send":
			return `asked ${s("slug")}`;
		case "node_focus":
			return s("slug") ? `opened ${s("slug")}` : "back to the hub";
		case "node_create":
			return `created node "${s("title")}"`;
		case "claude_code":
			return `Claude Code in ${s("node")}`;
		case "graph_undo":
			return "undid a change";
		case "node_restore":
			return `restored ${s("slug")}`;
		default: {
			const first = Object.values(args).find((v) => typeof v === "string") as string | undefined;
			return `${name}${first ? ` · ${first.split("\n")[0]!.slice(0, 60)}` : ""}`;
		}
	}
}

interface Draft {
	text: string;
	thinking: boolean;
	tools: { id: string; label: string; done: boolean; error: boolean }[];
}

interface View {
	title: string;
	lines: string[];
	at: number;
}

export function HubChat({ onOpenNode }: { onOpenNode: (slug: string) => void }) {
	const [messages, setMessages] = useState<HubMessage[]>([]);
	const [draft, setDraft] = useState<Draft>();
	const [busy, setBusy] = useState(false);
	const [views, setViews] = useState<View[]>([]);
	const [input, setInput] = useState("");
	const [error, setError] = useState<string>();
	const [model, setModel] = useState<string>();
	const end = useRef<HTMLDivElement>(null);

	const reload = useCallback(() => {
		api.hubMessages()
			.then((r) => {
				setMessages(r.messages);
				setError(undefined);
			})
			.catch((e: Error) => setError(e.message));
		api.hubState()
			.then((s) => {
				setModel(s.model ? `${s.model.provider}/${s.model.id}` : undefined);
				setBusy(!!s.isStreaming);
			})
			.catch(() => undefined);
	}, []);

	useEffect(() => {
		reload();
		return onServer((m) => {
			if (m.type === "connection" && m.open) reload();
			if (m.type === "gui" && m.event.type === "view") {
				const { title, lines } = m.event;
				setViews((v) => [...v.slice(-4), { title, lines, at: Date.now() }]);
			}
			if (m.type !== "pi") return;
			const r = m.record;
			switch (r.type) {
				case "agent_start":
					setBusy(true);
					setDraft({ text: "", thinking: false, tools: [] });
					break;
				case "thinking":
					setDraft((d) => ({ ...(d ?? { text: "", tools: [] }), thinking: true }));
					break;
				case "text_delta":
					setDraft((d) => ({ ...(d ?? { tools: [] }), thinking: false, text: (d?.text ?? "") + String(r.delta ?? "") }));
					break;
				case "tool_execution_start": {
					let args: Record<string, unknown> = {};
					try {
						args = JSON.parse(String(r.args ?? "{}")) as Record<string, unknown>;
					} catch {
						// shortened
					}
					const label = describeTool(String(r.toolName), args);
					setDraft((d) => ({ ...(d ?? { text: "", thinking: false }), tools: [...(d?.tools ?? []), { id: String(r.toolCallId), label, done: false, error: false }] }));
					break;
				}
				case "tool_execution_end":
					setDraft((d) => d && { ...d, tools: d.tools.map((t) => (t.id === r.toolCallId ? { ...t, done: true, error: !!r.isError } : t)) });
					break;
				case "message_end": {
					const msg = r.message as HubMessage;
					setMessages((ms) => [...ms, msg]);
					if (msg.role === "assistant") setDraft((d) => d && { ...d, text: "", thinking: false });
					break;
				}
				case "agent_settled":
					setBusy(false);
					setDraft(undefined);
					reload();
					break;
			}
		});
	}, [reload]);

	useEffect(() => {
		{ const log = end.current?.parentElement; if (log) log.scrollTop = log.scrollHeight; }
	}, [messages, draft, views]);

	const send = async () => {
		const text = input.trim();
		if (!text) return;
		setInput("");
		try {
			await api.prompt(text, busy ? "followUp" : undefined);
		} catch (e) {
			setError((e as Error).message);
			setInput(text);
		}
	};

	return (
		<div className="chat">
			<div className="chat-head">
				<span className="title">Hub</span>
				{model && <span className="muted small">{model}</span>}
				{busy && <span className="pill working">working</span>}
			</div>
			<div className="chat-log">
				{messages.length === 0 && !draft && <div className="empty">Talk to the hub: it knows all your sessions, asks them, opens them and delegates work.</div>}
				{messages.map((m, i) => (
					<MessageView key={i} m={m} onOpenNode={onOpenNode} />
				))}
				{views.map((v) => (
					<div className="card view" key={v.at}>
						<div className="card-title">{v.title}</div>
						<pre>{v.lines.join("\n")}</pre>
					</div>
				))}
				{draft && (
					<div className="msg assistant">
						{draft.tools.map((t) => (
							<div key={t.id} className={`tool ${t.done ? (t.error ? "error" : "done") : "running"}`}>
								⚙ {t.label}
							</div>
						))}
						{draft.text ? <Markdown text={draft.text} /> : draft.thinking || !draft.tools.length ? <div className="muted thinking">thinking…</div> : null}
					</div>
				)}
				<div ref={end} />
			</div>
			{error && <div className="error-bar">{error}</div>}
			<div className="composer">
				<textarea
					value={input}
					placeholder={busy ? "The hub is working — your message is queued" : "Message the hub (Enter sends, Shift+Enter new line, /commands work too)"}
					onChange={(e) => setInput(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === "Enter" && !e.shiftKey) {
							e.preventDefault();
							void send();
						}
					}}
				/>
				{busy ? (
					<button className="danger" onClick={() => void api.abort()}>
						Stop
					</button>
				) : (
					<button onClick={() => void send()}>Send</button>
				)}
			</div>
		</div>
	);
}

function MessageView({ m, onOpenNode }: { m: HubMessage; onOpenNode: (slug: string) => void }) {
	if (m.role === "user") {
		const text = textOf(m.content);
		return text ? <div className="msg user">{text}</div> : null;
	}
	if (m.role === "assistant") {
		const blocks = Array.isArray(m.content) ? (m.content as ContentBlock[]) : [];
		const tools = blocks.filter((b) => b.type === "toolCall");
		const text = textOf(m.content);
		if (!text && !tools.length && !m.errorMessage) return null;
		return (
			<div className="msg assistant">
				{tools.map((t, i) => (
					<div key={i} className="tool done">
						⚙ {describeTool(t.name ?? "tool", t.arguments)}
					</div>
				))}
				{text && <Markdown text={text} />}
				{m.stopReason === "error" && <div className="error-bar">{m.errorMessage ?? "error"}</div>}
			</div>
		);
	}
	if (m.role === "custom" && m.customType === "hub-node-reply") {
		const slug = String(m.details?.slug ?? "node");
		return (
			<details className="card node-reply" open>
				<summary>
					<button className="link" onClick={() => onOpenNode(slug)}>
						◆ {slug}
					</button>{" "}
					<span className="muted small">{String(m.details?.prompt ?? "").slice(0, 80)}</span>
				</summary>
				<Markdown text={textOf(m.content)} />
			</details>
		);
	}
	return null;
}
