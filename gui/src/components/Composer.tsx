import { type ReactNode, useEffect, useRef, useState } from "react";
import { useZoom } from "../zoom";

/**
 * The input at the bottom of a conversation: a rounded card centred on the chat column, with a
 * textarea that grows with its text and the send (or stop) button inside. Enter sends, Shift+Enter
 * starts a new line. With `sendWhileBusy`, messages typed while the other side works are sent too
 * (the hub queues them); the button still offers Stop.
 */
export function Composer({
	busy,
	placeholder,
	onSend,
	onStop,
	extra,
	above,
	sendWhileBusy,
}: {
	busy: boolean;
	placeholder: string;
	onSend: (text: string) => Promise<void>;
	onStop: () => void;
	extra?: ReactNode;
	/** Shown above the input card, in the same column (e.g. the Claude Code jobs). */
	above?: ReactNode;
	sendWhileBusy?: boolean;
}) {
	const [input, setInput] = useState("");
	const [error, setError] = useState<string>();
	const box = useRef<HTMLTextAreaElement>(null);
	const zoom = useZoom();

	// Grow with the text up to a limit (the CSS max-height), then scroll. Measured again when the
	// UI zoom or the window size changes the line height or the wrapping.
	const [width, setWidth] = useState(0);
	useEffect(() => {
		const t = box.current;
		if (!t) return;
		const ro = new ResizeObserver(() => setWidth(t.clientWidth));
		ro.observe(t);
		return () => ro.disconnect();
	}, []);
	useEffect(() => {
		const t = box.current;
		if (!t) return;
		t.style.height = "auto";
		t.style.height = `${t.scrollHeight}px`;
	}, [input, zoom, width]);

	const send = async () => {
		const text = input.trim();
		if (!text || (busy && !sendWhileBusy)) return;
		setInput("");
		try {
			await onSend(text);
			setError(undefined);
		} catch (e) {
			setError((e as Error).message);
			setInput(text);
		}
	};

	return (
		<div className="composer-dock">
			{above}
			{error && <div className="error-bar composer-error">{error}</div>}
			<div className="composer">
				<textarea
					ref={box}
					rows={1}
					value={input}
					placeholder={placeholder}
					onChange={(e) => setInput(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
							e.preventDefault();
							void send();
						}
					}}
				/>
				<div className="composer-row">
					<div className="composer-extra">{extra}</div>
					{busy ? (
						<button className="send stop" onClick={onStop} title="Stop" aria-label="Stop">
							■
						</button>
					) : (
						<button className="send" onClick={() => void send()} disabled={!input.trim()} title="Send (Enter)" aria-label="Send">
							↑
						</button>
					)}
				</div>
			</div>
		</div>
	);
}
