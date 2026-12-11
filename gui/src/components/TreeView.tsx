import { useMemo, useState } from "react";
import type { Graph, GraphNode } from "../api";
import { busyNodes, useJobs } from "../jobs";
import { KIND_COLORS } from "./GraphView";

/**
 * Hierarchical node tree for the sidebar, with search. Clicking a node opens it. Archived nodes sit
 * in a collapsed "Archived" group at the end (search finds them too).
 */
export function TreeView({ graph, onOpen, active }: { graph: Graph; onOpen: (slug: string) => void; active?: string }) {
	const [filter, setFilter] = useState("");
	const [closed, setClosed] = useState<Set<string>>(new Set());
	const [archivedOpen, setArchivedOpen] = useState(false);
	const busy = busyNodes(useJobs());
	/** A pulsing dot while Claude Code works in the node; a hollow one while its jobs wait. */
	const working = (slug: string) =>
		busy.running.has(slug) ? (
			<span className="busy-dot" title="Claude Code is working here" aria-label="working" />
		) : busy.queued.has(slug) ? (
			<span className="busy-dot queued" title="Claude Code jobs wait here" aria-label="queued" />
		) : null;

	const nodes = useMemo(() => graph.nodes.filter((n) => !n.mergedInto && n.status !== "archived"), [graph]);
	const archived = useMemo(() => graph.nodes.filter((n) => !n.mergedInto && n.status === "archived").sort((a, b) => a.title.localeCompare(b.title)), [graph]);
	const kids = useMemo(() => {
		const m = new Map<string | null, GraphNode[]>();
		const ids = new Set(nodes.map((n) => n.id));
		for (const n of nodes) {
			const p = n.parent && ids.has(n.parent) ? n.parent : null;
			m.set(p, [...(m.get(p) ?? []), n]);
		}
		for (const list of m.values()) list.sort((a, b) => (b.lastActive ?? "").localeCompare(a.lastActive ?? "") || a.slug.localeCompare(b.slug));
		return m;
	}, [nodes]);

	const f = filter.trim().toLowerCase();
	const matches = f ? [...nodes, ...archived].filter((n) => `${n.slug} ${n.title} ${n.l0 ?? ""}`.toLowerCase().includes(f)) : undefined;

	const row = (n: GraphNode, depth: number) => {
		const children = kids.get(n.id) ?? [];
		const isClosed = closed.has(n.id);
		return (
			<div key={n.id}>
				<div className={`tree-row ${active === n.slug ? "active" : ""} st-${n.status}`} style={{ paddingLeft: 8 + depth * 14 }} title={n.l0 ?? n.title}>
					<span
						className="twisty"
						onClick={() =>
							setClosed((s) => {
								const next = new Set(s);
								if (next.has(n.id)) next.delete(n.id);
								else next.add(n.id);
								return next;
							})
						}
					>
						{children.length ? (isClosed ? "▸" : "▾") : ""}
					</span>
					<span className="dot" style={{ background: KIND_COLORS[n.kind] ?? "#9aa4b2" }} />
					<span className="tree-label" onClick={() => onOpen(n.slug)}>
						{n.title}
						{n.private && <span className="lock" title="private: only your private model">🔒</span>}
						{working(n.slug)}
					</span>
				</div>
				{!isClosed && children.map((c) => row(c, depth + 1))}
			</div>
		);
	};

	return (
		<div className="tree">
			<input className="search" placeholder="Search nodes…" value={filter} onChange={(e) => setFilter(e.target.value)} />
			<div className="tree-list">
				{matches
					? matches.map((n) => (
							<div key={n.id} className={`tree-row ${active === n.slug ? "active" : ""}`} onClick={() => onOpen(n.slug)}>
								<span className="dot" style={{ background: KIND_COLORS[n.kind] ?? "#9aa4b2" }} />
								<span className="tree-label">
									{n.title} <span className="muted small">{n.slug}</span>
									{working(n.slug)}
								</span>
							</div>
						))
					: (kids.get(null) ?? []).map((n) => row(n, 0))}
				{!f && archived.length > 0 && (
					<>
						<div className="tree-row tree-group" onClick={() => setArchivedOpen((o) => !o)} style={{ paddingLeft: 8 }}>
							<span className="twisty">{archivedOpen ? "▾" : "▸"}</span>
							<span className="tree-label muted">Archived ({archived.length})</span>
						</div>
						{archivedOpen &&
							archived.map((n) => (
								<div key={n.id} className={`tree-row st-archived ${active === n.slug ? "active" : ""}`} style={{ paddingLeft: 22 }} onClick={() => onOpen(n.slug)}>
									<span className="dot" style={{ background: KIND_COLORS[n.kind] ?? "#9aa4b2" }} />
									<span className="tree-label">{n.title}</span>
								</div>
							))}
					</>
				)}
				{!nodes.length && !archived.length && <div className="empty small">No nodes yet. The hub imports your sessions on the first start.</div>}
			</div>
		</div>
	);
}
