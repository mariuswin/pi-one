/**
 * Chat entry for the VS Code extension's webview (vscode/). The extension writes hubd's base
 * URL and token into data attributes of #root (see webview-host.tsx), opens the files the chat
 * points at and forwards "open this node" from the graph panel; everything
 * else (chat, model picker, dialogs) is the same code as the desktop GUI and talks to hubd
 * directly. The file explorer, search and git come from VS Code around it.
 */
import { StrictMode, useCallback, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { api, type Graph, onServer } from "./api";
import { Dialogs } from "./components/Dialogs";
import { HubChat } from "./components/HubChat";
import { NodeView } from "./components/NodeView";
import { setHostCwd } from "./host";
import "./styles.css";
import "./webview.css";
import { HubBanner, onHost, root, useHubConnection, vscode } from "./webview-host";
import { initZoom } from "./zoom";

function WebviewApp() {
	const saved = (vscode?.getState() as { slug?: string } | undefined)?.slug;
	const [slug, setSlug] = useState<string | undefined>(saved);
	const [graph, setGraph] = useState<Graph>({ nodes: [], edges: [], vaults: [] });

	const open = useCallback((s: string | undefined) => {
		setSlug(s);
		vscode?.setState({ slug: s });
	}, []);
	const loadGraph = useCallback(() => void api.graph().then(setGraph).catch(() => undefined), []);
	const hub = useHubConnection(loadGraph);

	useEffect(
		() =>
			onServer((m) => {
				if (m.type === "graph") loadGraph();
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
			}),
		[loadGraph, open],
	);
	// The graph panel opens a node here (the extension forwards the click).
	useEffect(() => onHost((m) => m.type === "openNode" && open(m.slug ?? undefined)), [open]);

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
			<HubBanner {...hub} />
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
