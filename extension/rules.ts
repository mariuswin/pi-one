import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { RulesRunResult } from "../core/rules/engine.ts";
import { formatPlan } from "../core/rules/engine.ts";
import { discoverPacks } from "../core/rules/packs.ts";
import { BdMissingError } from "../core/tasks/bd.ts";
import { flagString, parseArgs } from "./args.ts";
import { showView } from "./render.ts";
import type { HubState } from "./state.ts";

export function formatRun(r: RulesRunResult, trigger?: string): string[] {
	const lines = [
		`Node ${r.node} · ${r.status}${trigger ? ` · trigger: ${trigger}` : ""} · packs ${r.packs.map((p) => `${p.pack}@${p.version}`).join(", ") || "(none)"} · input ${r.inputHash}`,
	];
	if (r.skippedPacks.length) lines.push(`Skipped packs: ${r.skippedPacks.join("; ")}`);
	if (r.error) lines.push(`Error: ${r.error}`);
	for (const d of r.derived) lines.push(`  ${d.kind.padEnd(13)} ${d.key}  ${d.title}${d.condition ? `  [if ${d.condition}]` : ""}  (${d.ruleId})`);
	for (const c of r.conflicts) lines.push(`  CONFLICT      ${c.key}: ${c.message} (${c.ruleId})`);
	const d = r.diff;
	lines.push(`Beads: +${d.created.length} created, ${d.promoted.length} promoted, ${d.resolved.length} resolved, ${d.superseded.length} superseded${d.superseded.length ? ` (${d.superseded.join(", ")})` : ""}`);
	return lines;
}

function fail(ctx: ExtensionContext, e: unknown): void {
	ctx.ui.notify((e as Error).message, e instanceof BdMissingError ? "warning" : "error");
}

export function registerRuleCommands(pi: ExtensionAPI, st: HubState): void {
	const sub = ["list", "run", "why", "pin", "unpin"];
	pi.registerCommand("rules", {
		description: "Rule engine: /rules list | run [slug] | why <task> | pin <slug> <pack> [version] | unpin <slug> <pack>",
		getArgumentCompletions: (prefix) => {
			const parts = prefix.split(/\s+/);
			if (parts.length <= 1) return sub.filter((s) => s.startsWith(parts[0] ?? "")).map((s) => ({ value: s, label: s }));
			if (["run", "pin", "unpin"].includes(parts[0]!) && parts.length === 2) {
				return (st.hub?.graph.listNodes({ status: ["active", "dormant"] }) ?? [])
					.filter((n) => n.slug.startsWith(parts[1]!))
					.map((n) => ({ value: `${parts[0]} ${n.slug}`, label: n.slug }));
			}
			return null;
		},
		handler: async (args, ctx) => {
			const hub = st.hub;
			if (!hub) return;
			const [cmd = "list", ...rest] = args.trim().split(/\s+/).filter(Boolean);
			try {
				if (cmd === "list") {
					const packs = await hub.rules.listPacks();
					const lines = packs.map((p) => {
						const failed = p.tests.filter((t) => !t.ok);
						const status = p.loaded ? `tests ok (${p.tests.length})` : `NOT LOADED: ${p.error ?? ""}${failed.length ? ` — ${failed.map((t) => `${t.name}: ${t.problems.join(", ")}`).join("; ")}` : ""}`;
						const m = p.manifest;
						return `${m.name}@${m.version}  ${m.domain}${m.standard ? ` · ${m.standard}:${m.edition ?? "?"}` : ""}  ${status}\n    ${p.dir}`;
					});
					const pins = hub.graph.listNodes({ status: ["active", "dormant"] }).flatMap((n) =>
						hub.graph.effectiveRules(n.id).filter((r) => r.from === n.slug).map((r) => `${n.slug}: ${r.pack}@${r.version}`),
					);
					showView(pi, "Rule packs", [...lines, "", "Pins (inherited by child nodes):", ...(pins.length ? pins.map((p) => `  ${p}`) : ["  (none) — /rules pin <slug> <pack> [version]"])]);
				} else if (cmd === "run") {
					const slug = rest[0] ?? st.focus?.slug ?? st.self?.slug;
					if (!slug) return ctx.ui.notify("Usage: /rules run <slug> (or focus a node)", "warning");
					ctx.ui.notify(`Running rules for ${slug}…`, "info");
					const r = await hub.runRules(slug, "manual");
					showView(pi, `Rules · ${slug}`, formatRun(r), r.status === "ok" ? "info" : "warning");
				} else if (cmd === "why") {
					if (!rest[0]) return ctx.ui.notify("Usage: /rules why <task-id>", "warning");
					showView(pi, `Why · ${rest[0]}`, await hub.rules.why(rest[0]));
				} else if (cmd === "pin") {
					const [slug, pack, version] = rest;
					if (!slug || !pack) return ctx.ui.notify("Usage: /rules pin <slug> <pack> [version]", "warning");
					const node = hub.graph.requireSlug(slug);
					const versions = discoverPacks(hub.opts.rulePackDirs).filter((p) => p.name === pack);
					const v = version ?? versions.at(-1)?.version;
					if (!v || !versions.some((p) => p.version === v)) return ctx.ui.notify(`Pack ${pack}${version ? `@${version}` : ""} not found. /rules list shows installed packs.`, "error");
					hub.graph.pinRules(node.id, pack, v);
					ctx.ui.notify(`Pinned ${pack}@${v} for ${slug} and its children.`, "info");
				} else if (cmd === "unpin") {
					const [slug, pack] = rest;
					if (!slug || !pack) return ctx.ui.notify("Usage: /rules unpin <slug> <pack>", "warning");
					hub.graph.unpinRules(hub.graph.requireSlug(slug).id, pack);
					ctx.ui.notify(`Unpinned ${pack} from ${slug}.`, "info");
				} else ctx.ui.notify(`Unknown subcommand "${cmd}". ${sub.join(" | ")}`, "warning");
			} catch (e) {
				fail(ctx, e);
			}
		},
	});

	pi.registerCommand("plan", {
		description: "Plan the week: /plan week [--capacity <hours per week>] [--node <slug>]",
		handler: async (args, ctx) => {
			const hub = st.hub;
			if (!hub) return;
			const p = parseArgs(args);
			if (p.positional[0] !== "week") return ctx.ui.notify("Usage: /plan week [--capacity <hours>] [--node <slug>]", "warning");
			const cap = Number(flagString(p.flags, "capacity") ?? 20);
			if (!Number.isFinite(cap) || cap <= 0) return ctx.ui.notify("--capacity must be a positive number of hours.", "error");
			try {
				const plan = await hub.rules.planWeek({ capacityHours: cap, owner: flagString(p.flags, "node") });
				showView(pi, `Week plan · ${cap}h`, formatPlan(plan));
			} catch (e) {
				fail(ctx, e);
			}
		},
	});
}

/** Shows automatic rule runs that changed something. */
export function attachRuleEvents(pi: ExtensionAPI, st: HubState): void {
	st.hub?.events.on("rules_ran", ({ result, trigger }) => {
		const d = result.diff;
		const changed = d.created.length + d.superseded.length + d.promoted.length + d.resolved.length;
		if (changed || result.conflicts.length || result.status !== "ok") showView(pi, `Rules · ${result.node}`, formatRun(result, trigger), result.status === "ok" ? "info" : "warning");
	});
}
