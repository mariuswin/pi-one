import { useCallback, useEffect, useRef, useState } from "react";
import { api, type ContentBlock, type HubMessage, onServer, textOf } from "../api";
import { Notice, type NoticeLevel, ToolChip, ToolRow, type ToolState, Turn } from "./ChatParts";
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

/** The hub's reply while it streams. Its tool calls show in the turn above (they are messages already). */
interface Draft {
	text: string;
	thinking: boolean;
}

/** Things around the conversation that the GUI saw live: command views and notifications. */
interface NoticeItem {
	at: number;
	level: NoticeLevel;
	title?: string;
	text?: string;
	lines?: string[];
}

type Item =
	| { kind: "user"; m: HubMessage; t: number }
	| { kind: "hub"; ms: HubMessage[]; t: number }
	| { kind: "message"; m: HubMessage; t: number }
	| { kind: "notice"; n: NoticeItem; t: number };

const level = (l: unknown): NoticeLevel => (l === "warning" || l === "error" ? l : "info");

/**
 * Turns the hub's messages into speaker turns: consecutive assistant messages and their tool
 * results form one hub turn. Notices are placed by time; messages without a time keep their place.
 */
export function timeline(messages: HubMessage[], notices: NoticeItem[]): Item[] {
	const items: Item[] = [];
	let t = 0;
	for (const m of messages) {
		t = m.timestamp ?? t;
		if (m.role === "assistant" || m.role === "toolResult") {
			const last = items.at(-1);
			if (last?.kind === "hub") last.ms.push(m);
			else items.push({ kind: "hub", ms: [m], t });
		} else if (m.role === "user") items.push({ kind: "user", m, t });
		else items.push({ kind: "message", m, t });
	}
	const out: Item[] = [];
	const pending = [...notices].sort((a, b) => a.at - b.at);
	for (const it of items) {
		while (pending.length && pending[0]!.at < it.t) {
			const n = pending.shift()!;
			out.push({ kind: "notice", n, t: n.at });
		}
		out.push(it);
	}
	for (const n of pending) out.push({ kind: "notice", n, t: n.at });
	return out;
}

export function HubChat({ onOpenNode }: { onOpenNode: (slug: string) => void }) {
	const [messages, setMessages] = useState<HubMessage[]>([]);
	const [draft, setDraft] = useState<Draft>();
	const [busy, setBusy] = useState(false);
	const [notices, setNotices] = useState<NoticeItem[]>([]);
	/** Tool calls that started and have not ended yet. */
	const [running, setRunning] = useState<ReadonlySet<string>>(new Set());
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
				const lv = level(m.event.level);
				setNotices((v) => [...v.slice(-30), { title, lines, level: lv, at: Date.now() }]);
			}
			if (m.type === "ui" && m.request.method === "notify" && m.request.message) {
				const { message, notifyType } = m.request;
				setNotices((v) => [...v.slice(-30), { text: message, level: level(notifyType), at: Date.now() }]);
			}
			if (m.type !== "pi") return;
			const r = m.record;
			switch (r.type) {
				case "agent_start":
					setBusy(true);
					setDraft({ text: "", thinking: false });
					break;
				case "thinking":
					setDraft((d) => ({ text: d?.text ?? "", thinking: true }));
					break;
				case "text_delta":
					setDraft((d) => ({ thinking: false, text: (d?.text ?? "") + String(r.delta ?? "") }));
					break;
				case "tool_execution_start":
					setRunning((s) => new Set(s).add(String(r.toolCallId)));
					break;
				case "tool_execution_end":
					setRunning((s) => {
						const n = new Set(s);
						n.delete(String(r.toolCallId));
						return n;
					});
					break;
				case "message_end": {
					const msg = r.message as HubMessage;
					setMessages((ms) => [...ms, msg]);
					if (msg.role === "assistant") setDraft((d) => d && { text: "", thinking: false });
					break;
				}
				case "agent_settled":
					setBusy(false);
					setDraft(undefined);
					setRunning(new Set());
					reload();
					break;
			}
		});
	}, [reload]);

	useEffect(() => {
		const log = end.current?.parentElement;
		if (log) log.scrollTop = log.scrollHeight;
	}, [messages, draft, notices]);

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

	const items = timeline(messages, notices);
	return (
		<div className="chat">
			<div className="chat-head">
				<span className="title">Hub</span>
				{model && <span className="muted small">{model}</span>}
				{busy && <span className="pill working">working</span>}
			</div>
			<div className="chat-log">
				{messages.length === 0 && !draft && <div className="empty">Talk to the hub: it knows all your sessions, asks them, opens them and delegates work.</div>}
				{items.map((it, i) => (
					<ItemView key={i} it={it} running={running} onOpenNode={onOpenNode} />
				))}
				{draft && (draft.text || !running.size) && (
					<Turn role="hub" label="Hub" live continued={items.at(-1)?.kind === "hub" && messages.at(-1)?.role !== "user"}>
						{draft.text ? <Markdown text={draft.text} /> : <div className="muted thinking">thinking…</div>}
					</Turn>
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
					<button className="primary" onClick={() => void send()}>
						Send
					</button>
				)}
			</div>
		</div>
	);
}

function ItemView({ it, running, onOpenNode }: { it: Item; running: ReadonlySet<string>; onOpenNode: (slug: string) => void }) {
	switch (it.kind) {
		case "user": {
			const text = textOf(it.m.content);
			return text ? (
				<Turn role="user" label="You" at={it.m.timestamp}>
					<div className="user-text">{text}</div>
				</Turn>
			) : null;
		}
		case "hub":
			return <HubTurn ms={it.ms} running={running} />;
		case "notice": {
			const n = it.n;
			return (
				<Notice level={n.level} title={n.title} at={n.at}>
					{n.lines ? <pre>{n.lines.join("\n")}</pre> : <span className="pre-wrap">{n.text}</span>}
				</Notice>
			);
		}
		case "message":
			return <OtherMessage m={it.m} onOpenNode={onOpenNode} />;
	}
}

const toolCalls = (m: HubMessage) => (Array.isArray(m.content) ? (m.content as ContentBlock[]) : []).filter((b) => b.type === "toolCall");

/** One hub turn: per assistant message its tool calls (outcome from pi's tool results, matched by id), then its text. */
function HubTurn({ ms, running }: { ms: HubMessage[]; running: ReadonlySet<string> }) {
	const results = new Map(ms.filter((m) => m.role === "toolResult" && m.toolCallId).map((m) => [m.toolCallId!, m]));
	const shown = ms.filter((m) => m.role === "assistant" && (textOf(m.content) || toolCalls(m).length || m.stopReason === "error"));
	if (!shown.length) return null;
	return (
		<Turn role="hub" label="Hub" at={shown[0]!.timestamp}>
			{shown.map((m, i) => {
				const calls = toolCalls(m);
				const text = textOf(m.content);
				return (
					<div className="turn-part" key={i}>
						{calls.length > 0 && (
							<ToolRow>
								{calls.map((c, j) => {
									const r = c.id ? results.get(c.id) : undefined;
									const state: ToolState = r ? (r.isError ? "error" : "ok") : c.id && running.has(c.id) ? "running" : "ok";
									return <ToolChip key={j} label={describeTool(c.name ?? "tool", c.arguments)} state={state} ms={r?.durationMs} />;
								})}
							</ToolRow>
						)}
						{text && <Markdown text={text} />}
						{m.stopReason === "error" && <div className="error-bar inline">{m.errorMessage ?? "error"}</div>}
					</div>
				);
			})}
		</Turn>
	);
}

function OtherMessage({ m, onOpenNode }: { m: HubMessage; onOpenNode: (slug: string) => void }) {
	if (m.role === "custom" && m.customType === "hub-node-reply") {
		const slug = String(m.details?.slug ?? "node");
		const prompt = String(m.details?.prompt ?? "");
		return (
			<details className="node-reply" open>
				<summary>
					<span className="who">◆ {slug}</span>
					<button className="link" onClick={() => onOpenNode(slug)}>
						open
					</button>
					{prompt && <span className="muted small ellipsis">{prompt.slice(0, 120)}</span>}
				</summary>
				<div className="node-reply-body">
					<Markdown text={textOf(m.content)} />
				</div>
			</details>
		);
	}
	if (m.role === "compactionSummary" || m.role === "branchSummary") {
		return (
			<Notice title="Context" at={m.timestamp}>
				{m.role === "compactionSummary" ? "The earlier conversation was summarized to free context." : "Summary of another branch of this conversation."}
			</Notice>
		);
	}
	if (m.role === "bashExecution" && m.command) {
		return (
			<Notice title="Shell" at={m.timestamp}>
				<code>$ {m.command}</code>
			</Notice>
		);
	}
	if (m.role === "custom" && m.display !== false) {
		const text = textOf(m.content);
		return text ? (
			<Notice title={m.customType} at={m.timestamp}>
				<span className="pre-wrap">{text}</span>
			</Notice>
		) : null;
	}
	return null;
}
