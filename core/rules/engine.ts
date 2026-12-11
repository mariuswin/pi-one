import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { GraphStore } from "../graph/store.ts";
import type { NodeRow } from "../graph/types.ts";
import { logEvent } from "../log.ts";
import { localDate, type TaskService } from "../tasks/service.ts";
import type { Task } from "../tasks/types.ts";
import { nodeFacts } from "./facts.ts";
import { compareVersions, deriveSets, discoverPacks, ENGINE_LIB, loadPack, type RulePack, SHOW } from "./packs.ts";
import { solve } from "./solver.ts";
import { atomsOf } from "./terms.ts";

export const CORE_PACK = "core";

export interface DerivedTask {
	key: string;
	title: string;
	ruleId: string;
	source: string;
	kind: "required" | "conditional" | "clarification";
	/** Human-readable condition for conditional tasks, e.g. "pl.f = f1". */
	condition?: string;
	/** For clarifications: the property key. */
	property?: string;
}

export interface RulesDiff {
	created: string[];
	superseded: string[];
	promoted: string[];
	resolved: string[];
}

export interface RulesRunResult {
	node: string;
	status: "ok" | "unsat" | "error" | "no-packs";
	packs: { pack: string; version: string }[];
	skippedPacks: string[];
	inputHash: string;
	derived: DerivedTask[];
	conflicts: { key: string; message: string; ruleId: string; source: string }[];
	diff: RulesDiff;
	error?: string;
	durationMs: number;
}

export class RuleEngine {
	constructor(
		readonly graph: GraphStore,
		readonly tasks: () => Promise<TaskService>,
		readonly packDirs?: string[],
	) {}

	/** All pack versions with test status. */
	async listPacks(): Promise<RulePack[]> {
		return Promise.all(discoverPacks(this.packDirs).map((p) => loadPack(p.dir)));
	}

	/** Packs effective for a node: latest loaded `core` plus pinned packs (pins inherit from ancestors). */
	async packsFor(node: NodeRow): Promise<{ packs: RulePack[]; skipped: string[] }> {
		const all = discoverPacks(this.packDirs);
		const skipped: string[] = [];
		const packs: RulePack[] = [];
		const coreVersions = all.filter((p) => p.name === CORE_PACK).sort((a, b) => compareVersions(b.version, a.version));
		for (const c of coreVersions) {
			const p = await loadPack(c.dir);
			if (p.loaded) {
				packs.push(p);
				break;
			}
			skipped.push(`${CORE_PACK}@${c.version} (tests failed)`);
		}
		for (const pin of this.graph.effectiveRules(node.id)) {
			if (pin.pack === CORE_PACK) continue;
			const found = all.find((p) => p.name === pin.pack && p.version === pin.version);
			if (!found) {
				skipped.push(`${pin.pack}@${pin.version} (not installed)`);
				continue;
			}
			const p = await loadPack(found.dir);
			if (p.loaded) packs.push(p);
			else skipped.push(`${pin.pack}@${pin.version} (${p.error ?? "tests failed"})`);
		}
		return { packs, skipped };
	}

	hasRules(node: NodeRow): boolean {
		return this.graph.effectiveRules(node.id).some((p) => p.pack !== CORE_PACK);
	}

	/** Derives tasks for a node and reconciles them with Beads. */
	async run(slug: string, opts: { dryRun?: boolean } = {}): Promise<RulesRunResult> {
		const started = Date.now();
		const node = this.graph.requireSlug(slug);
		const svc = await this.tasks();
		const { packs, skipped } = await this.packsFor(node);
		const nodeTasks = await svc.list({ owner: node.slug, all: true });
		const facts = nodeFacts(this.graph, node, nodeTasks);
		const program = [ENGINE_LIB, ...packs.map((p) => `% === pack ${p.manifest.name}@${p.manifest.version}\n${p.program}`), facts.program, SHOW].join("\n");
		const inputHash = createHash("sha256").update(program).digest("hex").slice(0, 16);
		const base: RulesRunResult = {
			node: node.slug,
			status: "ok",
			packs: packs.map((p) => ({ pack: p.manifest.name, version: p.manifest.version })),
			skippedPacks: skipped,
			inputHash,
			derived: [],
			conflicts: [],
			diff: { created: [], superseded: [], promoted: [], resolved: [] },
			durationMs: 0,
		};
		const finish = (r: RulesRunResult) => {
			r.durationMs = Date.now() - started;
			logEvent("rules", { node: r.node, status: r.status, inputHash: r.inputHash, packs: r.packs, skipped: r.skippedPacks, diff: r.diff, conflicts: r.conflicts.map((c) => c.key), error: r.error ?? null, durationMs: r.durationMs });
			return r;
		};

		const sets = await deriveSets(program, node.slug);
		if ("error" in sets && sets.error) return finish({ ...base, status: "error", error: sets.error });
		if (!sets.satisfiable || !("brave" in sets) || !sets.brave) return finish({ ...base, status: "unsat", error: "The facts contradict the rules (no consistent variant exists)." });

		const meta = new Map(atomsOf(sets.brave.atoms, "rule_meta", 2).map((a) => [String(a[0]), String(a[1])]));
		const titles = new Map<string, { title: string; ruleId: string }>();
		for (const a of atomsOf(sets.brave.atoms, "need_task", 4)) {
			if (a[0] === node.slug) titles.set(String(a[1]), { title: String(a[2]), ruleId: String(a[3]) });
		}
		base.conflicts = atomsOf(sets.cautious.atoms, "conflict", 4)
			.filter((a) => a[0] === node.slug)
			.map((a) => ({ key: String(a[1]), message: String(a[2]), ruleId: String(a[3]), source: meta.get(String(a[3])) ?? "" }));

		const derived: DerivedTask[] = [];
		for (const k of sets.required) {
			const t = titles.get(k)!;
			derived.push({ key: k, title: t.title, ruleId: t.ruleId, source: meta.get(t.ruleId) ?? "", kind: "required" });
		}
		if (sets.conditional.size) {
			const unknowns = Object.entries(facts.properties).filter(([, v]) => v === null).map(([k]) => k);
			const enumRes = await solve(program, { mode: "enumerate", models: 1000, timeoutMs: 15_000 });
			const models = enumRes.models.map((m) => ({
				tasks: new Set(atomsOf(m, "need_task", 4).filter((a) => a[0] === node.slug).map((a) => String(a[1]))),
				props: new Map(atomsOf(m, "prop", 3).filter((a) => a[0] === node.slug).map((a) => [String(a[1]), String(a[2])])),
			}));
			// A property is relevant when its value changes the set of needed tasks.
			const relevant = unknowns.filter((k) => {
				const byValue = new Map<string, Set<string>>();
				for (const m of models) {
					const v = m.props.get(k) ?? "?";
					byValue.set(v, new Set([...(byValue.get(v) ?? []), ...m.tasks]));
				}
				const sigs = new Set([...byValue.values()].map((s) => [...s].sort().join("|")));
				return sigs.size > 1;
			});
			for (const k of relevant) {
				const domain = [...new Set(models.map((m) => m.props.get(k)).filter(Boolean))].sort();
				derived.push({
					key: `clarify:${k}`,
					title: `Clarify property ${k} (one of: ${domain.join(", ")})`,
					ruleId: "engine.clarify",
					source: "pi-one engine: an unknown property changes which tasks are needed",
					kind: "clarification",
					property: k,
				});
			}
			for (const k of sets.conditional) {
				const t = titles.get(k)!;
				const holds = models.filter((m) => m.tasks.has(k));
				const cond = relevant
					.map((p) => {
						const vals = [...new Set(holds.map((m) => m.props.get(p)))].filter(Boolean).sort();
						const allVals = [...new Set(models.map((m) => m.props.get(p)))].filter(Boolean);
						return vals.length < allVals.length ? `${p} = ${vals.join(" or ")}` : "";
					})
					.filter(Boolean)
					.join(" and ");
				derived.push({ key: k, title: t.title, ruleId: t.ruleId, source: meta.get(t.ruleId) ?? "", kind: "conditional", condition: cond || "depends on unknown properties" });
			}
		}
		base.derived = derived;
		if (opts.dryRun) return finish(base);

		try {
			const owners = new Map<string, { pack: string; version: string }>();
			for (const p of packs) {
				for (const m of p.program.matchAll(/rule_meta\(\s*"([^"]+)"/g)) owners.set(m[1]!, { pack: p.manifest.name, version: p.manifest.version });
			}
			base.diff = await this.reconcile(svc, node, derived, nodeTasks, facts.properties, { inputHash, ruleOwners: owners });
		} catch (e) {
			return finish({ ...base, status: "error", error: (e as Error).message });
		}
		return finish(base);
	}

	private async reconcile(
		svc: TaskService,
		node: NodeRow,
		derived: DerivedTask[],
		existingAll: Task[],
		properties: Record<string, string | null>,
		run: { inputHash: string; ruleOwners: Map<string, { pack: string; version: string }> },
	): Promise<RulesDiff> {
		const diff: RulesDiff = { created: [], superseded: [], promoted: [], resolved: [] };
		const existing = new Map(existingAll.filter((t) => !t.superseded && typeof t.metadata.rule_key === "string").map((t) => [t.metadata.rule_key as string, t]));
		const factsText = Object.entries(properties).map(([k, v]) => `${k}=${v ?? "?"}`);
		const metaFor = (d: DerivedTask) => {
			const owner = run.ruleOwners.get(d.ruleId);
			return {
				rule_key: d.key,
				rule_id: d.ruleId,
				rule_source: d.source,
				pack: owner?.pack ?? "engine",
				pack_version: owner?.version,
				derived: d.kind,
				condition: d.condition ?? null,
				facts: factsText,
				input_hash: run.inputHash,
			};
		};

		// 1. Clarifications first, so conditional tasks can wait for them.
		const clarifyIds: string[] = [];
		for (const d of derived.filter((x) => x.kind === "clarification")) {
			const ex = existing.get(d.key);
			if (ex) {
				if (ex.status !== "closed") clarifyIds.push(ex.id);
				continue;
			}
			const t = await svc.add({ owner: node.slug, title: d.title, description: `${d.source}.`, labels: ["rules"], metadata: metaFor(d) }, "rules");
			diff.created.push(t.id);
			clarifyIds.push(t.id);
		}
		// 2. Required and conditional tasks.
		for (const d of derived.filter((x) => x.kind !== "clarification")) {
			const ex = existing.get(d.key);
			if (!ex) {
				const desc = d.kind === "conditional" ? `Conditional: needed only if ${d.condition}. Rule ${d.ruleId} (${d.source}).` : `Rule ${d.ruleId} (${d.source}).`;
				const t = await svc.add(
					{
						owner: node.slug,
						title: d.title,
						description: desc,
						labels: d.kind === "conditional" ? ["rules", "conditional"] : ["rules"],
						blockedBy: d.kind === "conditional" ? clarifyIds : [],
						metadata: metaFor(d),
					},
					"rules",
				);
				diff.created.push(t.id);
			} else if (ex.metadata.derived === "conditional" && d.kind === "required") {
				await svc.update(ex.id, { metadata: { ...metaFor(d) }, description: `Rule ${d.ruleId} (${d.source}).` }, "rules");
				diff.promoted.push(ex.id);
			}
		}
		// 3. Tasks no longer derived: resolve clarifications, supersede the rest. Done tasks stay as history.
		const wanted = new Set(derived.map((d) => d.key));
		const stale = [...existing.entries()].filter(([k, t]) => !wanted.has(k) && t.status !== "closed");
		// Supersede first, so resolving a clarification never makes an obsolete task look ready.
		for (const [, t] of stale.filter(([k]) => !k.startsWith("clarify:"))) {
			await svc.supersede(t.id, `rule ${t.metadata.rule_id} no longer applies (facts: ${factsText.join(", ")})`, { metadata: { superseded_by_run: run.inputHash } }, "rules");
			diff.superseded.push(t.id);
		}
		for (const [key, t] of stale.filter(([k]) => k.startsWith("clarify:"))) {
			const prop = key.slice("clarify:".length);
			const v = properties[prop];
			if (v) {
				try {
					await svc.done(t.id, `Resolved: ${prop} = ${v}`, "rules");
					diff.resolved.push(t.id);
					continue;
				} catch {
					// fall through to supersede
				}
			}
			await svc.supersede(t.id, `clarification no longer needed`, { metadata: { superseded_by_run: run.inputHash } }, "rules");
			diff.superseded.push(t.id);
		}
		return diff;
	}

	/** Explains why a task exists: rule, source, pack version, condition and facts at derivation time. */
	async why(taskId: string): Promise<string[]> {
		const t = await (await this.tasks()).show(taskId);
		const m = t.metadata;
		if (typeof m.rule_key !== "string") return [`${t.id} "${t.title}" was not derived by rules (created by ${t.owner ? `node ${t.owner}` : "a user"}).`];
		const lines = [
			`${t.id} "${t.title}" (${t.superseded ? "superseded" : t.status})`,
			`Rule: ${m.rule_id} — ${m.rule_source}`,
			`Pack: ${m.pack ?? "?"}${m.pack_version ? `@${m.pack_version}` : ""}`,
			`Kind: ${m.derived}${m.condition ? ` — applies if ${m.condition}` : ""}`,
			`Facts at derivation: ${Array.isArray(m.facts) && m.facts.length ? (m.facts as string[]).join(", ") : "(none)"}`,
			`Run input hash: ${m.input_hash}`,
		];
		if (t.superseded) lines.push(`Superseded: ${m.superseded_reason ?? t.closeReason ?? ""}`);
		else if (t.closeReason) lines.push(`Closed: ${t.closeReason}`);
		return lines;
	}

	/**
	 * Distributes ready tasks with an estimate over the next 7 days (working days Mon–Fri by default).
	 * Capacity is hours per week, split evenly over the working days.
	 */
	async planWeek(opts: { capacityHours: number; owner?: string; workdays?: number[]; today?: Date }): Promise<WeekPlan> {
		const svc = await this.tasks();
		const ready = await svc.ready(opts.owner);
		const today = opts.today ?? new Date();
		const workdays = opts.workdays ?? [1, 2, 3, 4, 5];
		const days = Array.from({ length: 7 }, (_, i) => {
			const d = new Date(today);
			d.setDate(d.getDate() + i);
			return d;
		});
		const working = days.filter((d) => workdays.includes(d.getDay()));
		const perDay = working.length ? Math.floor((opts.capacityHours * 60) / working.length) : 0;
		const plannable = ready.filter((t) => t.estimateMinutes && t.estimateMinutes > 0);
		const skipped = ready.filter((t) => !t.estimateMinutes);
		const dayIndex = (iso: string) => Math.round((new Date(`${iso}T12:00:00`).getTime() - new Date(`${localDate(today.toISOString())}T12:00:00`).getTime()) / 86_400_000);
		const ids = new Map(plannable.map((t, i) => [`t${i}`, t]));
		const facts = [
			...days.map((d, i) => `day(${i}, ${workdays.includes(d.getDay()) ? perDay : 0}).`),
			...[...ids].map(([k, t]) => `task(${k}, ${t.estimateMinutes}).${t.due ? ` due(${k}, ${dayIndex(t.due)}).` : ""}`),
		].join("\n");
		const core = discoverPacks(this.packDirs).filter((p) => p.name === CORE_PACK).sort((a, b) => compareVersions(b.version, a.version))[0];
		if (!core) throw new Error("core rule pack not found");
		const pack = await loadPack(core.dir);
		const rel = pack.manifest.programs?.["plan-week"];
		if (!rel) throw new Error("core pack has no plan-week program");
		const program = `${readFileSync(join(core.dir, rel), "utf8")}\n${facts}`;
		const res = await solve(program, { mode: "optimal", timeoutMs: 20_000 });
		if (res.status === "error") throw new Error(res.error);
		const at = new Map(atomsOf(res.atoms, "at", 2).map((a) => [String(a[0]), Number(a[1])]));
		const late = new Set(atomsOf(res.atoms, "late", 1).map((a) => String(a[0])));
		const plan: WeekPlan = {
			status: res.status,
			capacityHours: opts.capacityHours,
			minutesPerWorkday: perDay,
			days: days.map((d, i) => ({
				date: localDate(d.toISOString())!,
				weekday: d.toLocaleDateString("en", { weekday: "short" }),
				capacity: workdays.includes(d.getDay()) ? perDay : 0,
				tasks: [...ids].filter(([k]) => at.get(k) === i).map(([k, t]) => ({ task: t, late: late.has(k) })),
			})),
			unscheduled: [...ids].filter(([k]) => !at.has(k)).map(([k, t]) => ({ task: t, late: late.has(k) })),
			withoutEstimate: skipped,
			missedDeadlines: late.size,
			inputHash: createHash("sha256").update(program).digest("hex").slice(0, 16),
		};
		logEvent("rules", { op: "plan-week", inputHash: plan.inputHash, status: res.status, tasks: plannable.length, missed: plan.missedDeadlines, packs: [{ pack: CORE_PACK, version: pack.manifest.version }] });
		return plan;
	}
}

export interface WeekPlan {
	status: string;
	capacityHours: number;
	minutesPerWorkday: number;
	days: { date: string; weekday: string; capacity: number; tasks: { task: Task; late: boolean }[] }[];
	unscheduled: { task: Task; late: boolean }[];
	withoutEstimate: Task[];
	missedDeadlines: number;
	inputHash: string;
}

export function formatPlan(p: WeekPlan): string[] {
	const fmt = (m: number) => `${Math.floor(m / 60)}h${m % 60 ? String(m % 60).padStart(2, "0") : ""}`;
	const lines: string[] = [
		`Capacity ${p.capacityHours}h/week → ${fmt(p.minutesPerWorkday)} per working day. Missed deadlines: ${p.missedDeadlines}. Solver: ${p.status}.`,
		"",
	];
	for (const d of p.days) {
		const used = d.tasks.reduce((s, x) => s + (x.task.estimateMinutes ?? 0), 0);
		lines.push(`${d.weekday} ${d.date}  ${d.capacity ? `${fmt(used)} / ${fmt(d.capacity)}` : "off"}`);
		for (const x of d.tasks) {
			lines.push(`  - ${x.task.id} ${x.task.title} (${fmt(x.task.estimateMinutes ?? 0)}${x.task.due ? `, due ${x.task.due}` : ""}${x.task.owner ? `, @${x.task.owner}` : ""})${x.late ? "  ⚠ after deadline" : ""}`);
		}
	}
	if (p.unscheduled.length) {
		lines.push("", "Not scheduled (no capacity left):");
		for (const x of p.unscheduled) lines.push(`  - ${x.task.id} ${x.task.title} (${fmt(x.task.estimateMinutes ?? 0)}${x.task.due ? `, due ${x.task.due}` : ""})${x.late ? "  ⚠ deadline missed" : ""}`);
	}
	if (p.withoutEstimate.length) {
		lines.push("", "Ready but without estimate (add one to plan them):");
		for (const t of p.withoutEstimate) lines.push(`  - ${t.id} ${t.title}`);
	}
	lines.push("", "Objective: 1) fewest missed deadlines, 2) most planned minutes, 3) earlier days first (rules core.plan.*).");
	return lines;
}
