import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { hubPaths } from "../paths.ts";
import { solve } from "./solver.ts";
import { atomsOf } from "./terms.ts";

export const PACKAGE_RULES_DIR = fileURLToPath(new URL("../../rules", import.meta.url));

/**
 * Engine library: always part of every program.
 * - given/3 are known property values, unknown/2 properties without a value.
 * - An unknown property becomes a choice over its declared domain (exactly one value).
 */
export const ENGINE_LIB = `
prop(N, K, V) :- given(N, K, V).
has_domain(K) :- domain(K, _).
1 { prop(N, K, V) : domain(K, V) } 1 :- unknown(N, K), has_domain(K).
invalid_value(N, K, V) :- given(N, K, V), has_domain(K), not domain(K, V).
undeclared(N, K) :- unknown(N, K), not has_domain(K).
#defined need_task/4. #defined conflict/4. #defined rule_meta/2. #defined domain/2.
#defined given/3. #defined unknown/2. #defined decision/4. #defined node/2. #defined property_violation/1.
`;

export const SHOW = `
#show need_task/4. #show conflict/4. #show rule_meta/2. #show prop/3. #show unknown/2. #show property_violation/1.
`;

export interface PackManifest {
	name: string;
	version: string;
	domain: string;
	standard?: string;
	edition?: string;
	description?: string;
	validity?: { from?: string; until?: string };
	authors: string[];
	programs?: Record<string, string>;
}

export interface PackTestResult {
	name: string;
	ok: boolean;
	problems: string[];
}

export interface RulePack {
	manifest: PackManifest;
	dir: string;
	/** domains.lp + rules/*.lp */
	program: string;
	hash: string;
	tests: PackTestResult[];
	/** A pack is loaded only when all its tests pass. */
	loaded: boolean;
	error?: string;
}

export interface TestExpectation {
	node: string;
	satisfiable?: boolean;
	required?: string[];
	conditional?: string[];
	absent?: string[];
	conflicts?: string[];
}

function readLp(dir: string): string[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter((f) => f.endsWith(".lp"))
		.sort()
		.map((f) => `% --- ${f}\n${readFileSync(join(dir, f), "utf8")}`);
}

/** Lists pack versions found in the search path: ~/.pi/hub/rules first, then the bundled packs. */
export function discoverPacks(dirs: string[] = [hubPaths.rules(), PACKAGE_RULES_DIR]): { name: string; version: string; dir: string }[] {
	const out = new Map<string, { name: string; version: string; dir: string }>();
	for (const root of dirs) {
		if (!existsSync(root)) continue;
		for (const name of readdirSync(root)) {
			const pdir = join(root, name);
			if (!statSync(pdir).isDirectory()) continue;
			for (const version of readdirSync(pdir)) {
				const dir = join(pdir, version);
				if (!existsSync(join(dir, "manifest.json"))) continue;
				const key = `${name}@${version}`;
				if (!out.has(key)) out.set(key, { name, version, dir });
			}
		}
	}
	return [...out.values()].sort((a, b) => a.name.localeCompare(b.name) || compareVersions(a.version, b.version));
}

export function compareVersions(a: string, b: string): number {
	const pa = a.split(".").map(Number);
	const pb = b.split(".").map(Number);
	for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
		const d = (pa[i] ?? 0) - (pb[i] ?? 0);
		if (d) return d;
	}
	return 0;
}

const cache = new Map<string, RulePack>();

/** Reads a pack and runs its tests. Results are cached by content hash. */
export async function loadPack(dir: string): Promise<RulePack> {
	const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as PackManifest;
	const parts = [existsSync(join(dir, "domains.lp")) ? readFileSync(join(dir, "domains.lp"), "utf8") : "", ...readLp(join(dir, "rules"))];
	const program = parts.join("\n");
	const testsDir = join(dir, "tests");
	const testFiles = readLp(testsDir).join("\n") + JSON.stringify(existsSync(testsDir) ? readdirSync(testsDir).filter((f) => f.endsWith(".json")).map((f) => readFileSync(join(testsDir, f), "utf8")) : []);
	const hash = createHash("sha256").update(program).update(testFiles).digest("hex").slice(0, 16);
	const cached = cache.get(`${dir}:${hash}`);
	if (cached) return cached;

	const problems: string[] = [];
	if (!manifest.name || !manifest.version || !manifest.domain || !Array.isArray(manifest.authors)) {
		problems.push("manifest.json needs name, version, domain and authors");
	}
	// Every rule file must declare stable ids with rule_meta(Id, Source).
	for (const f of readdirSync(join(dir, "rules")).filter((x) => x.endsWith(".lp"))) {
		const txt = readFileSync(join(dir, "rules", f), "utf8");
		if (!/rule_meta\(\s*"[^"]+"\s*,\s*"[^"]+"\s*\)/.test(txt)) problems.push(`rules/${f}: no rule_meta("<id>", "<source>") declaration`);
	}
	const tests = problems.length ? [] : await runPackTests(dir, program);
	const pack: RulePack = {
		manifest,
		dir,
		program,
		hash,
		tests,
		loaded: problems.length === 0 && tests.every((t) => t.ok),
		error: problems.length ? problems.join("; ") : tests.some((t) => !t.ok) ? "tests failed" : undefined,
	};
	cache.set(`${dir}:${hash}`, pack);
	return pack;
}

async function runPackTests(dir: string, program: string): Promise<PackTestResult[]> {
	const testsDir = join(dir, "tests");
	if (!existsSync(testsDir)) return [{ name: "(none)", ok: false, problems: ["a pack needs tests/"] }];
	const properties = existsSync(join(testsDir, "properties.lp")) ? readFileSync(join(testsDir, "properties.lp"), "utf8") : "";
	const cases = readdirSync(testsDir).filter((f) => f.endsWith(".json"));
	if (!cases.length) return [{ name: "(none)", ok: false, problems: ["a pack needs at least one test case (tests/<case>.lp + .json)"] }];
	const out: PackTestResult[] = [];
	for (const c of cases.sort()) {
		const name = c.replace(/\.json$/, "");
		const problems: string[] = [];
		try {
			const exp = JSON.parse(readFileSync(join(testsDir, c), "utf8")) as TestExpectation;
			const facts = existsSync(join(testsDir, `${name}.lp`)) ? readFileSync(join(testsDir, `${name}.lp`), "utf8") : "";
			const full = [ENGINE_LIB, program, properties, facts, SHOW].join("\n");
			const derived = await deriveSets(full, exp.node);
			if (derived.error) problems.push(derived.error);
			else {
				if ((exp.satisfiable ?? true) !== derived.satisfiable) problems.push(`expected ${exp.satisfiable ? "" : "un"}satisfiable`);
				for (const k of exp.required ?? []) if (!derived.required.has(k)) problems.push(`expected required task ${k}`);
				for (const k of exp.conditional ?? []) if (!derived.conditional.has(k)) problems.push(`expected conditional task ${k}`);
				for (const k of exp.absent ?? []) if (derived.required.has(k) || derived.conditional.has(k)) problems.push(`task ${k} must not be derived`);
				for (const k of exp.conflicts ?? []) if (!derived.conflicts.has(k)) problems.push(`expected conflict on ${k}`);
				if (derived.violations.length) problems.push(`property violated: ${derived.violations.join(", ")}`);
			}
		} catch (e) {
			problems.push((e as Error).message);
		}
		out.push({ name, ok: problems.length === 0, problems });
	}
	return out;
}

/** Runs cautious and brave on a full program and returns required/conditional task keys for a node. */
export async function deriveSets(program: string, node: string) {
	const cautious = await solve(program, { mode: "cautious", timeoutMs: 15_000 });
	if (cautious.status === "error" || cautious.status === "timeout") {
		return { error: `clingo ${cautious.status}: ${cautious.error ?? ""}`.trim(), satisfiable: false, required: new Set<string>(), conditional: new Set<string>(), conflicts: new Set<string>(), violations: [] as string[] };
	}
	if (cautious.status === "unsat") {
		return { satisfiable: false, required: new Set<string>(), conditional: new Set<string>(), conflicts: new Set<string>(), violations: [] as string[] };
	}
	const brave = await solve(program, { mode: "brave", timeoutMs: 15_000 });
	const keys = (atoms: string[]) => new Set(atomsOf(atoms, "need_task", 4).filter((a) => a[0] === node).map((a) => String(a[1])));
	const required = keys(cautious.atoms);
	const all = keys(brave.atoms);
	const conditional = new Set([...all].filter((k) => !required.has(k)));
	const conflicts = new Set(atomsOf(brave.atoms, "conflict", 4).filter((a) => a[0] === node).map((a) => String(a[1])));
	const violations = atomsOf(brave.atoms, "property_violation", 1).map((a) => String(a[0]));
	return { satisfiable: true, required, conditional, conflicts, violations, cautious, brave };
}
