/**
 * Fenced code with a language label, syntax colours and a copy button (chat and documents).
 * Highlighting uses the CodeMirror language grammars that the Markdown editor ships anyway; they are
 * loaded per language on first use. Until then (or for unknown languages) the code shows plain.
 */
import { LanguageDescription } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { classHighlighter, highlightCode } from "@lezer/highlight";
import { memo, type ReactNode, useEffect, useState } from "react";

type Span = { text: string; cls: string };

const cache = new Map<string, Promise<Span[][] | undefined>>();

async function highlight(lang: string, code: string): Promise<Span[][] | undefined> {
	const desc = LanguageDescription.matchLanguageName(languages, lang, true);
	if (!desc) return undefined;
	const support = desc.support ?? (await desc.load());
	const tree = support.language.parser.parse(code);
	const lines: Span[][] = [[]];
	highlightCode(
		code,
		tree,
		classHighlighter,
		(text, cls) => lines[lines.length - 1]!.push({ text, cls }),
		() => lines.push([]),
	);
	return lines;
}

function highlighted(lang: string, code: string): Promise<Span[][] | undefined> {
	const key = `${lang}\u0000${code}`;
	let p = cache.get(key);
	if (!p) {
		p = highlight(lang, code).catch(() => undefined);
		cache.set(key, p);
		if (cache.size > 200) cache.delete(cache.keys().next().value!);
	}
	return p;
}

export const CodeBlock = memo(function CodeBlock({ lang, code }: { lang?: string; code: string }) {
	const [lines, setLines] = useState<Span[][]>();
	const [copied, setCopied] = useState(false);
	useEffect(() => {
		let live = true;
		setLines(undefined);
		if (lang) void highlighted(lang, code).then((l) => live && setLines(l));
		return () => {
			live = false;
		};
	}, [lang, code]);

	let body: ReactNode = code;
	if (lines) {
		body = lines.map((line, i) => (
			<span key={i}>
				{line.map((s, j) => (s.cls ? <span key={j} className={s.cls}>{s.text}</span> : s.text))}
				{i < lines.length - 1 ? "\n" : null}
			</span>
		));
	}
	return (
		<div className="code-block">
			<div className="code-head">
				<span className="code-lang">{lang ?? "text"}</span>
				<button
					className="code-copy"
					onClick={() =>
						void navigator.clipboard?.writeText(code).then(() => {
							setCopied(true);
							setTimeout(() => setCopied(false), 1200);
						})
					}
				>
					{copied ? "copied" : "copy"}
				</button>
			</div>
			<pre>
				<code>{body}</code>
			</pre>
		</div>
	);
});
