import { useCallback, useEffect, useMemo, useState } from "react";
import { api, connect, type Graph, onServer } from "./api";
import { ChangesView } from "./components/ChangesView";
import { Dialogs } from "./components/Dialogs";
import { GraphView } from "./components/GraphView";
import { HubChat } from "./components/HubChat";
import { DocsView } from "./components/DocsView";
import { DocView } from "./components/DocView";
import { NodeView } from "./components/NodeView";
import { TreeView } from "./components/TreeView";
import { ZoomControl } from "./components/ZoomControl";

type Tab = { id: string; kind: "hub" } | { id: string; kind: "graph" } | { id: string; kind: "changes" } | { id: string; kind: "docs" } | { id: string; kind: "node"; slug: string } | { id: string; kind: "file"; path: string };

const HUB: Tab = { id: "hub", kind: "hub" };

export function App() {
	const [graph, setGraph] = useState<Graph>({ nodes: [], edges: [], vaults: [] });
	const [tabs, setTabs] = useState<Tab[]>([HUB, { id: "graph", kind: "graph" }]);
	const [active, setActive] = useState("hub");
	const [dirty, setDirty] = useState<Set<string>>(new Set());
	const [pi, setPi] = useState<{ running: boolean; error: string | null }>({ running: true, error: null });
	const [online, setOnline] = useState(true);
	const [showArchived, setShowArchived] = useState(false);

	const loadGraph = useCallback(() => {
		api.graph().then(setGraph).catch(() => undefined);
	}, []);
	const loadState = useCallback(() => {
		api.state()
			.then((s) => setPi(s.pi))
			.catch(() => undefined);
	}, []);

	useEffect(() => {
		connect();
		loadGraph();
		loadState();
		return onServer((m) => {
			if (m.type === "graph") loadGraph();
			if (m.type === "connection") {
				setOnline(m.open);
				if (m.open) {
					loadGraph();
					loadState();
				}
			}
			if (m.type === "pi_exit") setPi({ running: false, error: `The hub stopped (code ${m.code}).` });
			// The hub handed the conversation to a node: open its tab instead of rerouting the hub chat.
			if (m.type === "pi" && m.record.type === "tool_execution_end" && m.record.toolName === "node_focus") void api.command("/hub");
			if (m.type === "pi" && m.record.type === "tool_execution_start" && m.record.toolName === "node_focus") {
				try {
					const slug = (JSON.parse(String(m.record.args)) as { slug?: string }).slug;
					if (slug) openNode(slug);
				} catch {
					// ignore
				}
			}
		});
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	const open = useCallback((t: Tab) => {
		setTabs((ts) => (ts.some((x) => x.id === t.id) ? ts : [...ts, t]));
		setActive(t.id);
	}, []);
	const openNode = useCallback((slug: string) => open({ id: `node:${slug}`, kind: "node", slug }), [open]);
	const openFile = useCallback((path: string) => open({ id: `file:${path}`, kind: "file", path }), [open]);
	const close = (id: string) => {
		if (dirty.has(id) && !window.confirm("This file has unsaved changes. Close anyway?")) return;
		setTabs((ts) => {
			const i = ts.findIndex((t) => t.id === id);
			const next = ts.filter((t) => t.id !== id);
			if (active === id) setActive(next[Math.max(0, i - 1)]?.id ?? "hub");
			return next;
		});
	};

	// Nodes open in tabs are left alone by the session management while they are open.
	const openSlugs = useMemo(() => tabs.flatMap((t) => (t.kind === "node" ? [t.slug] : [])).sort().join(" "), [tabs]);
	useEffect(() => {
		if (pi.running) void api.command(`/gui-open ${openSlugs}`.trim()).catch(() => undefined);
	}, [openSlugs, pi.running]);

	const activeSlug = (() => {
		const t = tabs.find((x) => x.id === active);
		return t?.kind === "node" ? t.slug : undefined;
	})();

	const title = (t: Tab) => {
		switch (t.kind) {
			case "hub":
				return "◆ Hub";
			case "graph":
				return "Graph";
			case "changes":
				return "Changes";
			case "docs":
				return "Docs";
			case "node":
				return graph.nodes.find((n) => n.slug === t.slug)?.title ?? t.slug;
			case "file":
				return t.path.split("/").pop() ?? t.path;
		}
	};

	return (
		<div className="app">
			<aside className="sidebar">
				<div className="brand">pi-one</div>
				<div className="side-actions">
					<button onClick={() => setActive("hub")}>Hub</button>
					<button onClick={() => open({ id: "graph", kind: "graph" })}>Graph</button>
					<button onClick={() => open({ id: "docs", kind: "docs" })}>Docs</button>
					<button onClick={() => open({ id: "changes", kind: "changes" })}>Changes</button>
				</div>
				<TreeView graph={graph} onOpen={openNode} active={activeSlug} showArchived={showArchived} />
				<div className="side-foot">
					<label className="check">
						<input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} /> show archived
					</label>
					<ZoomControl />
				</div>
			</aside>
			<main className="main">
				{(!online || !pi.running) && (
					<div className="banner">
						{!online ? "Connection to hubd lost — reconnecting…" : pi.error ?? "The hub is not running."}
						{online && !pi.running && (
							<button
								onClick={() =>
									api
										.restartPi()
										.then(loadState)
										.catch((e: Error) => setPi({ running: false, error: e.message }))
								}
							>
								Start hub
							</button>
						)}
					</div>
				)}
				<nav className="tabbar">
					{tabs.map((t) => (
						<div key={t.id} className={`tab ${t.id === active ? "active" : ""}`} onClick={() => setActive(t.id)} onAuxClick={(e) => e.button === 1 && t.id !== "hub" && close(t.id)}>
							<span>
								{title(t)}
								{dirty.has(t.id) ? " •" : ""}
							</span>
							{t.id !== "hub" && (
								<span
									className="x"
									onClick={(e) => {
										e.stopPropagation();
										close(t.id);
									}}
								>
									×
								</span>
							)}
						</div>
					))}
				</nav>
				<div className="panes">
					{tabs.map((t) => (
						<section key={t.id} className="pane" hidden={t.id !== active}>
							{t.kind === "hub" && <HubChat onOpenNode={openNode} />}
							{t.kind === "graph" && <GraphView graph={graph} onOpen={openNode} showArchived={showArchived} visible={t.id === active} />}
							{t.kind === "changes" && <ChangesView />}
							{t.kind === "docs" && <DocsView graph={graph} onOpenFile={openFile} />}
							{t.kind === "node" && <NodeView slug={t.slug} onOpenFile={openFile} onOpenNode={openNode} />}
							{t.kind === "file" && (
								<DocView
									path={t.path}
									onOpenFile={openFile}
									onDirty={(d) =>
										setDirty((s) => {
											const n = new Set(s);
											if (d) n.add(t.id);
											else n.delete(t.id);
											return n;
										})
									}
								/>
							)}
						</section>
					))}
				</div>
			</main>
			<Dialogs />
		</div>
	);
}
