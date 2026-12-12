import cytoscape, { type Core, type ElementDefinition } from "cytoscape";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Graph, GraphNode } from "../api";
import { busyNodes, useJobs } from "../jobs";
import { onZoom, uiZoom } from "../zoom";

export const KIND_COLORS: Record<string, string> = {
	coding: "#5b9cf5",
	notes: "#b48cf2",
	tasks: "#f2b84b",
	area: "#57c78b",
	general: "#9aa4b2",
};

/**
 * Obsidian-like force graph of the active and dormant nodes (the sidebar shows the hierarchy and the
 * archived ones). Clicking a node opens it; a double click on the empty canvas fits the view.
 */
export function GraphView({ graph, onOpen, visible: shown }: { graph: Graph; onOpen: (slug: string) => void; visible: boolean }) {
	const box = useRef<HTMLDivElement>(null);
	const cy = useRef<Core | undefined>(undefined);
	const [hover, setHover] = useState<GraphNode>();
	const open = useRef(onOpen);
	open.current = onOpen;
	const busy = busyNodes(useJobs());
	const busyKey = [...busy.running].sort().join(" ");
	const nodesRef = useRef(graph.nodes);
	nodesRef.current = graph.nodes;

	const visible = useMemo(() => graph.nodes.filter((n) => !n.mergedInto && n.status !== "archived"), [graph]);

	const elements = useMemo<ElementDefinition[]>(() => {
		const ids = new Set(visible.map((n) => n.id));
		const out: ElementDefinition[] = visible.map((n) => ({
			data: { id: n.id, label: n.slug, kind: n.kind, size: 18 + Math.min(30, Math.log10(1 + n.tokens) * 6) },
			classes: [n.status, n.private ? "private" : "", n.vault ? "vault" : ""].filter(Boolean).join(" "),
		}));
		for (const n of visible) if (n.parent && ids.has(n.parent)) out.push({ data: { id: `p-${n.id}`, source: n.parent, target: n.id }, classes: "tree" });
		for (const e of graph.edges) if (ids.has(e.from_id) && ids.has(e.to_id)) out.push({ data: { id: `e-${e.from_id}-${e.to_id}-${e.type}`, source: e.from_id, target: e.to_id }, classes: `rel ${e.type}` });
		return out;
	}, [visible, graph.edges]);

	useEffect(() => {
		if (!box.current) return;
		const c = cytoscape({
			container: box.current,
			wheelSensitivity: 0.3,
			minZoom: 0.2,
			maxZoom: 3,
			style: [
				{
					selector: "node",
					style: {
						"background-color": (el: cytoscape.NodeSingular) => KIND_COLORS[el.data("kind") as string] ?? "#9aa4b2",
						label: "data(label)",
						color: "#d8dee9",
						// Labels follow the UI zoom; the graph's own zoom (wheel) stays separate.
						"font-size": () => 11 * uiZoom(),
						"text-valign": "bottom",
						"text-margin-y": () => 4 * uiZoom(),
						width: "data(size)",
						height: "data(size)",
						"border-width": 0,
					},
				},
				{ selector: "node.private", style: { "border-width": 2, "border-color": "#e5a050", "border-style": "dashed" } },
				{ selector: "node.dormant", style: { opacity: 0.45 } },
				{ selector: "node.archived", style: { opacity: 0.25 } },
				{ selector: "node.vault", style: { shape: "round-rectangle" } },
				// Claude Code works in the node: a ring that breathes (two ring widths, eased by a style transition).
				{
					selector: "node.busy",
					style: {
						"border-width": () => 3 * uiZoom(),
						"border-color": "#e0a46a",
						"border-style": "solid",
						"border-opacity": 0.9,
						"transition-property": "border-opacity, border-width",
						"transition-duration": 0.9,
					} as cytoscape.Css.Node,
				},
				{ selector: "node.busy.dim", style: { "border-opacity": 0.25, "border-width": () => 6 * uiZoom() } as cytoscape.Css.Node },
				{ selector: "node:selected", style: { "border-width": 3, "border-color": "#ffffff", "border-style": "solid" } },
				{ selector: "edge.tree", style: { width: 1.2, "line-color": "#4c566a", "curve-style": "bezier" } },
				{ selector: "edge.rel", style: { width: 1.5, "line-color": "#88c0d0", "line-style": "dashed", "target-arrow-shape": "triangle", "target-arrow-color": "#88c0d0", "curve-style": "bezier" } },
			],
		});
		c.on("tap", "node", (e) => open.current(String(e.target.data("label"))));
		c.on("mouseover", "node", (e) => setHover(nodesRef.current.find((n) => n.id === e.target.id())));
		c.on("mouseout", "node", () => setHover(undefined));
		c.on("dbltap", (e) => {
			if (e.target === c) c.fit(undefined, 40);
		});
		cy.current = c;
		// The breathing: one class toggled on the busy nodes; only while some node is busy (see below).
		const breathe = setInterval(() => {
			const b = c.nodes(".busy");
			if (b.length) b.toggleClass("dim");
		}, 1000);
		const offZoom = onZoom(() => c.style().update());
		// The canvas changes size (window, split editor, side panel): fit the graph again.
		let fitTimer: ReturnType<typeof setTimeout> | undefined;
		const ro = new ResizeObserver(() => {
			clearTimeout(fitTimer);
			fitTimer = setTimeout(() => {
				if (!box.current?.offsetWidth) return; // hidden
				c.resize();
				c.fit(undefined, 40);
				if (c.zoom() > 1.2) {
					c.zoom(1.2);
					c.center();
				}
			}, 150);
		});
		ro.observe(box.current);
		return () => {
			clearInterval(breathe);
			clearTimeout(fitTimer);
			ro.disconnect();
			offZoom();
			c.destroy();
		};
	}, []);

	useEffect(() => {
		const c = cy.current;
		// A hidden tab has no size; lay out when it is shown.
		if (!c || !shown) return;
		c.resize();
		c.batch(() => {
			c.elements().remove();
			c.add(elements);
		});
		const opts = { name: "cose", animate: false, nodeRepulsion: () => 9000, idealEdgeLength: () => 70, gravity: 0.3, numIter: 1500 };
		c.layout(opts as cytoscape.LayoutOptions).run();
		c.fit(undefined, 40);
		// Small graphs: do not blow the nodes up.
		if (c.zoom() > 1.2) {
			c.zoom(1.2);
			c.center();
		}
	}, [elements, visible, shown]);

	useEffect(() => {
		const c = cy.current;
		if (!c) return;
		const ids = new Set(graph.nodes.filter((n) => busy.running.has(n.slug)).map((n) => n.id));
		c.nodes().forEach((n) => {
			n.toggleClass("busy", ids.has(n.id()));
			if (!ids.has(n.id())) n.removeClass("dim");
		});
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [busyKey, elements, shown]);

	return (
		<div className="graph">
			<div className="graph-bar" title="Double-click the empty canvas to fit the view">
				<span className="legend">
					{Object.entries(KIND_COLORS).map(([k, c]) => (
						<span key={k}>
							<i style={{ background: c }} /> {k}
						</span>
					))}
					<span>
						<i className="private" /> private
					</span>
					{busy.running.size > 0 && (
						<span>
							<i className="working" /> Claude Code working
						</span>
					)}
				</span>
			</div>
			<div className="graph-canvas" ref={box} />
			{hover && (
				<div className="graph-hover">
					<b>{hover.title}</b> <span className="muted">{hover.slug} · {hover.kind} · {hover.status}</span>
					{hover.l0 && <div>{hover.l0}</div>}
				</div>
			)}
		</div>
	);
}
