import * as clingo from "clingo-wasm";

export type SolveMode = "cautious" | "brave" | "optimal" | "enumerate";

export interface SolveOptions {
	mode: SolveMode;
	/** Max models for "enumerate" (0 = all). Ignored for other modes. */
	models?: number;
	/** Wall-clock limit. clingo-wasm ignores --time-limit, so the worker is restarted on timeout. */
	timeoutMs?: number;
	/** Conflict budget (deterministic limit), passed as --solve-limit. */
	solveLimit?: number;
	signal?: AbortSignal;
}

export interface SolveResult {
	status: "sat" | "unsat" | "unknown" | "optimum" | "error" | "timeout" | "aborted";
	/** cautious/brave: the consequences; optimal: the last optimal model; enumerate: union of all models. */
	atoms: string[];
	/** All witnesses for "enumerate"; the optimal ones for "optimal". */
	models: string[][];
	costs?: number[];
	error?: string;
	warnings: string[];
	durationMs: number;
}

interface ClingoWitness {
	Value: string[];
	Costs?: number[];
}
interface ClingoOk {
	Result: string;
	Call?: { Witnesses?: ClingoWitness[] }[];
	Models: { Number: number; More: string; Optimum?: string; Optimal?: number; Costs?: number[] };
	Warnings?: string[];
}
interface ClingoErr {
	Result: "ERROR";
	Error: string;
}

let queue: Promise<unknown> = Promise.resolve();

/** Runs one clingo program. Calls are serialized: clingo-wasm has one worker per process. */
export function solve(program: string, opts: SolveOptions): Promise<SolveResult> {
	const run = () => solveNow(program, opts);
	const p = queue.then(run, run);
	queue = p.catch(() => undefined);
	return p;
}

async function solveNow(program: string, opts: SolveOptions): Promise<SolveResult> {
	const started = Date.now();
	const args: string[] = [];
	let models = 0;
	if (opts.mode === "cautious") args.push("--enum-mode=cautious");
	else if (opts.mode === "brave") args.push("--enum-mode=brave");
	else if (opts.mode === "optimal") args.push("--opt-mode=optN");
	else models = opts.models ?? 0;
	if (opts.solveLimit) args.push(`--solve-limit=${opts.solveLimit}`);
	if (opts.signal?.aborted) return empty("aborted", started);

	let stop: "timeout" | "aborted" | undefined;
	const onAbort = () => {
		stop = "aborted";
		void clingo.restart();
	};
	opts.signal?.addEventListener("abort", onAbort, { once: true });
	const timer = setTimeout(() => {
		stop = "timeout";
		void clingo.restart();
	}, opts.timeoutMs ?? 10_000);
	try {
		const res = (await clingo.run(program, models, args)) as ClingoOk | ClingoErr;
		if (stop) return empty(stop, started);
		if (res.Result === "ERROR") return { ...empty("error", started), error: (res as ClingoErr).Error };
		const ok = res as ClingoOk;
		const wits = (ok.Call ?? []).flatMap((c) => c.Witnesses ?? []);
		const warnings = (ok.Warnings ?? []).filter((w) => w.trim());
		const base = { warnings, durationMs: Date.now() - started };
		if (ok.Result === "UNSATISFIABLE") return { status: "unsat", atoms: [], models: [], ...base };
		if (ok.Result === "UNKNOWN") return { status: "unknown", atoms: [], models: [], ...base };
		if (opts.mode === "cautious" || opts.mode === "brave") {
			return { status: "sat", atoms: wits.at(-1)?.Value ?? [], models: [], ...base };
		}
		if (opts.mode === "optimal") {
			const n = Math.max(1, ok.Models.Optimal ?? 1);
			const optimal = wits.slice(-n);
			return {
				status: ok.Models.Optimum === "yes" ? "optimum" : "sat",
				atoms: optimal.at(-1)?.Value ?? [],
				models: optimal.map((w) => w.Value),
				costs: optimal.at(-1)?.Costs ?? ok.Models.Costs,
				...base,
			};
		}
		const all = wits.map((w) => w.Value);
		return { status: "sat", atoms: [...new Set(all.flat())], models: all, ...base };
	} finally {
		clearTimeout(timer);
		opts.signal?.removeEventListener("abort", onAbort);
	}
}

function empty(status: SolveResult["status"], started: number): SolveResult {
	return { status, atoms: [], models: [], warnings: [], durationMs: Date.now() - started };
}
