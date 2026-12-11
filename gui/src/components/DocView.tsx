/**
 * A Markdown file as a document page, laid out like a docs site: a centred article column, an
 * "On this page" table of contents (right rail on wide panes, a collapsible list otherwise),
 * highlighted code, styled tables. "Edit" switches to the WYSIWYG editor (which saves through
 * /api/file); "Done" comes back to the reading view at about the same place.
 */
import { type MouseEvent, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, ApiError } from "../api";
import { Markdown } from "./Markdown";
import { MarkdownEditor } from "./MarkdownEditor";

interface Heading {
	id: string;
	text: string;
	level: number;
}

/** Splits a leading YAML front matter block off (shown as a small key/value list). */
export function splitFrontMatter(src: string): { meta: [string, string][]; body: string } {
	const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(src);
	if (!m) return { meta: [], body: src };
	const meta = m[1]!
		.split(/\r?\n/)
		.map((l) => /^([\w.-]+):\s*(.*)$/.exec(l))
		.filter((x): x is RegExpExecArray => !!x)
		.map((x) => [x[1]!, x[2]!.replace(/^["']|["']$/g, "")] as [string, string]);
	return { meta, body: src.slice(m[0].length) };
}

const ratioOf = (el: Element | null | undefined) => {
	if (!(el instanceof HTMLElement)) return 0;
	const max = el.scrollHeight - el.clientHeight;
	return max > 0 ? el.scrollTop / max : 0;
};

export function DocView({ path, onOpenFile, onDirty }: { path: string; onOpenFile: (path: string) => void; onDirty?: (dirty: boolean) => void }) {
	const [mode, setMode] = useState<"read" | "edit">("read");
	const [content, setContent] = useState<string>();
	const [mtime, setMtime] = useState<string>();
	const [error, setError] = useState<string>();
	const [toc, setToc] = useState<Heading[]>([]);
	const [current, setCurrent] = useState<string>();
	const [editRatio, setEditRatio] = useState(0);
	const reader = useRef<HTMLDivElement>(null);
	const box = useRef<HTMLDivElement>(null);
	const restore = useRef<number | undefined>(undefined);

	const load = useCallback(async () => {
		try {
			const f = await api.readFile(path);
			setContent(f.content);
			setMtime(f.mtime);
			setError(undefined);
		} catch (e) {
			if (e instanceof ApiError && e.status === 404) {
				// A new note: start in the editor.
				setContent("");
				setMode("edit");
			} else setError((e as Error).message);
		}
	}, [path]);

	useEffect(() => {
		void load();
	}, [load]);

	// The reading view follows the file: it is read again when the window gets the focus back.
	useEffect(() => {
		if (mode !== "read") return;
		const onFocus = () => void load();
		window.addEventListener("focus", onFocus);
		return () => window.removeEventListener("focus", onFocus);
	}, [mode, load]);

	// Table of contents from the rendered headings (their ids come from the Markdown renderer).
	useLayoutEffect(() => {
		const art = reader.current?.querySelector(".doc-article");
		if (!art) return setToc([]);
		const all = [...art.querySelectorAll<HTMLElement>("h1[id], h2[id], h3[id]")];
		const deep = all.filter((h) => h.tagName !== "H1");
		const list = (deep.length ? deep : all).map((h) => ({ id: h.id, text: (h.textContent ?? "").replace(/^#/, "").trim(), level: Number(h.tagName[1]) }));
		setToc(list);
		if (restore.current !== undefined && reader.current) {
			const el = reader.current;
			el.scrollTop = restore.current * (el.scrollHeight - el.clientHeight);
			restore.current = undefined;
		}
	}, [content, mode]);

	// Highlight the section being read.
	useEffect(() => {
		const el = reader.current;
		if (!el || mode !== "read") return;
		const onScroll = () => {
			const top = el.getBoundingClientRect().top + 24;
			let id: string | undefined;
			for (const h of toc) {
				const t = document.getElementById(h.id);
				if (t && t.getBoundingClientRect().top <= top) id = h.id;
			}
			setCurrent(id ?? toc[0]?.id);
		};
		onScroll();
		el.addEventListener("scroll", onScroll, { passive: true });
		return () => el.removeEventListener("scroll", onScroll);
	}, [toc, mode]);

	const jump = (id: string) => {
		const el = reader.current;
		const t = el?.querySelector(`#${CSS.escape(id)}`);
		if (!el || !t) return;
		el.scrollTo({ top: t.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop - 16, behavior: "smooth" });
	};
	const onArticleClick = (e: MouseEvent) => {
		const a = (e.target as HTMLElement).closest("a");
		const href = a?.getAttribute("href");
		if (href?.startsWith("#")) {
			e.preventDefault();
			jump(decodeURIComponent(href.slice(1)));
		}
	};

	const edit = () => {
		setEditRatio(ratioOf(reader.current));
		setMode("edit");
	};
	const read = () => {
		restore.current = ratioOf(box.current?.querySelector(".editor-body"));
		setMode("read");
		void load();
	};

	// E switches the visible document to the editor.
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (!box.current?.offsetParent || e.ctrlKey || e.metaKey || e.altKey) return;
			const t = e.target as HTMLElement | null;
			if (mode === "read" && e.key === "e" && !t?.closest("input, textarea, [contenteditable=true]")) {
				e.preventDefault();
				edit();
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	});

	const name = path.split("/").pop() ?? path;
	const dir = path.slice(0, path.length - name.length);
	const { meta, body } = splitFrontMatter(content ?? "");

	return (
		<div className="doc" ref={box}>
			{mode === "edit" ? (
				<MarkdownEditor path={path} onDirty={onDirty} onRead={read} scrollRatio={editRatio} />
			) : (
				<>
					<div className="doc-bar">
						<span className="doc-path" title={path}>
							<span className="muted">{dir}</span>
							{name}
						</span>
						{mtime && <span className="muted small">{new Date(mtime).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}</span>}
						<span className="spacer" />
						<button className="primary" onClick={edit} disabled={content === undefined} title="Edit (E)">
							Edit
						</button>
					</div>
					{error && <div className="error-bar">{error}</div>}
					<div className="doc-scroll" ref={reader}>
						<div className={`doc-grid${toc.length > 1 ? " with-toc" : ""}`}>
							{toc.length > 1 && (
								<details className="toc toc-inline">
									<summary>On this page</summary>
									<TocList toc={toc} current={current} onJump={jump} />
								</details>
							)}
							<article className="doc-article" onClick={onArticleClick}>
								{meta.length > 0 && (
									<dl className="doc-meta">
										{meta.map(([k, v]) => (
											<div key={k}>
												<dt>{k}</dt>
												<dd>{v}</dd>
											</div>
										))}
									</dl>
								)}
								{content === undefined ? <div className="muted">Loading…</div> : body.trim() ? <Markdown text={body} anchors baseFile={path} onOpenFile={onOpenFile} /> : <div className="muted">This file is empty. Use Edit to write it.</div>}
							</article>
							{toc.length > 1 && (
								<nav className="toc toc-rail" aria-label="On this page">
									<div className="toc-title">On this page</div>
									<TocList toc={toc} current={current} onJump={jump} />
								</nav>
							)}
						</div>
					</div>
				</>
			)}
		</div>
	);
}

function TocList({ toc, current, onJump }: { toc: Heading[]; current?: string; onJump: (id: string) => void }) {
	const top = Math.min(...toc.map((h) => h.level));
	return (
		<ul>
			{toc.map((h) => (
				<li key={h.id} className={`lvl-${h.level - top}${h.id === current ? " current" : ""}`}>
					<a
						href={`#${h.id}`}
						onClick={(e) => {
							e.preventDefault();
							onJump(h.id);
						}}
					>
						{h.text}
					</a>
				</li>
			))}
		</ul>
	);
}
