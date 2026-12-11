import { useEffect, useState } from "react";
import { api, onServer, type UiRequest } from "../api";

interface Toast {
	id: number;
	text: string;
	level: string;
}

/**
 * Dialogs (select, confirm, input) the hub asks for, and its notifications as toasts. The hub chat
 * shows notifications inline, so toasts appear only while another tab is in front (`toasts`).
 */
export function Dialogs({ toasts: showToasts }: { toasts: boolean }) {
	const [queue, setQueue] = useState<UiRequest[]>([]);
	const [toasts, setToasts] = useState<Toast[]>([]);

	useEffect(() => {
		api.state()
			.then((s) => setQueue(s.dialogs))
			.catch(() => undefined);
		let n = 0;
		return onServer((m) => {
			if (m.type === "pi_exit") setQueue([]);
			if (m.type !== "ui") return;
			const r = m.request;
			if (r.method === "notify") {
				const id = ++n;
				setToasts((t) => [...t.slice(-4), { id, text: r.message ?? "", level: r.notifyType ?? "info" }]);
				setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), r.notifyType === "error" ? 12000 : 7000);
			} else setQueue((q) => (q.some((x) => x.id === r.id) ? q : [...q, r]));
		});
	}, []);

	const answer = (r: UiRequest, a: { value?: string; confirmed?: boolean; cancelled?: boolean }) => {
		setQueue((q) => q.filter((x) => x.id !== r.id));
		void api.uiResponse(r.id, a);
	};

	const current = queue[0];
	return (
		<>
			<div className="toasts">
				{showToasts && toasts.map((t) => (
					<div key={t.id} className={`toast ${t.level}`} onClick={() => setToasts((x) => x.filter((y) => y.id !== t.id))}>
						{t.text}
					</div>
				))}
			</div>
			{current && <Dialog key={current.id} r={current} answer={(a) => answer(current, a)} />}
		</>
	);
}

function Dialog({ r, answer }: { r: UiRequest; answer: (a: { value?: string; confirmed?: boolean; cancelled?: boolean }) => void }) {
	const [text, setText] = useState(r.prefill ?? "");
	return (
		<div className="modal">
			<div className="modal-box">
				<div className="card-title">{r.title}</div>
				{r.message && <p className="pre-wrap">{r.message}</p>}
				{r.method === "select" && (
					<div className="options">
						{(r.options ?? []).map((o) => (
							<button key={o} onClick={() => answer({ value: o })}>
								{o}
							</button>
						))}
						<button className="ghost" onClick={() => answer({ cancelled: true })}>
							Cancel
						</button>
					</div>
				)}
				{r.method === "confirm" && (
					<div className="row">
						<button className="primary" onClick={() => answer({ confirmed: true })}>Yes</button>
						<button className="ghost" onClick={() => answer({ confirmed: false })}>
							No
						</button>
					</div>
				)}
				{(r.method === "input" || r.method === "editor") && (
					<>
						{r.method === "input" ? (
							<input autoFocus value={text} placeholder={r.placeholder} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === "Enter" && answer({ value: text })} />
						) : (
							<textarea autoFocus rows={10} value={text} onChange={(e) => setText(e.target.value)} />
						)}
						<div className="row">
							<button className="primary" onClick={() => answer({ value: text })}>OK</button>
							<button className="ghost" onClick={() => answer({ cancelled: true })}>
								Cancel
							</button>
						</div>
					</>
				)}
			</div>
		</div>
	);
}
