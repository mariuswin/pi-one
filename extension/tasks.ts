import { existsSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readAllTasks, readyTasks, type ReadyTask, taskFile } from "../core/org-tasks.ts";
import { showView } from "./render.ts";
import type { HubState } from "./state.ts";

const fmt = (t: ReadyTask) => `${t.id ? `${t.id} ` : ""}${t.title}${t.due ? ` (due ${t.due})` : ""}${t.draft ? " [draft]" : ""}`;

export function registerTaskCommands(pi: ExtensionAPI, st: HubState, slugCompletions: (prefix: string) => unknown): void {
	pi.registerCommand("tasks", {
		description: "Where a node's tasks are (its org file) and which are ready (in a node session: that node)",
		getArgumentCompletions: slugCompletions as never,
		handler: async (args, ctx) => {
			if (!st.hub) return;
			const slug = args.trim() || st.self?.slug;
			if (!slug) return ctx.ui.notify("Usage: /tasks <slug> (or /ready for all nodes)", "info");
			st.hub.graph.requireSlug(slug);
			const file = taskFile(slug);
			const ready = existsSync(file) ? readyTasks(readAllTasks(), slug) : [];
			showView(pi, `Tasks · ${slug}`, [existsSync(file) ? file : `${file} (none yet)`, ...ready.map((t) => `  ${fmt(t)}`)]);
		},
	});

	pi.registerCommand("ready", {
		description: "All ready tasks (TODO/NEXT, no open blockers), grouped by node",
		handler: async () => {
			if (!st.hub) return;
			const ready = readyTasks(readAllTasks());
			const owners = [...new Set(ready.map((t) => t.owner))].sort();
			showView(pi, `Ready · ${ready.length}`, owners.flatMap((o) => [`${o}:`, ...ready.filter((t) => t.owner === o).map((t) => `  ${fmt(t)}`)]));
		},
	});
}
