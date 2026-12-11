/** Splits a command line into tokens, honoring "double" and 'single' quotes. */
export function tokenize(input: string): string[] {
	const out: string[] = [];
	const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
	for (let m = re.exec(input); m; m = re.exec(input)) out.push(m[1] ?? m[2] ?? m[3]!);
	return out;
}

export interface ParsedArgs {
	positional: string[];
	flags: Record<string, string | true>;
}

/** Parses `words --flag value --bool` style arguments. */
export function parseArgs(input: string, booleanFlags: string[] = []): ParsedArgs {
	const tokens = tokenize(input);
	const positional: string[] = [];
	const flags: Record<string, string | true> = {};
	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i]!;
		if (t.startsWith("--") && t.length > 2) {
			const [name, inline] = t.slice(2).split("=", 2) as [string, string | undefined];
			if (inline !== undefined) flags[name] = inline;
			else if (booleanFlags.includes(name) || i + 1 >= tokens.length || tokens[i + 1]!.startsWith("--")) flags[name] = true;
			else flags[name] = tokens[++i]!;
		} else positional.push(t);
	}
	return { positional, flags };
}

export function flagString(f: ParsedArgs["flags"], name: string): string | undefined {
	const v = f[name];
	return typeof v === "string" ? v : undefined;
}
