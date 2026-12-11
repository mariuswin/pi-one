import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { NodeRow } from "../core/graph/types.ts";
import { applyPlan, parsePlan, PLANNING_TOOLS, renderPlan, structurePrompt } from "../core/notes/structure.ts";
import { createVault, gitSnapshot, isGitRepo, isHome, scanForVaults } from "../core/notes/vaults.ts";
import type { NodeTurnResult } from "../core/runtime/runtime.ts";
import { showView } from "./render.ts";
import type { HubState } from "./state.ts";

type RunTurn = (node: NodeRow, text: string, ctx: ExtensionContext, opts: { tools?: string[] }) => Promise<NodeTurnResult | undefined>;

const expand = (p: string) => resolve(p.replace(/^~(?=$|\/)/, homedir()));

export function registerVaultCommands(pi: ExtensionAPI, st: HubState, runTurn: RunTurn, refresh: () => Promise<void>): void {
	const sub = ["scan", "new", "structure", "list", "default"];
	pi.registerCommand("vault", {
		description: "Notes vaults: /vault scan [dir] | new <dir> | structure <slug> | list | default <slug>",
		getArgumentCompletions: (prefix) => {
			const parts = prefix.split(/\s+/);
			if (parts.length <= 1) return sub.filter((s) => s.startsWith(parts[0] ?? "")).map((s) => ({ value: s, label: s }));
			if (["structure", "default"].includes(parts[0]!) && parts.length === 2) {
				return (st.hub?.graph.listVaults() ?? [])
					.map((v) => st.hub!.graph.getNode(v.node_id)!)
					.filter((n) => n.slug.startsWith(parts[1]!))
					.map((n) => ({ value: `${parts[0]} ${n.slug}`, label: n.slug, description: n.cwd ?? "" }));
			}
			return null;
		},
		handler: async (args, ctx) => {
			const hub = st.hub;
			if (st.mode !== "hub" || !hub) return ctx.ui.notify("Vault commands run in the hub.", "warning");
			const [cmd = "list", ...rest] = args.trim().split(/\s+/).filter(Boolean);
			const arg = rest.join(" ");
			try {
				if (cmd === "list") {
					const vs = hub.graph.listVaults();
					showView(pi, "Vaults", vs.map((v) => `${hub.graph.getNode(v.node_id)?.slug}  ${v.path}  (${v.kind}${v.is_default ? ", default" : ""}${v.structured_at ? ", structured" : ""})`));
				} else if (cmd === "scan") {
					let dir = arg;
					if (!dir) {
						const answer = await ctx.ui.input("Folder to scan for vaults (only this folder and below):", ctx.cwd);
						if (!answer?.trim()) return;
						dir = answer.trim();
					}
					const root = expand(dir);
					if (!existsSync(root)) return ctx.ui.notify(`${root} does not exist.`, "error");
					if (isHome(root) && !(await ctx.ui.confirm("Scan your whole home folder?", `This reads folder names and Markdown files below ${root} (depth 4). Nothing is changed.`))) return;
					ctx.ui.notify(`Scanning ${root}…`, "info");
					const known = new Set(hub.graph.listVaults().map((v) => v.path));
					const found = scanForVaults(root).filter((c) => !known.has(c.path));
					if (!found.length) return ctx.ui.notify("No new vault-like folders found.", "info");
					const added: string[] = [];
					for (const c of found.slice(0, 10)) {
						const ok = await ctx.ui.confirm(`Register vault ${c.path}?`, `${c.kind}: ${c.reasons.join(", ") || "Markdown folder"}. It becomes its own notes node.`);
						if (!ok) continue;
						const { node } = hub.registerVault(c.path, c.kind);
						added.push(`${node.slug}  ${c.path}`);
					}
					showView(pi, "Vault scan", [`Found ${found.length} candidate(s) below ${root}.`, ...(added.length ? ["Registered:", ...added.map((a) => `  ${a}`)] : ["Nothing registered."])]);
					await refresh();
				} else if (cmd === "new") {
					if (!arg) return ctx.ui.notify("Usage: /vault new <dir>", "warning");
					const root = expand(arg);
					const created = createVault(root);
					if (await ctx.ui.confirm("Put the new vault under git?", "Recommended: changes (also by the hub) stay reversible.")) gitSnapshot(root, "pi-one: new vault", true);
					const { node } = hub.registerVault(root, "obsidian");
					showView(pi, `New vault · ${node.slug}`, [`${root}`, ...created.map((c) => `  + ${c}`), "", `Notes node: ${node.slug}. /focus ${node.slug} to work in it.`]);
					await refresh();
				} else if (cmd === "default") {
					const node = hub.graph.requireSlug(arg);
					const v = hub.graph.vaultForNode(node.id);
					if (!v) return ctx.ui.notify(`${arg} is not a vault.`, "error");
					hub.graph.setDefaultVault(v.id);
					ctx.ui.notify(`Default vault: ${v.path}`, "info");
				} else if (cmd === "structure") {
					const node = hub.graph.requireSlug(arg);
					const v = hub.graph.vaultForNode(node.id);
					if (!v) return ctx.ui.notify(`${arg} is not a vault node.`, "error");
					if (hub.runtime?.busy) return ctx.ui.notify("A node is still working. Wait or abort first.", "warning");
					ctx.ui.notify(`${node.slug} is inspecting the vault (read-only)…`, "info");
					const res = await runTurn(node, structurePrompt(v.path), ctx, { tools: PLANNING_TOOLS });
					if (!res || res.aborted || res.error) return;
					let plan;
					try {
						plan = parsePlan(res.text, v.path);
					} catch (e) {
						return ctx.ui.notify(`Cannot use the proposal: ${(e as Error).message}`, "error");
					}
					if (!plan.operations.length) return ctx.ui.notify("The notes node proposes no changes.", "info");
					showView(pi, `Proposed structure · ${node.slug} · ${plan.operations.length} change(s)`, renderPlan(v.path, plan));
					if (!(await ctx.ui.confirm(`Apply ${plan.operations.length} change(s) to ${v.path}?`, "Nothing is deleted or overwritten. The diff is shown above."))) {
						return ctx.ui.notify("Not applied.", "info");
					}
					const git = isGitRepo(v.path);
					if (!git && (await ctx.ui.confirm("The vault is not a git repository. Create one first?", "Then this change can be undone with git."))) {
						gitSnapshot(v.path, "pi-one: snapshot before restructuring", true);
					} else if (git) gitSnapshot(v.path, "pi-one: snapshot before restructuring");
					const n = applyPlan(v.path, plan);
					if (isGitRepo(v.path)) gitSnapshot(v.path, `pi-one: restructure (${n} changes)`);
					hub.graph.markVaultStructured(v.id);
					ctx.ui.notify(`Applied ${n} change(s).`, "info");
				} else ctx.ui.notify(`Unknown subcommand "${cmd}". ${sub.join(" | ")}`, "warning");
			} catch (e) {
				ctx.ui.notify((e as Error).message, "error");
			}
		},
	});
}
