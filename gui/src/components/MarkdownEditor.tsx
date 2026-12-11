import { Crepe } from "@milkdown/crepe";
import "@milkdown/crepe/theme/common/style.css";
import "@milkdown/crepe/theme/frame-dark.css";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, resolvePath } from "../api";
import { renderMermaid } from "./Markdown";

/**
 * WYSIWYG Markdown editor (Milkdown Crepe). Saves plain Markdown, so Obsidian vaults and the task
 * views stay readable for other tools. Relative images are loaded through hubd; ```mermaid blocks
 * get a diagram preview, $…$ math is rendered by Crepe's LaTeX feature.
 */
export function MarkdownEditor({
	path,
	onDirty,
	onRead,
	scrollRatio,
	onMissing,
}: {
	path: string;
	onDirty?: (dirty: boolean) => void;
	/** Back to the reading view (asks before it drops unsaved changes). */
	onRead?: () => void;
	/** Where to scroll after loading, as a share of the scrollable height (keeps the reader's place). */
	scrollRatio?: number;
	onMissing?: () => void;
}) {
	const host = useRef<HTMLDivElement>(null);
	const crepe = useRef<Crepe | undefined>(undefined);
	const mtime = useRef<string | undefined>(undefined);
	const saved = useRef("");
	const [state, setState] = useState<"loading" | "ready" | "missing" | "error">("loading");
	const [message, setMessage] = useState<string>();
	const [dirty, setDirty] = useState(false);
	const dirtyCb = useRef(onDirty);
	dirtyCb.current = onDirty;
	const onMissingRef = useRef(onMissing);
	onMissingRef.current = onMissing;
	const ratio = useRef(scrollRatio);

	const mark = useCallback((d: boolean) => {
		setDirty(d);
		dirtyCb.current?.(d);
	}, []);

	const load = useCallback(async () => {
		if (!host.current) return;
		await crepe.current?.destroy();
		crepe.current = undefined;
		host.current.innerHTML = "";
		let content = "";
		try {
			const f = await api.readFile(path);
			content = f.content;
			mtime.current = f.mtime;
			setState("ready");
		} catch (e) {
			if (e instanceof ApiError && e.status === 404) {
				mtime.current = undefined;
				setState("missing");
				onMissingRef.current?.();
			} else {
				setState("error");
				setMessage((e as Error).message);
				return;
			}
		}
		saved.current = content;
		const c = new Crepe({
			root: host.current,
			defaultValue: content,
			featureConfigs: {
				[Crepe.Feature.ImageBlock]: {
					proxyDomURL: (url: string) => (/^(https?:|data:|blob:)/.test(url) ? url : api.assetUrl(resolvePath(path, url))),
				},
				[Crepe.Feature.CodeMirror]: {
					renderPreview: (language: string, source: string, apply: (v: null | string | HTMLElement) => void) => {
						if (language.toLowerCase() !== "mermaid" || !source.trim()) return null;
						renderMermaid(source)
							.then((svg) => apply(svg))
							.catch(() => apply(null));
						return undefined;
					},
				},
				[Crepe.Feature.Placeholder]: { text: "Write…" },
			},
		});
		c.on((l) => {
			l.markdownUpdated((_ctx, md) => mark(md !== saved.current));
		});
		await c.create();
		crepe.current = c;
		mark(false);
		const body = host.current;
		if (body && ratio.current) {
			const r = ratio.current;
			ratio.current = undefined;
			requestAnimationFrame(() => {
				body.scrollTop = r * (body.scrollHeight - body.clientHeight);
			});
		}
	}, [path, mark]);

	const save = useCallback(async () => {
		const c = crepe.current;
		if (!c) return;
		const md = c.getMarkdown();
		try {
			const r = await api.writeFile(path, md, mtime.current);
			mtime.current = r.mtime;
			saved.current = md;
			mark(false);
			setState("ready");
			setMessage("Saved.");
			setTimeout(() => setMessage(undefined), 1500);
		} catch (e) {
			setMessage((e as Error).message);
		}
	}, [path, mark]);

	useEffect(() => {
		void load();
		return () => {
			void crepe.current?.destroy();
			crepe.current = undefined;
		};
	}, [load]);

	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if ((e.ctrlKey || e.metaKey) && e.key === "s" && host.current?.isConnected && host.current.offsetParent) {
				e.preventDefault();
				void save();
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [save]);

	return (
		<div className="editor">
			<div className="editor-bar">
				<span className="path" title={path}>
					{path}
				</span>
				{state === "missing" && <span className="muted small">new file</span>}
				{dirty && <span className="muted small">· unsaved</span>}
				{message && <span className="muted small">{message}</span>}
				<span className="spacer" />
				<button className="primary" onClick={() => void save()} disabled={!dirty && state !== "missing"} title="Save (Ctrl+S)">
					Save
				</button>
				{onRead && (
					<button
						onClick={() => {
							if (dirty && !window.confirm("Discard the unsaved changes and go back to reading?")) return;
							mark(false);
							onRead();
						}}
						disabled={state === "missing" && !dirty}
						title="Back to the reading view"
					>
						Done
					</button>
				)}
			</div>
			{state === "error" && <div className="error-bar">{message}</div>}
			<div className="editor-body" ref={host} />
		</div>
	);
}
