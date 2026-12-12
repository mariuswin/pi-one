/**
 * Glue shared by the VS Code webview pages (webview.tsx: chat, graphview.tsx: graph): the VS Code
 * API, hubd's address from #root, the host for opening files, the messages to and from the
 * extension and the banner shown while hubd or the hub's pi is away.
 */
import { useCallback, useEffect, useState } from "react";
import { api, configureApi, connect, onServer } from "./api";
import { setHost } from "./host";

/** The VS Code webview API (acquireVsCodeApi may be called once per page). */
declare function acquireVsCodeApi(): { postMessage(m: unknown): void; getState(): unknown; setState(s: unknown): void };

/** Page → extension. "ready" and "connection" carry the hub this page was built for, so the extension can tell a stale page. */
export type HostMessage =
	| { type: "openFile"; path: string; line?: number; diff?: boolean; cwd?: string | null }
	| { type: "openNode"; slug: string | null }
	| { type: "ready"; base?: string; token?: string }
	| { type: "connection"; open: boolean; base?: string; token?: string }
	| { type: "retry" };

/** Extension → page. */
export type ToPage = { type: "openNode"; slug: string | null };

export const vscode = typeof acquireVsCodeApi === "function" ? acquireVsCodeApi() : undefined;
export const root = document.getElementById("root")!;
const page = { base: root.dataset.hub, token: root.dataset.token };
configureApi({ base: root.dataset.hub ?? "", token: root.dataset.token });
setHost(vscode && { openFile: (path, opts) => post({ type: "openFile", path, ...opts }) });

export function post(m: HostMessage): void {
	vscode?.postMessage(m);
}

/** Messages from the extension. */
export function onHost(fn: (m: ToPage) => void): () => void {
	const h = (e: MessageEvent) => e.data && typeof e.data === "object" && typeof (e.data as ToPage).type === "string" && fn(e.data as ToPage);
	window.addEventListener("message", h);
	return () => window.removeEventListener("message", h);
}

/**
 * Connects to hubd, tells the extension the page is ready and reports lost connections (it
 * rebuilds a page whose hubd is gone or restarted). `onOpen` runs after every (re)connect.
 */
export function useHubConnection(onOpen: () => void) {
	const [online, setOnline] = useState(true);
	const [pi, setPi] = useState<{ running: boolean; error: string | null }>({ running: true, error: null });
	const loadState = useCallback(() => void api.state().then((s) => setPi(s.pi)).catch(() => setOnline(false)), []);
	useEffect(() => {
		connect();
		onOpen();
		loadState();
		post({ type: "ready", ...page });
		return onServer((m) => {
			if (m.type === "connection") {
				setOnline(m.open);
				post({ type: "connection", open: m.open, ...page });
				if (m.open) {
					onOpen();
					loadState();
				}
			}
			if (m.type === "pi_exit") setPi({ running: false, error: `The hub stopped (code ${m.code}).` });
		});
	}, [onOpen, loadState]);
	return { online, pi, setPi, loadState };
}

/** hubd unreachable (Retry asks the extension to look again) or the hub's pi stopped (Start hub). */
export function HubBanner({ online, pi, setPi, loadState }: ReturnType<typeof useHubConnection>) {
	if (online && pi.running) return null;
	return (
		<div className="banner">
			{!online ? "No connection to hubd — reconnecting…" : (pi.error ?? "The hub is not running.")}
			{!online && vscode && (
				<button onClick={() => post({ type: "retry" })} title="Look for the hub again (and start one if none runs)">
					Retry
				</button>
			)}
			{online && !pi.running && <button onClick={() => api.restartPi().then(loadState).catch((e: Error) => setPi({ running: false, error: e.message }))}>Start hub</button>}
		</div>
	);
}
