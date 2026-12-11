/**
 * Documents: the registered notes vaults and the folders of the nodes, each with its Markdown files.
 * Opening a file shows it as a document page (DocView). The GUI never scans folders on its own:
 * vaults are registered in pi with /vault scan, which asks before it reads anything.
 */
import { useEffect, useMemo, useState } from "react";
import { api, type Graph, type GraphNode } from "../api";

interface Root {
	key: string;
	slug: string;
	label: string;
	path: string;
	private: boolean;
	badge?: string;
}

export function DocsView({ graph, onOpenFile }: { graph: Graph; onOpenFile: (path: string) => void }) {
	const [filter, setFilter] = useState("");
	const vaultSlugs = new Set(graph.vaults.map((v) => v.slug));
	const vaults: Root[] = graph.vaults.map((v) => ({ key: `v:${v.slug}`, slug: v.slug, label: v.slug, path: v.path, private: v.private, badge: v.isDefault ? "default" : undefined }));
	const folders: Root[] = useMemo(() => {
		const seen = new Set(graph.vaults.map((v) => v.path));
		return graph.nodes
			.filter((n: GraphNode) => n.filesRoot && !vaultSlugs.has(n.slug) && n.status !== "archived")
			.filter((n) => (seen.has(n.filesRoot!) ? false : (seen.add(n.filesRoot!), true)))
			.sort((a, b) => a.slug.localeCompare(b.slug))
			.map((n) => ({ key: `n:${n.slug}`, slug: n.slug, label: n.title, path: n.filesRoot!, private: n.private }));
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [graph]);

	return (
		<div className="docs">
			<div className="docs-col">
				<div className="docs-head">
					<h2>Documents</h2>
					<input className="search" placeholder="Filter files…" value={filter} onChange={(e) => setFilter(e.target.value)} />
				</div>

				<h3>Notes vaults</h3>
				{vaults.length ? (
					vaults.map((r) => <RootSection key={r.key} root={r} filter={filter} onOpenFile={onOpenFile} startOpen={vaults.length === 1} />)
				) : (
					<div className="docs-empty">
						<p>No notes vault is registered yet.</p>
						<p>
							To add one, run <code>/vault scan &lt;folder&gt;</code> in pi (for example <code>/vault scan ~/Notes</code>). pi shows what it found and asks before
							registering anything. The GUI does not scan folders itself.
						</p>
					</div>
				)}

				<h3>Node folders</h3>
				{folders.length ? folders.map((r) => <RootSection key={r.key} root={r} filter={filter} onOpenFile={onOpenFile} />) : <div className="muted">No node has a folder of its own yet.</div>}
			</div>
		</div>
	);
}

function RootSection({ root, filter, onOpenFile, startOpen }: { root: Root; filter: string; onOpenFile: (path: string) => void; startOpen?: boolean }) {
	const [open, setOpen] = useState(!!startOpen);
	const [files, setFiles] = useState<{ path: string; rel: string; mtime: string }[]>();
	const f = filter.trim().toLowerCase();
	const show = open || !!f;
	useEffect(() => {
		if (!show || files) return;
		api.nodeFiles(root.slug)
			.then((d) => setFiles(d.files))
			.catch(() => setFiles([]));
	}, [show, files, root.slug]);
	const list = (files ?? []).filter((x) => !f || x.rel.toLowerCase().includes(f));
	if (f && files && !list.length) return null;
	return (
		<section className={`docs-root${show ? " open" : ""}`}>
			<button className="docs-root-head" onClick={() => setOpen((o) => !o)} aria-expanded={show}>
				<span className="twisty">{show ? "▾" : "▸"}</span>
				<span className="docs-root-name">{root.label}</span>
				{root.private && <span className="lock">🔒</span>}
				{root.badge && <span className="muted small">{root.badge}</span>}
				<span className="muted small ellipsis docs-root-path">{root.path}</span>
				{files && <span className="muted small">{files.length}</span>}
			</button>
			{show && (
				<div className="docs-files">
					{!files && <div className="muted small">Loading…</div>}
					{files && !files.length && <div className="muted small">No Markdown files.</div>}
					{list.map((x) => (
						<button key={x.path} className="docs-file" onClick={() => onOpenFile(x.path)}>
							<span className="ellipsis">{x.rel}</span>
							<span className="muted small">{x.mtime.slice(0, 10)}</span>
						</button>
					))}
					{files && !f && (
						<button
							className="docs-file docs-new"
							onClick={() => {
								const name = window.prompt(`New note in ${root.path} (path below it):`, "new-note.md");
								if (name?.trim()) onOpenFile(`${root.path}/${name.trim().replace(/^\/+/, "").replace(/(\.md)?$/, ".md")}`);
							}}
						>
							<span className="muted">+ New note</span>
						</button>
					)}
				</div>
			)}
		</section>
	);
}
