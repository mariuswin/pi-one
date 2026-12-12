import mermaid from "mermaid";
import { memo, type ReactNode, useEffect, useId, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { api, resolvePath } from "../api";
import { hasHost, openInHost, parsePathRef } from "../host";
import { CodeBlock } from "./CodeBlock";

mermaid.initialize({ startOnLoad: false, theme: "dark", securityLevel: "strict" });

let seq = 0;
/** Renders mermaid source to SVG (strict security level: no scripts, no clicks). */
export async function renderMermaid(source: string): Promise<string> {
	const { svg } = await mermaid.render(`mmd-${++seq}`, source);
	return svg;
}

export function Mermaid({ source }: { source: string }) {
	const [svg, setSvg] = useState<string>();
	const [error, setError] = useState<string>();
	const id = useId();
	useEffect(() => {
		let live = true;
		renderMermaid(source)
			.then((s) => live && setSvg(s))
			.catch((e: Error) => live && setError(e.message));
		return () => {
			live = false;
		};
	}, [source, id]);
	if (error) return <pre className="mermaid-error">{source}</pre>;
	return svg ? <div className="mermaid" dangerouslySetInnerHTML={{ __html: svg }} /> : <div className="muted">diagram…</div>;
}

/** Plain text of a hast node (for heading ids). */
function textOfNode(n: unknown): string {
	const x = n as { type?: string; value?: string; children?: unknown[] };
	if (x?.type === "text") return x.value ?? "";
	return (x?.children ?? []).map(textOfNode).join("");
}

export const slugify = (t: string) =>
	t
		.toLowerCase()
		.trim()
		.replace(/[^\p{L}\p{N}\s-]/gu, "")
		.replace(/\s+/g, "-") || "section";

export interface MarkdownOptions {
	/** The file the text comes from: relative images load through hubd, relative .md links open in the GUI. */
	baseFile?: string;
	onOpenFile?: (path: string) => void;
	/** Give headings ids (for a table of contents). */
	anchors?: boolean;
}

/** Markdown for chat messages and documents: GFM tables, task lists, highlighted code, mermaid diagrams. Raw HTML is not rendered. */
export const Markdown = memo(function Markdown({ text, baseFile, onOpenFile, anchors }: { text: string } & MarkdownOptions) {
	const used = new Map<string, number>();
	const heading = (Tag: "h1" | "h2" | "h3" | "h4") =>
		function H({ node, children }: { node?: unknown; children?: ReactNode }) {
			if (!anchors) return <Tag>{children}</Tag>;
			const base = slugify(textOfNode(node));
			const n = used.get(base) ?? 0;
			used.set(base, n + 1);
			const id = n ? `${base}-${n}` : base;
			return (
				<Tag id={id}>
					<a className="anchor" href={`#${id}`} aria-hidden tabIndex={-1}>
						#
					</a>
					{children}
				</Tag>
			);
		};
	return (
		<div className="md">
			<ReactMarkdown
				remarkPlugins={[remarkGfm]}
				components={{
					h1: heading("h1"),
					h2: heading("h2"),
					h3: heading("h3"),
					h4: heading("h4"),
					// Fenced code: language label, colours, copy; mermaid renders as a diagram.
					pre({ node }) {
						const code = (node?.children?.[0] ?? {}) as { properties?: { className?: unknown } };
						const cls = code.properties?.className;
						const lang = (Array.isArray(cls) ? cls.map(String) : []).find((c) => c.startsWith("language-"))?.slice(9);
						const src = textOfNode(code).replace(/\n$/, "");
						if (lang === "mermaid") return <Mermaid source={src} />;
						return <CodeBlock lang={lang} code={src} />;
					},
					// Wide tables scroll instead of widening the column.
					table({ children }) {
						return (
							<div className="md-table">
								<table>{children}</table>
							</div>
						);
					},
					code({ className, children }) {
						// Inside VS Code, an inline `path/to/file.ts:12` opens in the editor (Alt: as a diff).
						const t = typeof children === "string" ? children : "";
						if (hasHost() && !className && parsePathRef(t)) {
							return (
								<code
									className="path-link"
									role="link"
									tabIndex={0}
									title="Open in the editor (Alt: show the git diff)"
									onClick={(e) => openInHost(t, { diff: e.altKey })}
									onKeyDown={(e) => e.key === "Enter" && openInHost(t, { diff: e.altKey })}
								>
									{children}
								</code>
							);
						}
						return <code className={className}>{children}</code>;
					},
					img({ src, alt }) {
						const url = String(src ?? "");
						const resolved = baseFile && url && !/^(https?:|data:|blob:)/.test(url) ? api.assetUrl(resolvePath(baseFile, url)) : url;
						return <img src={resolved} alt={alt ?? ""} loading="lazy" />;
					},
					a({ href, children }) {
						const h = String(href ?? "");
						if (h.startsWith("#")) return <a href={h}>{children}</a>;
						const local = baseFile && onOpenFile && !/^[a-z][a-z0-9+.-]*:/i.test(h) && /\.(md|markdown)(#.*)?$/i.test(h);
						if (local) {
							return (
								<a
									href={h}
									onClick={(e) => {
										e.preventDefault();
										onOpenFile!(resolvePath(baseFile!, h.replace(/#.*$/, "")));
									}}
								>
									{children}
								</a>
							);
						}
						if (hasHost() && (h.startsWith("file://") || !/^[a-z][a-z0-9+.-]*:/i.test(h)) && parsePathRef(h.replace(/^file:\/\//, ""))) {
							return (
								<a
									href={h}
									className="path-link"
									onClick={(e) => {
										e.preventDefault();
										openInHost(h, { diff: e.altKey });
									}}
								>
									{children}
								</a>
							);
						}
						return (
							<a href={h} target="_blank" rel="noreferrer noopener">
								{children}
							</a>
						);
					},
				}}
			>
				{text}
			</ReactMarkdown>
		</div>
	);
});
