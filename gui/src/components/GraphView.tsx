import cytoscape, { type Core, type ElementDefinition } from "cytoscape";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Graph, GraphNode } from "../api";
import { onZoom, uiZoom } from "../zoom";

export const KIND_COLORS: Record<string, string> = {
	coding: "#5b9cf5",
	notes: "#b48cf2",
	tasks: "#f2b84b",
	area: "#57c78b",
	general: "#9aa4b2",
};

type Layout = "force" | "tree";

/** Obsidian-like force graph or a top-down tree of the nodes. Clicking a node opens it. */
export function GraphView({ graph, onOpen, showArchived, visible: shown }: { graph: Graph; onOpen: (slug: string) => void; showArchived: boolean; visible: boolean }) {
	const box = useRef<HTMLDivElement>(null);
	const cy = useRef<Core | undefined>(undefined);
	const [layout, setLayout] = useState<Layout>("force");
	const [hover, setHover] = useState<GraphNode>();
	const open = useRef(onOpen);
	open.current = onOpen;
	const nodesRef = useRef(graph.nodes);
	nodesRef.current = graph.nodes;

	const visible = useMemo(() => graph.nodes.filter((n) => !n.mergedInto && (showArchived || n.status !== "archived")), [graph, showArchived]);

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
				{ selector: "node:selected", style: { "border-width": 3, "border-color": "#ffffff", "border-style": "solid" } },
				{ selector: "edge.tree", style: { width: 1.2, "line-color": "#4c566a", "curve-style": "bezier" } },
				{ selector: "edge.rel", style: { width: 1.5, "line-color": "#88c0d0", "line-style": "dashed", "target-arrow-shape": "triangle", "target-arrow-color": "#88c0d0", "curve-style": "bezier" } },
			],
		});
		c.on("tap", "node", (e) => open.current(String(e.target.data("label"))));
		c.on("mouseover", "node", (e) => setHover(nodesRef.current.find((n) => n.id === e.target.id())));
		c.on("mouseout", "node", () => setHover(undefined));
		cy.current = c;
		const offZoom = onZoom(() => c.style().update());
		return () => {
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
		const roots = visible.filter((n) => !n.parent || !visible.some((p) => p.id === n.parent)).map((n) => `#${CSS.escape(n.id)}`);
		const opts =
			layout === "tree"
				? { name: "breadthfirst", directed: true, roots: roots.join(","), spacingFactor: 1.1, animate: false }
				: { name: "cose", animate: false, nodeRepulsion: () => 9000, idealEdgeLength: () => 70, gravity: 0.3, numIter: 1500 };
		c.layout(opts as cytoscape.LayoutOptions).run();
		c.fit(undefined, 40);
		// Small graphs: do not blow the nodes up.
		if (c.zoom() > 1.2) {
			c.zoom(1.2);
			c.center();
		}
	}, [elements, layout, visible, shown]);

	return (
		<div className="graph">
			<div className="graph-bar">
				<button className={layout === "force" ? "active" : ""} onClick={() => setLayout("force")}>
					Graph
				</button>
				<button className={layout === "tree" ? "active" : ""} onClick={() => setLayout("tree")}>
					Tree
				</button>
				<button onClick={() => cy.current?.fit(undefined, 40)}>Fit</button>
				<span className="legend">
					{Object.entries(KIND_COLORS).map(([k, c]) => (
						<span key={k}>
							<i style={{ background: c }} /> {k}
						</span>
					))}
					<span>
						<i className="private" /> private
					</span>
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
