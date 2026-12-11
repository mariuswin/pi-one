import mermaid from "mermaid";
import { memo, useEffect, useId, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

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

/** Markdown for chat messages: GFM tables, task lists, code, mermaid diagrams. Raw HTML is not rendered. */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
	return (
		<div className="md">
			<ReactMarkdown
				remarkPlugins={[remarkGfm]}
				components={{
					// Code blocks carry their language as a label; mermaid blocks render as diagrams instead.
					pre({ node, children }) {
						const cls = (node?.children?.[0] as { properties?: { className?: unknown } } | undefined)?.properties?.className;
						const lang = (Array.isArray(cls) ? cls.map(String) : []).find((c) => c.startsWith("language-"))?.slice(9);
						if (lang === "mermaid") return <>{children}</>;
						return <pre data-lang={lang}>{children}</pre>;
					},
					// Wide tables scroll instead of widening the chat.
					table({ children }) {
						return (
							<div className="md-table">
								<table>{children}</table>
							</div>
						);
					},
					code({ className, children }) {
						const lang = /language-(\w+)/.exec(className ?? "")?.[1];
						const src = String(children).replace(/\n$/, "");
						if (lang === "mermaid") return <Mermaid source={src} />;
						return <code className={className}>{children}</code>;
					},
					a({ href, children }) {
						return (
							<a href={href} target="_blank" rel="noreferrer noopener">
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
