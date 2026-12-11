import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { planImport, renderPlan, scanClaudeSessions, scanPiSessions } from "../core/import/sessions.ts";
import { loadPolicy, nodeAccess, real, savePolicy, tooBroad } from "../core/policy/access.ts";
import { writeHubState } from "../core/paths.ts";
import { findBwrap } from "../core/policy/sandbox.ts";
import { parseArgs } from "./args.ts";
import { showView } from "./render.ts";
import type { HubState } from "./state.ts";

const expand = (p: string) => resolve(p.replace(/^~(?=$|\/)/, homedir()));
const short = (p: string) => (p.startsWith(homedir()) ? `~${p.slice(homedir().length)}` : p);

type Completions = (prefix: string) => unknown;

export function registerPrivacyCommands(pi: ExtensionAPI, st: HubState, slugs: Completions, refresh: () => Promise<void>): void {
	const hubOnly = (ctx: ExtensionCommandContext) => {
		if (st.mode === "hub" && st.hub) return st.hub;
		ctx.ui.notify("This command runs in the hub.", "warning");
		return undefined;
	};

	pi.registerCommand("onboard", {
		description: "Set up pi-one: choose private folders, import existing pi and Claude Code sessions as nodes",
		handler: async (args, ctx) => {
			if (!hubOnly(ctx)) return;
			const p = parseArgs(args, ["no-pi", "no-claude"]);
			await runOnboarding(pi, st, ctx, { pi: !p.flags["no-pi"], claude: !p.flags["no-claude"] });
			await refresh();
		},
	});

	pi.registerCommand("grant", {
		description: "Let a node (and its children) access a path: /grant <slug> <path> [--rw]",
		getArgumentCompletions: slugs as never,
		handler: async (args, ctx) => {
			const hub = hubOnly(ctx);
			if (!hub) return;
			const p = parseArgs(args, ["rw"]);
			const [slug, raw] = p.positional;
			if (!slug || !raw) return ctx.ui.notify("Usage: /grant <slug> <path> [--rw]", "warning");
			try {
				const node = hub.graph.requireSlug(slug);
				const path = expand(raw);
				if (!existsSync(path)) return ctx.ui.notify(`${path} does not exist.`, "error");
				const mode = p.flags.rw ? "rw" : "ro";
				const external = !hub.graph.isPrivate(node.id);
				const warn = tooBroad(path) ? `\n${short(path)} is very broad: it contains (almost) all your files.` : "";
				const who = external ? "This node may run on an external model; what it reads leaves this machine." : "This node is private (trusted model only).";
				if (!(await ctx.ui.confirm(`Grant ${short(path)}?`, `${node.slug} and its child nodes get ${mode === "rw" ? "read and write" : "read-only"} access.\n${who}${warn}`))) return;
				hub.graph.grantPath(node.id, path, mode);
				hub.runtime?.dispose(node.id);
				ctx.ui.notify(`${node.slug} may now ${mode === "rw" ? "read and write" : "read"} ${short(path)}.`, "info");
			} catch (e) {
				ctx.ui.notify((e as Error).message, "error");
			}
		},
	});

	pi.registerCommand("revoke", {
		description: "Remove a path grant: /revoke <slug> <path>",
		getArgumentCompletions: slugs as never,
		handler: async (args, ctx) => {
			const hub = hubOnly(ctx);
			if (!hub) return;
			const [slug, raw] = parseArgs(args).positional;
			if (!slug || !raw) return ctx.ui.notify("Usage: /revoke <slug> <path>", "warning");
			try {
				const node = hub.graph.requireSlug(slug);
				const done = hub.graph.revokePath(node.id, expand(raw));
				hub.runtime?.dispose(node.id);
				ctx.ui.notify(done ? `Revoked ${short(expand(raw))} for ${node.slug}.` : `${node.slug} has no grant for ${short(expand(raw))} (it may come from a parent node).`, done ? "info" : "warning");
			} catch (e) {
				ctx.ui.notify((e as Error).message, "error");
			}
		},
	});

	pi.registerCommand("privacy", {
		description: "Mark a node private (trusted model only) or normal: /privacy <slug> private|normal",
		getArgumentCompletions: slugs as never,
		handler: async (args, ctx) => {
			const hub = hubOnly(ctx);
			if (!hub) return;
			const [slug, level] = parseArgs(args).positional;
			if (!slug || !["private", "normal"].includes(level ?? "")) return ctx.ui.notify("Usage: /privacy <slug> private|normal", "warning");
			try {
				const node = hub.graph.requireSlug(slug);
				if (level === "normal") {
					const inherited = hub.graph.path(node.id).slice(0, -1).find((n) => n.private === 1);
					if (inherited) return ctx.ui.notify(`${node.slug} is private because ${inherited.slug} is. Change that node instead.`, "warning");
					const ok = await ctx.ui.confirm(`Make ${node.slug} normal?`, "Its conversation, history and summaries may then go to external models (strong/medium/cheap).");
					if (!ok) return;
				}
				hub.graph.updateNode(node.id, { private: level === "private" });
				hub.runtime?.dispose(node.id);
				ctx.ui.notify(`${node.slug} is ${level} now${level === "private" ? "; it and its child nodes run only on the private model" : ""}.`, "info");
				await refresh();
			} catch (e) {
				ctx.ui.notify((e as Error).message, "error");
			}
		},
	});

	pi.registerCommand("access", {
		description: "Show what a node may access and which model class it uses: /access <slug>",
		getArgumentCompletions: slugs as never,
		handler: async (args, ctx) => {
			const hub = hubOnly(ctx);
			if (!hub) return;
			const slug = args.trim() || st.focus?.slug;
			if (!slug) return ctx.ui.notify("Usage: /access <slug>", "warning");
			try {
				const node = hub.graph.requireSlug(slug);
				const { policy, error } = loadPolicy();
				const a = nodeAccess(hub.graph, node, policy);
				const priv = hub.graph.isPrivate(node.id);
				const sandbox = policy.sandbox === "off" ? "off (policy.json)" : findBwrap() ? "bwrap" : "unavailable: bash is refused";
				showView(pi, `Access · ${node.slug}`, [
					`privacy: ${priv ? "private (model class: private)" : `normal (model class: ${node.model_class})`}`,
					`sandbox: ${sandbox}`,
					`folder:  ${short(a.root)}`,
					`read+write: ${a.rw.map(short).join(", ")}`,
					`read only:  ${a.ro.map(short).join(", ") || "-"}`,
					`hidden everywhere: ${a.deny.join(" ")}`,
					...(error ? [`warning: ${error}`] : []),
				]);
			} catch (e) {
				ctx.ui.notify((e as Error).message, "error");
			}
		},
	});
}

/** Lets the user pick private folders (pre-selected: the current policy). Saves policy.json. */
export async function pickPrivateFolders(ctx: ExtensionContext): Promise<boolean> {
	const home = homedir();
	const selected = new Set(loadPolicy().policy.private.map(expand).map(real));
	let dirs: string[] = [];
	try {
		dirs = readdirSync(home, { withFileTypes: true })
			.filter((d) => d.isDirectory() && !d.name.startsWith("."))
			.map((d) => join(home, d.name));
	} catch {
		// unreadable home: only the current list
	}
	const DONE = "✓ Done";
	const ADD = "+ Add a deeper folder …";
	for (;;) {
		// Only folders that exist are listed; selected defaults that do not exist yet stay in the policy.
		const items = [...new Set([...dirs, ...selected])].filter((p) => existsSync(p)).sort();
		const label = (p: string) => `${selected.has(p) ? "[x]" : "[ ]"} ${short(p)}`;
		const choice = await ctx.ui.select(
			"Which folders are private? Private folders stay on your private model and are hidden from all other nodes. Hidden files, keys and notes vaults are always protected.",
			[DONE, ...items.map(label), ADD],
		);
		if (choice === undefined) return false;
		if (choice === DONE) break;
		if (choice === ADD) {
			const raw = await ctx.ui.input("Private folder", "~/Sync/Private");
			if (raw?.trim()) {
				const p = expand(raw.trim());
				if (existsSync(p)) selected.add(real(p));
				else ctx.ui.notify(`${p} does not exist.`, "warning");
			}
			continue;
		}
		const path = items.find((p) => label(p) === choice);
		if (path) selected.has(path) ? selected.delete(path) : selected.add(path);
	}
	const tilde = (p: string) => (p.startsWith(home) ? `~${p.slice(home.length)}` : p);
	savePolicy({ private: [...selected].sort().map(tilde), extraPrivate: undefined });
	return true;
}

/** First start (and /onboard): private folders, then the session import. Asks before every change. */
export async function runOnboarding(pi: ExtensionAPI, st: HubState, ctx: ExtensionContext, opts: { pi: boolean; claude: boolean } = { pi: true, claude: true }): Promise<void> {
	const hub = st.hub;
	if (!hub) return;
	if (!(await pickPrivateFolders(ctx))) return;
	writeHubState({ onboarded: new Date().toISOString() });
	ctx.ui.notify("Reading your pi and Claude Code session lists …", "info");
	const found = [...(opts.pi ? scanPiSessions() : []), ...(opts.claude ? scanClaudeSessions() : [])];
	const plan = planImport(hub.graph, found);
	if (!plan.projects.length) {
		showView(pi, "Setup done", ["No sessions to import. Create a node with /node <title> --cwd <folder>, or ask the hub which node fits.", ...renderPlan(plan)]);
		return;
	}
	showView(pi, `Import · ${plan.projects.length} projects`, [
		...renderPlan(plan),
		"",
		"Session files are only read, never changed. Each project becomes a node; the newest pi session continues in it.",
	]);
	const total = plan.projects.reduce((n, x) => n + x.sessions.length, 0);
	if (!(await ctx.ui.confirm("Import sessions?", `Create ${plan.projects.length} nodes from ${total} sessions?`))) return;
	const res = hub.importSessions(plan);
	ctx.ui.notify(`Imported ${res.attached} sessions into ${plan.projects.length} nodes.`, "info");
	if (!res.created.length) return;
	if (!(await ctx.ui.confirm("Write summaries now?", `One model call per node (${res.created.length}). Private nodes use the private model, the others the cheap one.`))) return;
	let i = 0;
	for (const n of res.created) {
		i++;
		ctx.ui.notify(`Summarizing ${n.slug} (${i}/${res.created.length}) …`, "info");
		try {
			await hub.summarizeImported(n.id);
		} catch (e) {
			ctx.ui.notify(`${n.slug}: ${(e as Error).message}`, "warning");
		}
	}
	showView(pi, "Setup done", ["Your projects are nodes now. /graph shows the tree, /focus <slug> talks to one; without focus the hub answers."]);
}
