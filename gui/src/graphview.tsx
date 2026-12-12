/**
 * Graph entry for the VS Code extension's "pi-one: Graph" panel: the desktop GUI's GraphView
 * against the same hubd, live through the same socket ("graph" events, Claude Code jobs).
 * Clicking a node asks the extension to open it in the chat panel.
 */
import { StrictMode, useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { api, type Graph, onServer } from "./api";
import { GraphView } from "./components/GraphView";
import "./styles.css";
import "./webview.css";
import { HubBanner, post, root, useHubConnection } from "./webview-host";
import { initZoom } from "./zoom";

function GraphApp() {
	const [graph, setGraph] = useState<Graph>({ nodes: [], edges: [], vaults: [] });
	const [error, setError] = useState<string>();
	const load = useCallback(
		() =>
			void api
				.graph()
				.then((g) => {
					setGraph(g);
					setError(undefined);
				})
				.catch((e: Error) => setError(e.message)),
		[],
	);
	const hub = useHubConnection(load);
	useEffect(() => onServer((m) => m.type === "graph" && load()), [load]);
	// The panel may be hidden (retainContextWhenHidden): lay out again when it is shown.
	const [shown, setShown] = useState(!document.hidden);
	useEffect(() => {
		const on = () => setShown(!document.hidden);
		document.addEventListener("visibilitychange", on);
		return () => document.removeEventListener("visibilitychange", on);
	}, []);

	return (
		<div className="wv">
			<header className="wv-bar">
				<span className="wv-title">Graph</span>
				<button className="wv-back" onClick={() => post({ type: "openNode", slug: null })} title="Open the hub in the chat panel">
					Hub
				</button>
				{error && <span className="muted small">{error}</span>}
			</header>
			<HubBanner {...hub} />
			<div className="panes">
				<section className="pane">
					<GraphView graph={graph} visible={shown} onOpen={(slug) => post({ type: "openNode", slug })} />
				</section>
			</div>
		</div>
	);
}

initZoom();
createRoot(root).render(
	<StrictMode>
		<GraphApp />
	</StrictMode>,
);
