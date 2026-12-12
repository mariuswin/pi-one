import { useCallback, useEffect, useState } from "react";
import { api, type ContentBlock, type HubMessage, type JobInfo, onServer, textOf } from "../api";
import { canOpenJob, fmtDuration, jobStatus, openJob, pulseOf, useJobs, useTick } from "../jobs";
import { Composer } from "./Composer";
import { JobDock, Notice, type NoticeLevel, ReplyCard, ToolChip, ToolRow, type ToolState, Turn } from "./ChatParts";
import { Markdown } from "./Markdown";
import { ModelPicker } from "./ModelPicker";
import { NewBelow, useStickToBottom } from "../stick";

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
		case "delegate":
			return `${s("harness") || "agent"} in ${s("node")}`;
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
	const [error, setError] = useState<string>();
	const [model, setModel] = useState<string>();
	const jobs = useJobs();
	const stick = useStickToBottom<HTMLDivElement>([messages, draft, notices]);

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

	const items = timeline(messages, notices);
	return (
		<div className="chat">
			<div className="chat-log" ref={stick.ref}>
				{messages.length === 0 && !draft && <div className="empty">Talk to the hub: it knows all your sessions, asks them, opens them and delegates work.</div>}
				{items.map((it, i) => (
					<ItemView key={i} it={it} running={running} jobs={jobs} onOpenNode={onOpenNode} />
				))}
				{draft && (draft.text || !running.size) && (
					<Turn role="hub" label="Hub" live continued={items.at(-1)?.kind === "hub" && messages.at(-1)?.role !== "user"}>
						{draft.text ? <Markdown text={draft.text} /> : <div className="muted thinking">thinking…</div>}
					</Turn>
				)}
				<NewBelow show={stick.unseen} onClick={stick.jump} />
			</div>
			{error && <div className="error-bar">{error}</div>}
			<Composer
				busy={busy}
				sendWhileBusy
				placeholder={busy ? "Message the hub (it answers after its current reply)" : "Message the hub"}
				onSend={async (text) => {
					stick.pin();
					await api.prompt(text, busy ? "followUp" : undefined);
				}}
				onStop={() => void api.abort()}
				above={<JobDock jobs={jobs} onOpenNode={onOpenNode} onOpenJob={(j) => openJob(j, onOpenNode)} />}
				extra={<ModelPicker hubModel={model} />}
			/>
		</div>
	);
}

function ItemView({ it, running, jobs, onOpenNode }: { it: Item; running: ReadonlySet<string>; jobs: JobInfo[]; onOpenNode: (slug: string) => void }) {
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
			return <HubTurn ms={it.ms} running={running} jobs={jobs} onOpenNode={onOpenNode} />;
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

const BLANK = "\n\n";
const toolCalls = (m: HubMessage) => (Array.isArray(m.content) ? (m.content as ContentBlock[]) : []).filter((b) => b.type === "toolCall");

/** The job a claude_code or delegate call dispatched (from its tool result), with its live state when known. */
function jobOf(r: HubMessage | undefined, jobs: JobInfo[]): JobInfo | undefined {
	const sent = r?.details?.job as JobInfo | undefined;
	return sent ? (jobs.find((j) => j.id === sent.id) ?? sent) : undefined;
}

/** One hub turn: per assistant message its tool calls (outcome from pi's tool results, matched by id), then its text. */
function HubTurn({ ms, running, jobs, onOpenNode }: { ms: HubMessage[]; running: ReadonlySet<string>; jobs: JobInfo[]; onOpenNode: (slug: string) => void }) {
	const results = new Map(ms.filter((m) => m.role === "toolResult" && m.toolCallId).map((m) => [m.toolCallId!, m]));
	const shown = ms.filter((m) => m.role === "assistant" && (textOf(m.content) || toolCalls(m).length || m.stopReason === "error"));
	// Chips of running jobs show their running time; tick only when this turn has one.
	const mine = ms.flatMap((m) => (m.role === "toolResult" ? [jobOf(m, jobs)] : [])).filter((j): j is JobInfo => !!j);
	const now = useTick(mine.some((j) => j.state === "running"));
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
									let state: ToolState = r ? (r.isError ? "error" : "ok") : c.id && running.has(c.id) ? "running" : "ok";
									let label = describeTool(c.name ?? "tool", c.arguments);
									// A delegation is acknowledged at once; the chip follows the job it started.
									const job = (c.name === "claude_code" || c.name === "delegate") && !r?.isError ? jobOf(r, jobs) : undefined;
									if (job) {
										const p = pulseOf(job, now);
										label = `${label} · ${job.id} ${p ? `running ${fmtDuration(p.elapsed)}` : jobStatus(job)}`;
										state = job.state === "running" ? "running" : job.state === "queued" ? "queued" : job.state === "done" ? "ok" : job.state === "aborted" ? "cancelled" : "error";
									}
									// Clicking the delegation opens the job's conversation.
									const open = job && canOpenJob(job) ? () => openJob(job, onOpenNode) : undefined;
									return (
										<ToolChip
											key={j}
											label={label}
											state={state}
											ms={job ? undefined : r?.durationMs}
											title={job ? [job.brief, job.activity, open ? "Click to open its conversation" : undefined].filter(Boolean).join("\n") : undefined}
											onClick={open}
										/>
									);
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
			<ReplyCard who={`◆ ${slug}`} meta={prompt.slice(0, 120)} onOpen={() => onOpenNode(slug)}>
				<Markdown text={textOf(m.content)} />
			</ReplyCard>
		);
	}
	if (m.role === "custom" && m.customType === "hub-claude-result") {
		const d = m.details as unknown as JobInfo | undefined;
		// The message is "header, brief, blank line, answer"; the card shows the answer.
		const body = textOf(m.content).split(BLANK).slice(1).join(BLANK);
		const cost = d?.costUsd !== undefined ? ` · $${d.costUsd.toFixed(2)}` : "";
		const meta = d ? `${d.id} · ${jobStatus(d)} · ${d.tools} tool call${d.tools === 1 ? "" : "s"}${cost} · ${d.brief}` : "";
		return (
			<ReplyCard
				who={`${d?.harnessLabel ?? "Claude Code"} · ${d?.node ?? "?"}`}
				meta={meta}
				state={d?.state}
				onOpen={d ? (canOpenJob(d) ? () => openJob(d, onOpenNode) : () => onOpenNode(d.node)) : undefined}
			>
				<Markdown text={body} />
			</ReplyCard>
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
