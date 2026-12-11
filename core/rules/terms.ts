/** Minimal parser/formatter for clingo symbols as printed in models (e.g. `need_task("n","k","T","r")`). */

export type Term = string | number | { name: string; args: Term[] };

/** Quotes a JS string as a clingo string literal. */
export function q(s: string): string {
	return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;
}

export function parseAtom(src: string): { name: string; args: Term[] } {
	let i = 0;
	const ws = () => {
		while (i < src.length && /\s/.test(src[i]!)) i++;
	};
	const term = (): Term => {
		ws();
		const c = src[i];
		if (c === '"') {
			i++;
			let out = "";
			while (i < src.length && src[i] !== '"') {
				if (src[i] === "\\") {
					const n = src[i + 1];
					out += n === "n" ? "\n" : n;
					i += 2;
				} else out += src[i++];
			}
			i++;
			return out;
		}
		if (c === "-" || /\d/.test(c ?? "")) {
			const m = /^-?\d+/.exec(src.slice(i))!;
			i += m[0].length;
			return Number(m[0]);
		}
		if (c === "(") {
			i++;
			const args = list(")");
			return { name: "", args };
		}
		const m = /^[_a-zA-Z][_a-zA-Z0-9']*/.exec(src.slice(i));
		if (!m) throw new Error(`Cannot parse clingo term at ${i}: ${src}`);
		i += m[0].length;
		ws();
		if (src[i] === "(") {
			i++;
			return { name: m[0], args: list(")") };
		}
		return m[0];
	};
	const list = (end: string): Term[] => {
		const out: Term[] = [];
		ws();
		if (src[i] === end) {
			i++;
			return out;
		}
		for (;;) {
			out.push(term());
			ws();
			if (src[i] === ",") {
				i++;
				continue;
			}
			if (src[i] === end) {
				i++;
				return out;
			}
			throw new Error(`Unexpected "${src[i]}" in ${src}`);
		}
	};
	const t = term();
	if (typeof t === "string") return { name: t, args: [] };
	if (typeof t === "number") throw new Error(`Not an atom: ${src}`);
	return t;
}

export function termText(t: Term): string {
	if (typeof t === "string" || typeof t === "number") return String(t);
	return `${t.name}(${t.args.map(termText).join(",")})`;
}

export function atomsOf(atoms: string[], name: string, arity?: number): Term[][] {
	const out: Term[][] = [];
	for (const a of atoms) {
		if (!a.startsWith(name)) continue;
		const p = parseAtom(a);
		if (p.name === name && (arity === undefined || p.args.length === arity)) out.push(p.args);
	}
	return out;
}
