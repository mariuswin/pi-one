import { type DependencyList, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

/** Within this many pixels of the bottom counts as "at the bottom". */
const NEAR = 64;

/**
 * Stick-to-bottom for a chat log (the scrolling element gets `ref`).
 *
 * While pinned, new content (any change in `deps`) keeps the view at the bottom, before paint, so
 * streaming stays smooth. Scrolling up unpins: from then on nothing moves the view, and `unseen`
 * turns true when content arrives, until the user scrolls back to the bottom (which pins again) or
 * calls `jump` (the "new messages" pill). `pin` is for one's own input; a new `resetKey` (another
 * node or session) starts pinned at the bottom.
 */
export function useStickToBottom<T extends HTMLElement>(deps: DependencyList, resetKey?: unknown) {
	const ref = useRef<T>(null);
	const pinned = useRef(true);
	/** scrollTop after our last look; a smaller one that is not at the bottom = the user scrolled up. */
	const lastTop = useRef(0);
	const [unseen, setUnseen] = useState(false);

	const toBottom = useCallback(() => {
		const el = ref.current;
		if (!el) return;
		el.scrollTop = el.scrollHeight;
		lastTop.current = el.scrollTop;
	}, []);

	const jump = useCallback(() => {
		pinned.current = true;
		setUnseen(false);
		toBottom();
	}, [toBottom]);

	useEffect(() => {
		const el = ref.current;
		if (!el) return;
		const onScroll = () => {
			const top = el.scrollTop;
			const dist = el.scrollHeight - top - el.clientHeight;
			// Content that shrinks clamps scrollTop down but leaves the view at the bottom (dist ≈ 0):
			// that is not the user. Any other move up is.
			if (top < lastTop.current - 1 && dist > 2) pinned.current = false;
			else if (dist <= NEAR) {
				pinned.current = true;
				setUnseen(false);
			}
			lastTop.current = top;
		};
		// A wheel turn upwards unpins at once, even if content grows in the same frame.
		const onWheel = (e: WheelEvent) => {
			if (e.deltaY < 0 && el.scrollHeight > el.clientHeight) pinned.current = false;
		};
		el.addEventListener("scroll", onScroll, { passive: true });
		el.addEventListener("wheel", onWheel, { passive: true });
		return () => {
			el.removeEventListener("scroll", onScroll);
			el.removeEventListener("wheel", onWheel);
		};
	}, []);

	// Another node or session: start pinned at the bottom.
	useLayoutEffect(() => {
		pinned.current = true;
		setUnseen(false);
		toBottom();
	}, [resetKey, toBottom]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: runs on the caller's content deps
	useLayoutEffect(() => {
		if (pinned.current) toBottom();
		else setUnseen(true);
	}, deps);

	return { ref, unseen, jump, pin: jump };
}

/** The floating "new messages" pill; place it as the last child of the scrolling chat log. */
export function NewBelow({ show, onClick }: { show: boolean; onClick: () => void }) {
	if (!show) return null;
	return (
		<div className="chat-new">
			<button onClick={onClick} title="Jump to the latest message">
				new messages ↓
			</button>
		</div>
	);
}
