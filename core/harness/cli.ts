/**
 * A harness from configuration (~/.pi/hub/harnesses.json): any CLI coding agent that takes the
 * prompt as an argument (codex exec, …). Command templates, how to resume a session, how to read
 * its output (JSON lines with match rules, or plain text) and where its transcript is are all
 * declarative; see docs/harnesses.md.
 */
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { TranscriptLine } from "../import/sessions.ts";
import { hubDir } from "../paths.ts";
import { killGroup, SANDBOX_MISSING, spawnSandboxed } from "../policy/sandbox.ts";
import type { Harness, HarnessRunOptions, HarnessRunResult } from "./types.ts";

/** One rule: applies to an event whose values at the `match` paths equal the given ones. */
export interface Rule {
	match?: Record<string, string | number | boolean | null>;
	/** Where the value is (dotted path). */
	path?: string;
	/** Tool rules: a literal tool name, or where it is. */
	name?: string;
	namePath?: string;
	/** Tool rules: where a short argument summary is (command, file). */
	detail?: string;
	/** Transcript rules: whose line it is. */
	role?: "user" | "assistant";
}

export interface CliHarnessConfig {
	label?: string;
	command: string[];
	resumeCommand?: string[];
	modelArgs?: string[];
	jobPrefix?: string;
	stateDirs?: string[];
	external?: boolean;
	/** Extra environment variables (values may be $NAME references); they pass the sandbox's filter. */
	env?: Record<string, string>;
	output?: {
		format?: "jsonl" | "text";
		session?: Rule[];
		text?: Rule[];
		tool?: Rule[];
		error?: Rule[];
		/** text format: a regex with one group that finds the session id in stdout or stderr. */
		sessionPattern?: string;
	};
	transcript?: "record" | "none" | { dir: string; name: string; lines: Rule[] };
}

export class HarnessConfigError extends Error {}

const ID = /^[a-z][a-z0-9-]{0,31}$/;
const isStrList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
const tilde = (p: string) => p.replace(/^~(?=$|\/)/, homedir());

function rules(v: unknown, what: string): Rule[] | undefined {
	if (v === undefined) return undefined;
	if (!Array.isArray(v) || !v.every((r) => r && typeof r === "object" && !Array.isArray(r))) throw new HarnessConfigError(`${what} must be a list of rules ({ "match": {…}, "path": "…" }).`);
	return v as Rule[];
}

/** Checks one entry of harnesses.json; throws HarnessConfigError with a readable message. */
export function validateCliConfig(id: string, raw: unknown): CliHarnessConfig {
	const where = `harness "${id}"`;
	if (!ID.test(id)) throw new HarnessConfigError(`${where}: ids are lowercase letters, digits and '-' (up to 32), starting with a letter.`);
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new HarnessConfigError(`${where} must be an object.`);
	const c = raw as Record<string, unknown>;
	if (!isStrList(c.command) || !c.command.length) throw new HarnessConfigError(`${where}: "command" must be a non-empty list of strings (argv; no shell).`);
	if (!c.command.some((a) => a.includes("{prompt}"))) throw new HarnessConfigError(`${where}: "command" must contain {prompt}.`);
	if (c.resumeCommand !== undefined) {
		if (!isStrList(c.resumeCommand) || !c.resumeCommand.length) throw new HarnessConfigError(`${where}: "resumeCommand" must be a list of strings.`);
		if (!c.resumeCommand.some((a) => a.includes("{session}")) || !c.resumeCommand.some((a) => a.includes("{prompt}")))
			throw new HarnessConfigError(`${where}: "resumeCommand" must contain {session} and {prompt}.`);
	}
	for (const k of ["modelArgs", "stateDirs"] as const) if (c[k] !== undefined && !isStrList(c[k])) throw new HarnessConfigError(`${where}: "${k}" must be a list of strings.`);
	if (c.env !== undefined && (typeof c.env !== "object" || Array.isArray(c.env) || !Object.values(c.env as object).every((v) => typeof v === "string")))
		throw new HarnessConfigError(`${where}: "env" must map names to strings.`);
	if (c.jobPrefix !== undefined && (typeof c.jobPrefix !== "string" || !/^[a-z]{1,6}$/.test(c.jobPrefix))) throw new HarnessConfigError(`${where}: "jobPrefix" must be 1–6 lowercase letters.`);
	const out = (c.output ?? {}) as Record<string, unknown>;
	if (typeof out !== "object" || Array.isArray(out)) throw new HarnessConfigError(`${where}: "output" must be an object.`);
	if (out.format !== undefined && out.format !== "jsonl" && out.format !== "text") throw new HarnessConfigError(`${where}: output.format is "jsonl" or "text".`);
	if (out.sessionPattern !== undefined) {
		try {
			new RegExp(String(out.sessionPattern));
		} catch (e) {
			throw new HarnessConfigError(`${where}: output.sessionPattern: ${(e as Error).message}`);
		}
	}
	for (const k of ["session", "text", "tool", "error"]) rules(out[k], `${where}: output.${k}`);
	const t = c.transcript;
	if (t !== undefined && t !== "record" && t !== "none") {
		const n = t as Record<string, unknown>;
		if (!n || typeof n !== "object" || typeof n.dir !== "string" || typeof n.name !== "string" || !rules(n.lines, `${where}: transcript.lines`))
			throw new HarnessConfigError(`${where}: "transcript" is "record", "none" or { "dir", "name", "lines" }.`);
	}
	return c as unknown as CliHarnessConfig;
}

/** The value at a dotted path ("item.text"); a key that contains dots itself is found too. */
export function at(obj: unknown, path: string): unknown {
	let cur: unknown = obj;
	for (const part of path.split(".")) {
		if (cur === null || typeof cur !== "object") return undefined;
		cur = (cur as Record<string, unknown>)[part];
	}
	return cur;
}

/** Text of a value: a string, a list of parts with `text`, or an object with `text`. */
export function textOf(v: unknown): string | undefined {
	if (typeof v === "string") return v;
	if (Array.isArray(v)) {
		const parts = v.map((p) => (typeof p === "string" ? p : typeof (p as { text?: unknown })?.text === "string" ? (p as { text: string }).text : "")).filter(Boolean);
		return parts.length ? parts.join("\n") : undefined;
	}
	if (v && typeof v === "object" && typeof (v as { text?: unknown }).text === "string") return (v as { text: string }).text;
	return undefined;
}

export function matches(e: unknown, r: Rule): boolean {
	return Object.entries(r.match ?? {}).every(([k, want]) => at(e, k) === want);
}

/** Fills {prompt}, {session}, {model}, {cwd} into one argv element. */
function fill(arg: string, vars: Record<string, string | undefined>): string {
	return arg.replace(/\{(prompt|session|model|cwd)\}/g, (_m, k: string) => vars[k] ?? "");
}

export function buildArgv(c: CliHarnessConfig, o: { prompt: string; cwd: string; resume?: string; model?: string }): string[] {
	const vars = { prompt: o.prompt, session: o.resume, model: o.model, cwd: o.cwd };
	const base = o.resume && c.resumeCommand ? c.resumeCommand : c.command;
	return [...base, ...(o.model ? (c.modelArgs ?? []) : [])].map((a) => fill(a, vars));
}

const RECORD_DIR = () => join(hubDir(), "harness-sessions");

/** Finds a file below `dir` (depth ≤ 6) whose name matches `pattern` (`*` = anything). */
function findFile(dir: string, pattern: string): string | undefined {
	const re = new RegExp(`^${pattern.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
	const walk = (d: string, depth: number): string | undefined => {
		let entries: import("node:fs").Dirent[];
		try {
			entries = readdirSync(d, { withFileTypes: true });
		} catch {
			return undefined;
		}
		for (const e of entries) if (e.isFile() && re.test(e.name)) return join(d, e.name);
		if (depth >= 6) return undefined;
		for (const e of entries) if (e.isDirectory()) {
			const f = walk(join(d, e.name), depth + 1);
			if (f) return f;
		}
		return undefined;
	};
	return walk(dir, 0);
}

function readJsonl(path: string): unknown[] {
	try {
		return readFileSync(path, "utf8")
			.split("\n")
			.filter((l) => l.trim())
			.flatMap((l) => {
				try {
					return [JSON.parse(l)];
				} catch {
					return [];
				}
			});
	} catch {
		return [];
	}
}

export function cliHarness(id: string, c: CliHarnessConfig): Harness {
	const format = c.output?.format ?? "jsonl";
	const transcript = c.transcript ?? "record";
	const which = (bin: string): boolean => {
		if (bin.includes("/")) return existsSync(bin);
		return (process.env.PATH ?? "").split(":").some((d) => d && existsSync(join(d, bin)));
	};
	const env = (): Record<string, string> =>
		Object.fromEntries(Object.entries(c.env ?? {}).map(([k, v]) => [k, v.replace(/^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/, (_m, n: string) => process.env[n] ?? "")]));

	const harness: Harness = {
		id,
		label: c.label ?? id,
		jobPrefix: c.jobPrefix ?? id.replace(/-/g, "").slice(0, 2),
		external: c.external ?? true,
		canResume: !!c.resumeCommand,
		transcripts: transcript !== "none",
		available: () => (which(c.command[0]!) ? undefined : `${c.label ?? id} (\`${c.command[0]}\`) is not installed or not on PATH.`),
		transcriptFile(job) {
			if (job.knownFile) return job.knownFile;
			if (transcript === "none") return undefined;
			if (transcript === "record") return join(RECORD_DIR(), id, `${job.id}-${Date.now().toString(36)}.jsonl`);
			if (!job.sessionId) return undefined;
			return findFile(tilde(transcript.dir), transcript.name.replace("{session}", job.sessionId));
		},
		readTranscript(path) {
			const rows = readJsonl(path);
			if (transcript === "record" || transcript === "none" || path.startsWith(RECORD_DIR())) {
				return rows.filter((r): r is TranscriptLine => !!r && typeof (r as TranscriptLine).text === "string" && ((r as TranscriptLine).role === "user" || (r as TranscriptLine).role === "assistant"));
			}
			const out: TranscriptLine[] = [];
			for (const e of rows) {
				const rule = transcript.lines.find((r) => matches(e, r));
				const text = rule?.path ? textOf(at(e, rule.path))?.trim() : undefined;
				if (rule && text) out.push({ role: rule.role ?? "assistant", text, at: typeof at(e, "timestamp") === "string" ? (at(e, "timestamp") as string) : undefined });
			}
			return out;
		},
		run: (o) => runCli(id, c, format, o, env()),
	};
	if (transcript === "record") {
		const line = (file: string, role: "user" | "assistant", text: string) => {
			mkdirSync(join(RECORD_DIR(), id), { recursive: true, mode: 0o700 });
			appendFileSync(file, `${JSON.stringify({ role, text, at: new Date().toISOString() })}\n`, { mode: 0o600 });
		};
		harness.record = { prompt: (f, t) => line(f, "user", t), answer: (f, t) => line(f, "assistant", t) };
	}
	return harness;
}

function runCli(id: string, c: CliHarnessConfig, format: "jsonl" | "text", o: HarnessRunOptions, env: Record<string, string>): Promise<HarnessRunResult> {
	return new Promise((resolve) => {
		const label = c.label ?? id;
		const done = (r: Partial<HarnessRunResult>) => resolve({ text: "", isError: true, tools: [], aborted: false, stderr: "", ...r });
		const argv = buildArgv(c, o);
		if (o.bin) argv[0] = o.bin;
		const stateDirs = (c.stateDirs ?? []).map(tilde).filter((p) => existsSync(p));
		const child =
			o.access.policy.sandbox === "off"
				? spawn(argv[0]!, argv.slice(1), { cwd: o.cwd, stdio: ["ignore", "pipe", "pipe"], detached: true, env: { ...process.env, ...env } })
				: spawnSandboxed(o.access, o.cwd, argv, { extraRw: stateDirs, env, passEnv: Object.keys(env) });
		if (!child) return done({ text: SANDBOX_MISSING });
		const r: HarnessRunResult = { text: "", isError: false, tools: [], aborted: false, stderr: "" };
		let lastText = "";
		let error: string | undefined;
		let stdout = "";
		let buf = "";
		const kill = () => {
			r.aborted = true;
			killGroup(child);
		};
		if (o.signal?.aborted) kill();
		else o.signal?.addEventListener("abort", kill, { once: true });
		const out = c.output ?? {};
		const line = (l: string) => {
			let e: unknown;
			try {
				e = JSON.parse(l);
			} catch {
				return;
			}
			let used = false;
			for (const rule of out.session ?? []) {
				const v = matches(e, rule) && rule.path ? at(e, rule.path) : undefined;
				if (typeof v === "string" && v && v !== r.sessionId) {
					r.sessionId = v;
					o.onEvent?.({ type: "init", sessionId: v });
					used = true;
				}
			}
			for (const rule of out.tool ?? []) {
				if (!matches(e, rule)) continue;
				const name = rule.name ?? (rule.namePath ? String(at(e, rule.namePath) ?? "") : "");
				const detail = rule.detail ? String(textOf(at(e, rule.detail)) ?? at(e, rule.detail) ?? "").split("\n")[0]!.slice(0, 80) : undefined;
				r.tools.push(name || "tool");
				o.onEvent?.({ type: "tool", name: name || "tool", detail });
				used = true;
			}
			for (const rule of out.text ?? []) {
				const t = matches(e, rule) && rule.path ? textOf(at(e, rule.path)) : undefined;
				if (t?.trim()) {
					lastText = t;
					o.onEvent?.({ type: "text", text: t });
					used = true;
				}
			}
			for (const rule of out.error ?? []) {
				const t = matches(e, rule) ? (rule.path ? textOf(at(e, rule.path)) : "error") : undefined;
				if (t) {
					error = t;
					used = true;
				}
			}
			if (!used) o.onEvent?.({ type: "activity", writing: false });
		};
		child.stdout!.on("data", (chunk: Buffer) => {
			const s = chunk.toString();
			if (format === "text") {
				stdout = (stdout + s).slice(-200_000);
				o.onEvent?.({ type: "activity", writing: true });
				return;
			}
			buf += s;
			let i: number;
			while ((i = buf.indexOf("\n")) >= 0) {
				line(buf.slice(0, i));
				buf = buf.slice(i + 1);
			}
		});
		child.stderr!.on("data", (chunk: Buffer) => {
			r.stderr = (r.stderr + chunk.toString()).slice(-4000);
		});
		child.on("error", (e) => done({ text: e.message }));
		child.on("close", (code) => {
			o.signal?.removeEventListener("abort", kill);
			if (format === "jsonl" && buf.trim()) line(buf);
			if (format === "text") {
				lastText = stdout.trim();
				if (out.sessionPattern && !r.sessionId) {
					const m = new RegExp(out.sessionPattern).exec(`${stdout}\n${r.stderr}`);
					if (m?.[1]) {
						r.sessionId = m[1];
						o.onEvent?.({ type: "init", sessionId: m[1] });
					}
				}
			}
			const tail = r.stderr.trim().split("\n").slice(-5).join("\n");
			if (r.aborted) r.text = lastText || "(aborted)";
			else if (error) {
				r.isError = true;
				r.text = lastText ? `${lastText}\n\n${label}: ${error}` : `${label}: ${error}`;
			} else if (code !== 0) {
				r.isError = true;
				r.text = lastText ? `${lastText}\n\n${label} exited with code ${code}. ${tail}` : `${label} exited with code ${code}. ${tail}`;
			} else r.text = lastText || `(${label} returned no text)`;
			resolve(r);
		});
	});
}

/** Where recorded transcripts live (~/.pi/hub/harness-sessions/<harness>/). */
export const recordDir = RECORD_DIR;
