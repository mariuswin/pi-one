/**
 * Chat-only entry for the VS Code extension's webview (vscode/). The extension writes hubd's base
 * URL and token into data attributes of #root and listens for "openFile" messages; everything
 * else (chat, model picker, dialogs) is the same code as the desktop GUI and talks to hubd
 * directly. The file explorer, search and git come from VS Code around it.
 */
import { StrictMode, useCallback, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { api, configureApi, connect, type Graph, onServer } from "./api";
import { Dialogs } from "./components/Dialogs";
import { HubChat } from "./components/HubChat";
import { NodeView } from "./components/NodeView";
import { setHost, setHostCwd } from "./host";
import "./styles.css";
import "./webview.css";
import { initZoom } from "./zoom";

/** The VS Code webview API (acquireVsCodeApi may be called once per page). */
declare function acquireVsCodeApi(): { postMessage(m: unknown): void; getState(): unknown; setState(s: unknown): void };

/** "ready" and "connection" carry the hub this page was built for, so the extension can tell a stale page. */
export type HostMessage =
	| { type: "openFile"; path: string; line?: number; diff?: boolean; cwd?: string | null }
	| { type: "ready"; base?: string; token?: string }
	| { type: "connection"; open: boolean; base?: string; token?: string }
	| { type: "retry" };


const vscode = typeof acquireVsCodeApi === "function" ? acquireVsCodeApi() : undefined;
const root = document.getElementById("root")!;
const page = { base: root.dataset.hub, token: root.dataset.token };
configureApi({ base: root.dataset.hub ?? "", token: root.dataset.token });
setHost(vscode && { openFile: (path, opts) => vscode.postMessage({ type: "openFile", path, ...opts } satisfies HostMessage) });

function WebviewApp() {
	const saved = (vscode?.getState() as { slug?: string } | undefined)?.slug;
	const [slug, setSlug] = useState<string | undefined>(saved);
	const [graph, setGraph] = useState<Graph>({ nodes: [], edges: [], vaults: [] });
	const [pi, setPi] = useState<{ running: boolean; error: string | null }>({ running: true, error: null });
	const [online, setOnline] = useState(true);

	const open = useCallback((s: string | undefined) => {
		setSlug(s);
		vscode?.setState({ slug: s });
	}, []);
	const loadGraph = useCallback(() => void api.graph().then(setGraph).catch(() => undefined), []);
	const loadState = useCallback(() => void api.state().then((s) => setPi(s.pi)).catch(() => setOnline(false)), []);

	useEffect(() => {
		connect();
		loadGraph();
		loadState();
		vscode?.postMessage({ type: "ready", ...page } satisfies HostMessage);
		return onServer((m) => {
			if (m.type === "graph") loadGraph();
			if (m.type === "connection") {
				setOnline(m.open);
				// Lets the extension check whether hubd is gone (and start a new one).
				vscode?.postMessage({ type: "connection", open: m.open, ...page } satisfies HostMessage);
				if (m.open) {
					loadGraph();
					loadState();
				}
			}
			if (m.type === "pi_exit") setPi({ running: false, error: `The hub stopped (code ${m.code}).` });
			// Same as the desktop GUI: the hub handing the conversation to a node opens that node here.
			if (m.type === "pi" && m.record.type === "tool_execution_end" && m.record.toolName === "node_focus") void api.command("/hub").catch(() => undefined);
			if (m.type === "pi" && m.record.type === "tool_execution_start" && m.record.toolName === "node_focus") {
				try {
					const s = (JSON.parse(String(m.record.args)) as { slug?: string }).slug;
					if (s) open(s);
				} catch {
					// ignore
				}
			}
		});
	}, [loadGraph, loadState, open]);

	const nodes = useMemo(
		() => graph.nodes.filter((n) => n.status !== "archived" || n.slug === slug).sort((a, b) => String(b.lastActive ?? "").localeCompare(String(a.lastActive ?? ""))),
		[graph, slug],
	);
	const node = slug ? graph.nodes.find((n) => n.slug === slug) : undefined;
	// Relative paths in the chat belong to the open node's folder.
	useEffect(() => setHostCwd(node?.cwd ?? null), [node?.cwd]);

	return (
		<div className="wv">
			<header className="wv-bar">
				<select className="wv-switch" value={slug ?? ""} aria-label="Conversation" onFocus={loadGraph} onChange={(e) => open(e.target.value || undefined)}>
					<option value="">◆ Hub</option>
					{slug && !node && <option value={slug}>{slug}</option>}
					{nodes.map((n) => (
						<option key={n.id} value={n.slug}>
							{n.private ? "🔒 " : ""}
							{n.title || n.slug}
							{n.status === "dormant" ? " (dormant)" : ""}
						</option>
					))}
				</select>
				{slug && (
					<button className="wv-back" onClick={() => open(undefined)} title="Back to the hub">
						Hub
					</button>
				)}
			</header>
			{(!online || !pi.running) && (
				<div className="banner">
					{!online ? "No connection to hubd — reconnecting…" : (pi.error ?? "The hub is not running.")}
					{!online && vscode && (
						<button onClick={() => vscode.postMessage({ type: "retry" } satisfies HostMessage)} title="Look for the hub again (and start one if none runs)">
							Retry
						</button>
					)}
					{online && !pi.running && (
						<button onClick={() => api.restartPi().then(loadState).catch((e: Error) => setPi({ running: false, error: e.message }))}>Start hub</button>
					)}
				</div>
			)}
			<div className="panes">
				<section className="pane">{slug ? <NodeView key={slug} slug={slug} onOpenNode={open} /> : <HubChat onOpenNode={open} />}</section>
			</div>
			<Dialogs toasts={!!slug} />
		</div>
	);
}

initZoom();
createRoot(root).render(
	<StrictMode>
		<WebviewApp />
	</StrictMode>,
);
